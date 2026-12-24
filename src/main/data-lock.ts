// 共享数据目录的进程锁（P3）：移动硬盘同一时间只允许一个客户端写同一份 data/。
// 锁文件带心跳，跨机器无法靠 PID 判活，因此超过 STALE_MS 未续期即视为陈旧并接管。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DATA_DIR } from './portable'
import { createLogger } from './logger'

const log = createLogger('data-lock')
const LOCK_FILE = path.join(DATA_DIR, '.lock')
const STALE_MS = 60_000
const HEARTBEAT_MS = 15_000

interface LockInfo {
  platform: NodeJS.Platform
  hostname: string
  pid: number
  startedAt: number
  heartbeatAt: number
}

export interface DataLock {
  release(): void
}

function readLock(): LockInfo | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')) as Partial<LockInfo>
    if (
      typeof parsed.startedAt !== 'number' ||
      typeof parsed.heartbeatAt !== 'number'
    ) return null
    return parsed as LockInfo
  } catch {
    return null
  }
}

function writeLock(info: LockInfo): boolean {
  const tmp = `${LOCK_FILE}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), 'utf8')
  fs.renameSync(tmp, LOCK_FILE)
  // U-12 CAS 校验：renameSync 是覆盖语义不会 EEXIST，立刻读回验证确保自己赢了
  // 防止两个 PocketAI 实例同时通过 stale 判定后各自覆盖写锁文件。
  // 必须连 hostname + startedAt 一起比：跨机器共享盘上两台机器的进程完全可能同 PID，
  // 只比 pid 会把对方写的锁误认成自己的，两边同时认为持锁。
  const verified = readLock()
  return (
    !!verified &&
    verified.pid === process.pid &&
    verified.hostname === info.hostname &&
    verified.startedAt === info.startedAt
  )
}

/**
 * 尝试独占共享数据目录；拿不到锁返回 null（调用方应提示并退出）。
 * 进程正常退出、release() 或 heartbeat 失败时都会释放自己的锁。
 */
export function acquireDataLock(): DataLock | null {
  const now = Date.now()
  const existing = readLock()
  if (existing && now - existing.heartbeatAt < STALE_MS) {
    log.warn(`共享数据目录已被占用：${existing.hostname} / ${existing.platform} / PID ${existing.pid}`)
    return null
  }

  const info: LockInfo = {
    platform: process.platform,
    hostname: os.hostname(),
    pid: process.pid,
    startedAt: now,
    heartbeatAt: now
  }
  let released = false
  let timer: NodeJS.Timeout | null = null
  const release = (): void => {
    if (released) return
    released = true
    if (timer) clearInterval(timer)
    try {
      const current = readLock()
      if (
        current &&
        current.pid === info.pid &&
        current.hostname === info.hostname &&
        current.startedAt === info.startedAt
      ) {
        fs.unlinkSync(LOCK_FILE)
      }
    } catch {
      // 退出路径上释放失败只告警，不能影响退出
    }
  }

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    // U-12 CAS 校验写锁成功：如果另一个实例在此之前先写了锁文件，
    // 它的 rename 也会覆盖掉我刚写的锁，read 回来 pid 不是我则放弃启动
    const ok = writeLock(info)
    if (!ok) {
      log.warn('锁文件 CAS 校验失败（已被其他实例抢先），放弃启动')
      return null
    }
  } catch (e) {
    log.error(`写入共享数据目录锁失败: ${String(e)}`)
    return null
  }

  timer = setInterval(() => {
    if (released) return
    try {
      info.heartbeatAt = Date.now()
      // CAS 校验失败说明锁已被其他实例抢占，立刻释放让启动方知道自己丢锁了
      if (!writeLock(info)) {
        log.warn('心跳 CAS 校验失败（锁已被其他实例抢占），释放本进程锁')
        release()
      }
    } catch {
      log.warn('共享数据目录锁心跳失败，释放本进程锁')
      release()
    }
  }, HEARTBEAT_MS)
  timer.unref()

  process.once('exit', release)
  return { release }
}

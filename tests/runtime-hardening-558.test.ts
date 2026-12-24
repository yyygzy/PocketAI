// @vitest-environment node
// V4-Iter-558：回环 OAuth 服务 close 结束挂起 / 平台覆盖配置原子落盘 / 共享数据目录锁 CAS 跨机器同 PID
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const hook = vi.hoisted(() => ({
  onWrite: null as null | ((file: string, data: string) => 'crash' | void),
  onRename: null as null | ((from: string, to: string) => void)
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const writeFileSync = ((p: unknown, data: unknown, opts?: unknown) => {
    const act = hook.onWrite?.(String(p), String(data))
    if (act === 'crash') {
      // 模拟写到一半崩溃：既有文件被截成半截
      actual.writeFileSync(p as never, String(data).slice(0, 6), opts as never)
      throw new Error('simulated crash')
    }
    return actual.writeFileSync(p as never, data as never, opts as never)
  }) as typeof actual.writeFileSync
  const renameSync = ((from: unknown, to: unknown) => {
    actual.renameSync(from as never, to as never)
    hook.onRename?.(String(from), String(to))
  }) as typeof actual.renameSync
  const wrapped = { ...actual, writeFileSync, renameSync }
  return { ...wrapped, default: wrapped }
})

const dataDir = path.join(os.tmpdir(), `pocketai-hardening-558-${process.pid}`)

vi.mock('../src/main/portable', async () => {
  const osMod = await import('node:os')
  const pathMod = await import('node:path')
  return { DATA_DIR: pathMod.join(osMod.tmpdir(), `pocketai-hardening-558-${process.pid}`) }
})

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { OAuthLoopbackServer } from '../src/main/mcp/oauth/loopback'
import { profileOverrideFile, readProfileOverrides, writeProfileOverrides } from '../src/main/platform-profile'
import { acquireDataLock } from '../src/main/data-lock'

const lockFile = path.join(dataDir, '.lock')

beforeAll(() => {
  fs.mkdirSync(dataDir, { recursive: true })
})

afterEach(() => {
  hook.onWrite = null
  hook.onRename = null
  try {
    fs.rmSync(lockFile, { force: true })
  } catch {
    /* 清理失败不影响后续断言 */
  }
})

afterAll(() => {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

async function settleWithin<T>(p: Promise<T>, ms = 1000): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
  })
  const outcome = await Promise.race([
    p.then(
      () => 'resolved',
      (e: Error) => e.message
    ),
    timeout
  ])
  if (timer) clearTimeout(timer)
  return outcome
}

describe('OAuthLoopbackServer — close() 必须结束挂起的 waitForCode（V4-Iter-558）', () => {
  it('外部直接 close() 时挂起 Promise 明确拒绝，不永久悬着', async () => {
    const srv = new OAuthLoopbackServer('state-558', 60_000)
    await srv.start()
    const pending = srv.waitForCode()
    srv.close()
    const outcome = await settleWithin(pending)
    expect(outcome).toMatch(/已关闭/)
  })

  it('cancel() 仍按原口径返回取消原因，不被关闭文案覆盖', async () => {
    const srv = new OAuthLoopbackServer('state-558-b', 60_000)
    await srv.start()
    const pending = srv.waitForCode()
    srv.cancel('用户取消')
    await expect(pending).rejects.toThrow('用户取消')
  })
})

describe('平台覆盖配置 — 原子落盘，半截写不毁既有 override.json（V4-Iter-558）', () => {
  it('正常写入后可回读', () => {
    writeProfileOverrides({ a: 'b' })
    expect(readProfileOverrides()).toEqual({ a: 'b' })
  })

  it('直接写 override.json 中途崩溃时，旧实现会截坏文件；现在写 tmp 再 rename，新值完整生效', () => {
    writeProfileOverrides({ a: 'b' })
    const target = profileOverrideFile()
    hook.onWrite = (file) => (file === target ? 'crash' : undefined)
    expect(() => writeProfileOverrides({ c: 'd' })).not.toThrow()
    hook.onWrite = null
    expect(readProfileOverrides()).toEqual({ c: 'd' })
  })
})

describe('共享数据目录锁 — CAS 校验含 hostname/startedAt（V4-Iter-558）', () => {
  it('正常获取与释放', () => {
    const lock = acquireDataLock()
    expect(lock).not.toBeNull()
    expect(fs.existsSync(lockFile)).toBe(true)
    lock!.release()
    expect(fs.existsSync(lockFile)).toBe(false)
  })

  it('另一台机器同 PID 抢先写锁时，本机 CAS 判负并放弃启动', () => {
    hook.onRename = (_from, to) => {
      if (to === lockFile) {
        // 模拟共享盘上另一台机器（hostname 不同、PID 恰好相同）在本机 rename 后立刻覆盖写锁
        fs.writeFileSync(
          lockFile,
          JSON.stringify({
            platform: 'darwin',
            hostname: 'other-host-558',
            pid: process.pid,
            startedAt: Date.now() - 5,
            heartbeatAt: Date.now()
          }),
          'utf8'
        )
      }
    }
    const lock = acquireDataLock()
    hook.onRename = null
    expect(lock).toBeNull()
  })
})

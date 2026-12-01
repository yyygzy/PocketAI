// exFAT 场景：便携 Python 在本地文件系统上的可执行副本（P4，v91 便携 MCP）
//
// 问题：macOS/Linux 从移动硬盘（exFAT/NTFS）执行 bin/python3 需要 +x，
// 而 exFAT 不保存 POSIX 权限位——python-runtime.ensurePortableExecutable() 的
// 原地 chmod 可能不生效，spawn 报 EACCES。
//
// 方案：探测到源文件仍不可执行时，把便携 Python 发行目录复制到本机用户缓存
// （每台机器首次自动重建一次，符合「每 OS 首次自动配置一次」的既定语义），
// 在本地文件系统上 chmod 后启动。盘上 venv 的 pyvenv.cfg home 由既有的
// repairVenvHome() 在每次启动时指向当前实际解释器，二者天然兼容。
//
// 本模块不 import electron：路径按 OS 惯例从 homedir/环境变量推导，便于纯函数测试。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 本机缓存根（不在移动硬盘上；每台机器独立） */
export function localCacheRoot(): string {
  const base =
    process.platform === 'win32'
      ? process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
      : process.platform === 'darwin'
        ? process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), 'Library', 'Application Support')
        : process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config')
  return path.join(base, 'Moxia', 'runtime-cache')
}

/** 源文件是否可执行（exec-bit；挂载点 fmask 放行时也会显示可执行） */
function isExecutable(file: string): boolean {
  try {
    return (fs.statSync(file).mode & 0o111) !== 0
  } catch {
    return false
  }
}

/** 给 python/bin/ 下所有普通文件加 +x（跟随 symlink 目标） */
function chmodBin(binDir: string): number {
  let fixed = 0
  if (!fs.existsSync(binDir)) return fixed
  for (const ent of fs.readdirSync(binDir, { withFileTypes: true })) {
    const full = path.join(binDir, ent.name)
    let target = full
    try {
      target = fs.realpathSync(full)
    } catch {
      /* 悬空链接跳过 */
    }
    try {
      const st = fs.lstatSync(target)
      if (!st.isFile() || (st.mode & 0o111) === 0o111) continue
      fs.chmodSync(target, 0o755)
      fixed++
    } catch {
      /* 本地文件系统通常不会失败；失败交由后续 probe 报告 */
    }
  }
  return fixed
}

interface Stamp {
  /** 源文件大小 + mtime：任一变化即认定发行版被替换，重新复制 */
  size: number
  mtimeMs: number
}

/** 可注入的文件系统行为（测试用：在 Windows 主机上模拟 mac/Linux 的 chmod 语义） */
export interface FallbackFsDeps {
  isExecutable?: (file: string) => boolean
  chmodBin?: (binDir: string) => void
}

function stampOf(exe: string): Stamp | null {
  try {
    const st = fs.statSync(exe)
    return { size: st.size, mtimeMs: st.mtimeMs }
  } catch {
    return null
  }
}

function stampMatches(file: string, expected: Stamp): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Stamp>
    return raw.size === expected.size && raw.mtimeMs === expected.mtimeMs
  } catch {
    return false
  }
}

/** 只把真实完成、且解释器就位的缓存视为可用；避免半成品文件骗过 exec 判定 */
function usableFile(file: string, canExec: (file: string) => boolean): boolean {
  try {
    return fs.statSync(file).isFile() && canExec(file)
  } catch {
    return false
  }
}

/** stamp 最后一步原子落盘：中断只会留下 tmp/无 stamp，绝不会留下可命中的旧凭据 */
function writeStampAtomic(stampPath: string, stamp: Stamp): void {
  const tmp = `${stampPath}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(stamp), 'utf8')
    fs.renameSync(tmp, stampPath)
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    } catch {
      /* 清理失败交由外层按缓存不可用处理 */
    }
  }
}

/**
 * 确保有一个当前平台可执行的便携 Python，返回解释器绝对路径。
 *
 * @param sourceRoot 硬盘上的便携运行时目录（RUNTIME_DIR/python-{platform}-{arch}）
 * @param sourceExe  硬盘上的解释器路径
 * @param platformKey 当前平台标识（win32-x64 等）
 * @param cacheRoot 可注入的缓存根（测试用；生产用 localCacheRoot()）
 */
export function ensureLocalPortablePython(
  sourceRoot: string,
  sourceExe: string,
  platformKey: string,
  cacheRoot: string = localCacheRoot(),
  deps: FallbackFsDeps = {}
): string {
  const canExec = deps.isExecutable ?? isExecutable
  const applyChmod = deps.chmodBin ?? chmodBin
  // Windows 无 POSIX 权限位概念，无需降级
  if (process.platform === 'win32') return sourceExe
  // 原地 chmod 已生效（APFS/ext4，或 exFAT 挂载点 fmask 放行）
  if (canExec(sourceExe)) return sourceExe

  const relExe = path.relative(sourceRoot, sourceExe)
  if (relExe.startsWith('..') || path.isAbsolute(relExe)) return sourceExe // 不越界复制
  const localDir = path.join(cacheRoot, platformKey)
  const localExe = path.join(localDir, relExe)
  const stamp = stampOf(sourceExe)
  if (!stamp) return sourceExe // 源文件不存在：交给调用方按「未就位」处理

  const stampPath = path.join(localDir, '.pai-source-stamp.json')
  // 命中必须同时满足：真实普通文件、可执行、源发行版一致。
  // 旧版缓存若损坏但 stamp 未清，不能靠旧凭据继续使用。
  if (usableFile(localExe, canExec) && stampMatches(stampPath, stamp)) return localExe

  // 首次/发行版升级/上次中断：整目录清空重建。cpSync(force) 不清旧目录里的孤儿文件，
  // 混入旧发行版文件会让“新 stamp + 旧内容”这种半成品缓存长期存在。
  try {
    fs.rmSync(localDir, { recursive: true, force: true })
    fs.mkdirSync(localDir, { recursive: true })
    fs.cpSync(sourceRoot, localDir, { recursive: true, force: true })
    applyChmod(path.join(localDir, 'python', 'bin'))
    // chmod 后才算复制流程完成；关键解释器仍不可用时绝不写 stamp，
    // 让下一次调用重建而不是把坏缓存钉死。
    if (!usableFile(localExe, canExec)) return sourceExe
    writeStampAtomic(stampPath, stamp)
    return localExe
  } catch {
    // 缓存不可写/复制中断/权限失败：清 stamp 后退回源路径，
    // 让上层 probe 给出原始错误；下一次调用会重建而不是复用半成品。
    try {
      if (fs.existsSync(stampPath)) fs.unlinkSync(stampPath)
    } catch {
      /* unlink 失败时上层 probe 仍会暴露不可用；不吞真实错误 */
    }
    return sourceExe
  }
}

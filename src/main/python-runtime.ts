// Python 运行时管理：检测系统 Python + 下载/管理便携 Python
//
// 便携 Python 来自 python-build-standalone（astral-sh/python-build-standalone，
// 原 indygreg 仓库已迁移）的 install_only 发行包（tar.gz），
// 解压到 runtime/python-{platform}-{arch}/ 下。
// 解压使用 Node 内置 zlib + 自实现的最小 tar 流式解析器（避免引入第三方依赖）。
//
// 供应链验证：每个平台包的官方 SHA256 钉死在 PINNED_SHA256，
// 下载后、解压前比对；升级 Python 版本时必须同步更新该表，
// 哈希取自对应 release 的官方 SHA256SUMS 资产。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { timingSafeEqual } from 'node:crypto'
import { sha256File } from './hash-file'
import { RUNTIME_DIR } from './portable'
import { safeFetch } from './net/safe-fetch'
import { ensureLocalPortablePython } from './mcp/portable-python-fallback'
import type { PythonRuntime } from '../shared/types'
import { errMsg } from './error'

/** 便携 Python 发行信息（python-build-standalone） */
const PYTHON_RELEASE_TAG = '20260901'
const PYTHON_VERSION = '3.12.14'

const PLATFORM_TRIPLES: Record<string, string> = {
  // 注：2025 年起 Windows 三元组去掉了 -shared 后缀
  'win32-x64': 'x86_64-pc-windows-msvc',
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu'
}

/**
 * 各平台 install_only 包的官方 SHA256（取自 release 20260901 的 SHA256SUMS）。
 * 钉哈希使 TLS/重定向之外再多一层端到端完整性保证：
 * CDN 被投毒、资产被替换时校验失败即中止，绝不解压执行。
 */
const PINNED_SHA256: Record<string, string> = {
  'win32-x64': 'e90c1b6419da3bd812dd73bb3de40287a21abf153438147639ec5e20375ea93f',
  'darwin-arm64': '3ee3ee547cedfeb7c2b16b2b7156039f7b470bb8f857e226fd3d2eb11db83c76',
  'darwin-x64': '2e31b23f3f1319f707d0e620b48847a0046577541d357276821f9f1b5492e0ba',
  'linux-x64': '936c246dfdbbfa7cb22dd01814a21f582a892689fae96b06071a5e433baffa22',
  'linux-arm64': 'b61b856c3e1a4fc65b8f6e6b0495ef975dd0924f90c59f3ea61b38a079173b84'
}

function platformKey(): string {
  return `${process.platform}-${process.arch}`
}

/** 当前平台标识（供 python-env 的 venv marker 比对；与 platformKey 同口径的公开出口） */
export function currentPlatformKey(): string {
  return platformKey()
}

function portableDir(): string {
  return path.join(RUNTIME_DIR, `python-${process.platform}-${process.arch}`)
}

/** venv 内解释器首选路径（文件可能不存在；供 mcp/interpreter 解析 portable ref 使用） */
export function portablePythonExe(): string {
  const dir = portableDir()
  if (process.platform === 'win32') return path.join(dir, 'python', 'python.exe')
  return path.join(dir, 'python', 'bin', 'python3')
}

/**
 * 解析实际存在的便携解释器；不存在返回 null（无副作用，只做 stat/读取目录）。
 *
 * 背景：POSIX 发行包里 bin/python3 是指向 python3.x 的符号链接，exFAT 等不支持
 * symlink 的文件系统在解压/拷贝时会把它静默跳过，而真实的 python3.x 仍在同目录。
 * 此时若只认 canonical 路径，整个便携运行时会被误判为未安装。
 * 回退策略：扫描 bin/ 下真实存在的 python3 / python3.x（版本号新者优先），
 * 供下载验证、运行时列表、信息查询与解释器解析共用同一口径。
 */
export function existingPortablePythonExe(): string | null {
  const canonical = portablePythonExe()
  try {
    if (fs.statSync(canonical).isFile()) return canonical
  } catch {
    /* canonical 缺失（含悬空 symlink）：走候选扫描 */
  }
  if (process.platform === 'win32') return null // Windows 发行包无 symlink，无此问题
  const binDir = path.join(portableDir(), 'python', 'bin')
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(binDir, { withFileTypes: true })
  } catch {
    return null
  }
  const candidates = entries
    .filter((e) => /^python3(?:\.\d+)?$/.test(e.name))
    .map((e) => path.join(binDir, e.name))
    .filter((p) => {
      try {
        return fs.statSync(p).isFile()
      } catch {
        return false // 悬空 symlink / 非普通文件
      }
    })
  candidates.sort((a, b) => {
    const va = Number(a.match(/python3\.(\d+)/)?.[1] ?? -1)
    const vb = Number(b.match(/python3\.(\d+)/)?.[1] ?? -1)
    return vb - va
  })
  return candidates[0] ?? null
}

/** 便携 Python 发行包下载 URL */
function portableDownloadUrl(): string | null {
  const triple = PLATFORM_TRIPLES[platformKey()]
  if (!triple) return null
  const asset = `cpython-${PYTHON_VERSION}+${PYTHON_RELEASE_TAG}-${triple}-install_only.tar.gz`
  return `https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_RELEASE_TAG}/${asset}`
}

/**
 * 校验下载包 SHA256 是否与官方钉版一致（解压前最后一道关）。
 * expectedOverride 仅用于测试注入；prod 调用不传，自动按 platformKey 取 PINNED_SHA256。
 */
export async function verifyArchiveHash(filePath: string, expectedOverride?: string): Promise<void> {
  const expected = expectedOverride ?? PINNED_SHA256[platformKey()]
  if (!expected) {
    // PINNED_SHA256 与 PLATFORM_TRIPLES 必须同步覆盖；走到这里是开发期配置错误
    throw new Error(`当前平台缺少钉版 SHA256：${platformKey()}`)
  }
  const actual = await sha256File(filePath)
  const expectedBuf = Buffer.from(expected, 'hex')
  if (actual.length !== expectedBuf.length || !timingSafeEqual(actual, expectedBuf)) {
    throw new Error(
      `便携 Python 校验和不匹配（可能下载损坏或被篡改），期望 ${expected.slice(0, 12)}…，实际 ${actual.toString('hex').slice(0, 12)}…`
    )
  }
}

/** 执行命令并返回 stdout 文本（失败返回 null） */
function execText(cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    let out = ''
    const proc = spawn(cmd, args, { env, windowsHide: true })
    proc.stdout.on('data', (d) => (out += d.toString()))
    proc.stderr.on('data', (d) => (out += d.toString()))
    proc.on('error', () => resolve(null))
    proc.on('close', (code) => resolve(code === 0 ? out.trim() : null))
  })
}

/** 探测单个候选解释器的版本 */
async function probe(candidate: string): Promise<{ version: string; path: string } | null> {
  const out = await execText(candidate, ['--version'])
  if (!out) return null
  const m = out.match(/Python\s+([\d.]+)/i)
  if (!m) return null
  // 解析真实可执行路径
  let resolved = candidate
  try {
    if (process.platform === 'win32') {
      const where = await execText('where', [candidate])
      if (where) resolved = where.split(/\r?\n/)[0] ?? resolved
    } else {
      const which = await execText('which', [candidate])
      if (which) resolved = which.split(/\r?\n/)[0] ?? resolved
    }
  } catch {
    /* 忽略 */
  }
  return { version: m[1] ?? '', path: resolved }
}

/** 检测系统已安装的 Python */
export async function detectSystemPython(): Promise<PythonRuntime[]> {
  const candidates = process.platform === 'win32' ? ['py -3', 'python', 'python3'] : ['python3', 'python']
  const runtimes: PythonRuntime[] = []
  const seen = new Set<string>()
  for (const c of candidates) {
    const parts = c.split(/\s+/)
    const cmd = parts[0]!
    const args = parts.slice(1)
    const out = await execText(cmd, [...args, '--version'])
    if (!out) continue
    const m = out.match(/Python\s+([\d.]+)/i)
    if (!m) continue
    // 取真实路径
    let realPath = cmd
    try {
      if (process.platform === 'win32') {
        const where = await execText('where', [cmd])
        if (where) realPath = where.split(/\r?\n/)[0] ?? realPath
      } else {
        const which = await execText('which', [cmd])
        if (which) realPath = which.split(/\r?\n/)[0] ?? realPath
      }
    } catch {
      /* ignore */
    }
    if (seen.has(realPath.toLowerCase())) continue
    seen.add(realPath.toLowerCase())
    runtimes.push({ name: `Python ${m[1] ?? ''}`, version: m[1] ?? '', path: realPath, source: 'system' })
  }
  return runtimes
}

/** 列出所有可用 Python 运行时（系统 + 已下载便携版） */
export async function listPythonRuntimes(): Promise<PythonRuntime[]> {
  const list: PythonRuntime[] = []
  const portable = existingPortablePythonExe()
  if (portable) {
    const p = await probe(portable)
    if (p) list.push({ name: `Python ${p.version} (便携)`, version: p.version, path: p.path, source: 'portable' })
  }
  const system = await detectSystemPython()
  list.push(...system)
  return list
}

// ---------- tar.gz 下载与解压 ----------

interface DownloadOptions {
  timeoutMs?: number
}

/** 便携发行包体积上限（install_only 实测 30~60MB，200MB 为异常/篡改留余量） */
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024

/**
 * 下载 URL 到本地文件。
 * 安全：统一走 safeFetch —— 禁止 http 降级/非 http(s) 协议、逐跳 IP 校验
 * （DNS rebinding 钉连）、私网/环回/云元数据地址拦截、体积与超时上限。
 * GitHub release 会 302 到 objects.githubusercontent.com 等 CDN，
 * safeFetch 手动跟随重定向且每跳重新校验，原生 fetch 的 follow 模式做不到。
 * 注：safeFetch 整体缓冲响应体，下载阶段无字节级进度（包体几十 MB，可接受）。
 */
async function downloadToFile(url: string, dest: string, opts: DownloadOptions = {}): Promise<void> {
  const res = await safeFetch(url, {
    timeoutMs: opts.timeoutMs ?? 180_000,
    maxBytes: MAX_DOWNLOAD_BYTES,
    headers: { 'User-Agent': 'PocketAI' },
    useProxy: true
  })
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`下载失败：HTTP ${res.status}`)
  }
  fs.writeFileSync(dest, res.body)
}

/**
 * 把 tar 条目名解析为 base 内的绝对路径，越界（../、绝对路径、盘符）即抛错。
 * 下载的 tar 包来自网络，必须按 Zip Slip 同级防护处理 —— 包内文件随后会被执行，
 * 一个逃逸到 runtime 目录外的写入即可覆盖任意可执行文件。
 */
export function resolveUnder(base: string, name: string): string {
  const abs = path.resolve(base, name)
  if (abs !== base && !abs.startsWith(base + path.sep)) {
    throw new Error(`tar 条目路径越界: ${name}`)
  }
  return abs
}

/**
 * 最小 tar 流式解压器（基于 Node 内置 zlib）。
 * 支持：普通文件(0/\0)、目录(5)、符号链接(2)、GNU 长名(L)；跳过 pax/其他头部。
 * 不支持稀疏文件等高级特性，足以解压 python-build-standalone。
 * 安全：所有条目路径与符号链接目标都必须落在 destDir 内（resolveUnder）。
 */
export async function extractTarGz(tarPath: string, destDir: string): Promise<void> {
  const gunzip = zlib.createGunzip()
  const readStream = fs.createReadStream(tarPath)
  const onStreamError = (err: Error) => {
    streamError = err
    ended = true
    if (pending) {
      const fn = pending
      pending = null
      fn()
    }
  }
  readStream.on('error', onStreamError)
  const input = readStream.pipe(gunzip)

  let buffer = Buffer.alloc(0)
  let pending: (() => void) | null = null
  let ended = false
  let streamError: Error | null = null
  const queue: Buffer[] = []

  const onReadable = () => {
    const chunk = input.read()
    if (chunk) queue.push(chunk)
    if (pending) {
      const fn = pending
      pending = null
      fn()
    }
  }
  input.on('readable', onReadable)
  input.on('end', () => {
    ended = true
    if (pending) {
      const fn = pending
      pending = null
      fn()
    }
  })
  input.on('error', onStreamError)

  const readAsync = (size: number): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const tryRead = () => {
        if (streamError) return reject(streamError)
        while (queue.length) buffer = Buffer.concat([buffer, queue.shift()!])
        if (buffer.length >= size) {
          const out = buffer.subarray(0, size)
          buffer = buffer.subarray(size)
          resolve(out)
        } else if (ended) {
          reject(new Error('tar 流提前结束'))
        } else {
          pending = tryRead
        }
      }
      tryRead()
    })

  const skipBlocks = async (count: number) => {
    for (let i = 0; i < count; i++) await readAsync(512)
  }

  let longName = ''
  let eof = false
  let activeWrite: ReturnType<typeof fs.createWriteStream> | null = null
  try {
    while (!eof) {
      const header = await readAsync(512).catch(() => null)
      if (!header) break
      // 全零块 = tar 结束
      if (header.every((b) => b === 0)) {
        eof = true
        break
      }

      const name = header.toString('utf8', 0, 100).replace(/\0+$/, '')
      const sizeStr = header.toString('utf8', 124, 136).replace(/\0+$/, '').trim()
      const size = parseInt(sizeStr, 8) || 0
      const typeflag = String.fromCharCode(header[156] ?? 0)
      const linkname = header.toString('utf8', 157, 257).replace(/\0+$/, '')
      const prefix = header.toString('utf8', 345, 500).replace(/\0+$/, '')

      let fullName = longName || (prefix ? `${prefix}/${name}` : name)
      const dataBlocks = Math.ceil(size / 512)

      if (typeflag === 'L') {
        // GNU 长文件名：数据块内容为下一个条目的真实文件名
        const data = await readAsync(size)
        const pad = (512 - (size % 512)) % 512
        if (pad) await readAsync(pad)
        longName = data.toString('utf8').replace(/\0+$/, '')
        continue
      }

      if (typeflag === 'x' || typeflag === 'g') {
        // pax 全局/扩展头：跳过数据
        await skipBlocks(dataBlocks)
        continue
      }

      if (typeflag === '5') {
        // 目录
        const dir = resolveUnder(destDir, fullName)
        fs.mkdirSync(dir, { recursive: true })
      } else if (typeflag === '0' || typeflag === '\0' || typeflag === '') {
        // 普通文件
        const filePath = resolveUnder(destDir, fullName)
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        const fileStream = fs.createWriteStream(filePath)
        activeWrite = fileStream
        let remaining = size
        while (remaining > 0) {
          const data = await readAsync(Math.min(remaining, 65536))
          fileStream.write(data)
          remaining -= data.length
        }
        await new Promise<void>((res, rej) => {
          fileStream.on('error', rej)
          fileStream.end((err?: NodeJS.ErrnoException) => (err ? rej(err) : res()))
        })
        activeWrite = null
        // 跳过填充字节使总长度对齐到 512
        const pad = (512 - (size % 512)) % 512
        if (pad) await readAsync(pad)
      } else if (typeflag === '2') {
        // 符号链接：链接本身与目标都必须在 destDir 内。
        // 放行包内相对链接（bin/python3 → python3.12 等）；
        // 绝对目标或 ../ 逃逸目标拒绝，防止后续条目经链接写出目录。
        const linkPath = resolveUnder(destDir, fullName)
        if (path.isAbsolute(linkname)) {
          throw new Error(`tar 符号链接指向绝对路径，已拒绝: ${fullName} -> ${linkname}`)
        }
        const target = path.resolve(path.dirname(linkPath), linkname)
        if (target !== destDir && !target.startsWith(destDir + path.sep)) {
          throw new Error(`tar 符号链接目标越界，已拒绝: ${fullName} -> ${linkname}`)
        }
        fs.mkdirSync(path.dirname(linkPath), { recursive: true })
        if (fs.existsSync(linkPath)) fs.unlinkSync(linkPath)
        try {
          fs.symlinkSync(linkname, linkPath)
        } catch {
          // Windows 无开发者模式/管理员权限时创建符号链接会 EPERM：
          // 目标已通过越界校验，创建失败按旧行为跳过（python win 发行包通常不含符号链接）
        }
      } else {
        // 其他类型（含 pax 数据块已在上方处理，此处兜底）：跳过数据块
        await skipBlocks(dataBlocks)
      }
      longName = ''
    }
  } finally {
    // 统一收口：无论正常结束还是拒绝/流错误抛出，输入链两条流（读流 + gunzip，
    // pipe 的目标流即 gunzip 本身）与可能正在写的目标流都在这里销毁，并等 close
    // 落锤——保证 fd 在错误冒泡给调用方之前已释放；否则拒绝路径会把 fd 泄漏到 GC，
    // Windows 上调用方随后删除临时压缩包/目录必撞 ENOTEMPTY/EBUSY
    const pendingClose: Promise<unknown>[] = []
    const w = activeWrite
    if (w) {
      w.destroy()
      pendingClose.push(new Promise((r) => (w.closed ? r(null) : w.once('close', () => r(null)))))
    }
    readStream.destroy()
    gunzip.destroy()
    pendingClose.push(new Promise((r) => (readStream.closed ? r(null) : readStream.once('close', () => r(null)))))
    pendingClose.push(new Promise((r) => (gunzip.closed ? r(null) : gunzip.once('close', () => r(null)))))
    await Promise.allSettled(pendingClose)
  }
}

type PortableDownloadProgress = (percent: number, stage: 'download' | 'extract' | 'done') => void

/**
 * 下载 single-flight：自动配置（多 server 冷启动）与手动 IPC 下载共用同一把进程内锁。
 * 锁必须在这里——之前只在 auto-provision 模块内去重，手动下载并发进来仍会
 * `rmSync(runtimeDir)` + 异步解压互相踩踏，损坏刚校验过的发行包。
 */
let ongoingDownload: Promise<PythonRuntime> | null = null
const progressListeners = new Set<PortableDownloadProgress>()

/** 下载并解压便携 Python 到 runtime 目录（并发调用共享同一次真实下载） */
export function downloadPortablePython(onProgress?: PortableDownloadProgress): Promise<PythonRuntime> {
  if (onProgress) progressListeners.add(onProgress)
  if (!ongoingDownload) {
    ongoingDownload = doDownloadPortablePython((percent, stage) => {
      for (const cb of progressListeners) {
        try {
          cb(percent, stage)
        } catch {
          // 单个 UI 回调失败不该中断下载或其他监听者
        }
      }
    }).finally(() => {
      ongoingDownload = null
      progressListeners.clear()
    })
  }
  return ongoingDownload
}

async function doDownloadPortablePython(onProgress?: PortableDownloadProgress): Promise<PythonRuntime> {
  const url = portableDownloadUrl()
  if (!url) throw new Error(`不支持的平台：${platformKey()}`)

  const dir = portableDir()
  // 先清理旧的（若存在）
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })

  const tmpGz = path.join(dir, 'python.tar.gz')

  // 下载（重试 3 次）；每次下载后立即做 SHA256 钉版校验，不通过按下载失败重试
  let lastErr: Error | null = null
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      onProgress?.(0, 'download')
      // safeFetch 整体缓冲，下载阶段无字节级进度
      await downloadToFile(url, tmpGz)
      await verifyArchiveHash(tmpGz)
      lastErr = null
      break
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e))
      if (fs.existsSync(tmpGz)) fs.unlinkSync(tmpGz)
      await new Promise((r) => setTimeout(r, 1000 * attempt))
    }
  }
  if (lastErr) throw new Error(`便携 Python 下载失败：${lastErr.message}`)

  // 解压
  onProgress?.(0, 'extract')
  try {
    await extractTarGz(tmpGz, dir)
  } catch (e) {
    throw new Error(`便携 Python 解压失败：${errMsg(e)}`)
  } finally {
    if (fs.existsSync(tmpGz)) fs.unlinkSync(tmpGz)
  }

  // 验证：python3 symlink 缺失（exFAT 解压跳过）时回退真实 python3.x
  const exe = existingPortablePythonExe()
  const p = exe ? await probe(exe) : null
  if (!p) throw new Error('便携 Python 安装验证失败：无法执行 python --version')

  onProgress?.(100, 'done')
  return { name: `Python ${p.version} (便携)`, version: p.version, path: p.path, source: 'portable' }
}

/** 已下载便携 Python 的版本信息（未下载返回 null） */
export function getPortablePythonInfo(): { path: string; exists: boolean } {
  const exe = existingPortablePythonExe()
  if (exe) return { path: exe, exists: true }
  return { path: portablePythonExe(), exists: false }
}

// ---------- 跨文件系统可执行位修复（v91 便携 MCP） ----------

/**
 * 确保便携 Python 在当前平台可执行（非 Windows 幂等修复）。
 *
 * 背景：移动硬盘通常为 exFAT/NTFS，不保存 POSIX 权限位——Windows 上下载解压的
 * 便携 Python 拷到 mac/Linux 后 `bin/python3` 可能没有 +x，spawn 直接 EACCES。
 * 只修 `python/bin/`（启动仅需这几个文件；stdlib 数千文件只要求可读，全量 chmod 既慢又无意义），
 * symlink（bin/python3 → python3.12）跟随到真实文件。
 *
 * 幂等：已 0755 的文件跳过写；任何失败（含 exFAT 上 chmod 不生效/不支持）只记日志不抛，
 * 由调用方的 probe 结果决定最终可用性。
 */
export function ensurePortableExecutable(): void {
  if (process.platform === 'win32') return
  const binDir = path.join(portableDir(), 'python', 'bin')
  if (!fs.existsSync(binDir)) return
  const walk = (dir: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      log('warn', `便携 Python 目录不可读，跳过权限修复: ${dir}: ${errMsg(e)}`)
      return
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      // symlink 跟随到目标（python-build-standalone 的 bin/python3 → python3.12）
      let target = full
      try {
        target = fs.realpathSync(full)
      } catch {
        /* 悬空链接：保留原路径让 statSync 报错并被下方 try 吃掉 */
      }
      try {
        const st = fs.lstatSync(target)
        if (!st.isFile()) continue
        if ((st.mode & 0o111) === 0o111) continue // 已可执行：幂等跳过
        fs.chmodSync(target, 0o755)
        chmodFixed++
      } catch (e) {
        // exFAT 等文件系统 chmod 可能不生效或不支持：不抛，交给启动探测给出「检查磁盘格式」指引
        log('warn', `chmod 失败（文件系统可能不保留权限位）: ${target}: ${errMsg(e)}`)
      }
    }
  }
  let chmodFixed = 0
  walk(binDir)
  if (chmodFixed > 0) log('info', `便携 Python 可执行位修复完成：${chmodFixed} 个文件`)
}

/** 模块内轻量日志（避免引入 logger 依赖链——本文件被多个纯函数测试直接加载） */
function log(level: 'info' | 'warn', message: string): void {
  // eslint-disable-next-line no-console -- 与本文件既有的错误处理风格一致：不依赖 electron
  console[level](`[python-runtime] ${message}`)
}

/**
 * 解析可执行的便携解释器（供 mcp/interpreter 的 portable ref 使用）。
 * 先尝试原地 chmod；exFAT 上权限位不保留时由 portable-python-fallback
 * 复制到本机缓存并在本地文件系统上 chmod，每台机器首次使用自动完成一次。
 */
export function resolvePortablePythonExe(): string {
  ensurePortableExecutable()
  // python3 symlink 缺失时解析真实 python3.x，让 exFAT 降级复制/chmod 的是真实可执行文件
  const exe = existingPortablePythonExe() ?? portablePythonExe()
  const resolved = ensureLocalPortablePython(portableDir(), exe, platformKey())
  if (resolved !== exe) log('info', `便携 Python 已就位本机可执行缓存: ${resolved}`)
  return resolved
}

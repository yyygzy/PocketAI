// Node 运行时管理：检测系统 Node + 下载/管理便携 Node（U-06 批次②）
//
// 便携 Node 来自 nodejs.org 官方 dist 的 zip（Windows）/ tar.gz（macOS/Linux）发行包，
// 解压到 runtime/node-{platform}-{arch}/ 下。
// 解压：Windows zip 用已有的 unzipper 依赖（zip-slip 防护照 mcpb-install 先例）；
// macOS/Linux tar.gz 复用 python-runtime 导出的 extractTarGz（GNU 长名 + symlink 越界拒绝）。
//
// 供应链验证：每个平台包的官方 SHA256 钉死在 NODE_PINNED_SHA256，
// 哈希取自 https://nodejs.org/dist/v{NODE_VERSION}/SHASUMS256.txt；
// 升级 Node 版本时必须同步更新该表。钉哈希使 CDN 被投毒、资产被替换时
// 校验失败即中止，绝不解压执行。
import fs from 'node:fs'
import path from 'node:path'
import * as unzipper from 'unzipper'
import { createHash, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { RUNTIME_DIR } from './portable'
import { safeFetch } from './net/safe-fetch'
import { extractTarGz } from './python-runtime'
import type { NodeRuntime } from '../shared/types'
import { errMsg } from './error'

export const NODE_VERSION = '22.23.5'

const NODE_DOWNLOAD_URL_BASE = `https://nodejs.org/dist/v${NODE_VERSION}/`

/**
 * 各平台发行包的官方 SHA256（取自 nodejs.org/dist/v22.23.5/SHASUMS256.txt）。
 * Windows 为 zip 包，macOS/Linux 为 tar.gz 包；win32-arm64 官方无 zip 发行包（仅 .7z），
 * 与 python-runtime 同口径不覆盖该平台。
 */
export const NODE_PINNED_SHA256: Record<string, string> = {
  'win32-x64': '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3',
  'win32-arm64': 'c1856817f611738c77534efbff8a5a17990593eab24046bc8d2c23a77a160d13',
  'darwin-x64': 'c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422',
  'darwin-arm64': 'e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d',
  'linux-x64': 'c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1',
  'linux-arm64': '8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3'
}

function platformKey(): string {
  return `${process.platform}-${process.arch}`
}

/** 官方发行包资产名：Windows 是 -win-，其余平台与 platform key 同名 */
function nodeAssetName(): string {
  const key = platformKey()
  const plat = key.startsWith('win32-') ? key.replace('win32-', 'win-') : key
  const ext = process.platform === 'win32' ? 'zip' : 'tar.gz'
  return `node-v${NODE_VERSION}-${plat}.${ext}`
}

/** 便携 Node 发行包下载 URL（当前平台无发行包时返回 null） */
export function nodeDownloadUrl(): string | null {
  if (!NODE_PINNED_SHA256[platformKey()]) return null
  return NODE_DOWNLOAD_URL_BASE + nodeAssetName()
}

function portableDir(): string {
  return path.join(RUNTIME_DIR, `node-${process.platform}-${process.arch}`)
}

/** 解压出来的包顶层目录（zip/tar.gz 都自带 node-v{VER}-{plat}-{arch}/ 顶层） */
function packageRootDir(): string {
  const key = platformKey()
  const plat = key.startsWith('win32-') ? key.replace('win32-', 'win-') : key
  return path.join(portableDir(), `node-v${NODE_VERSION}-${plat}`)
}

function portableNodeExe(): string {
  const root = packageRootDir()
  if (process.platform === 'win32') return path.join(root, 'node.exe')
  return path.join(root, 'bin', 'node')
}

/**
 * PATH 前置用的可执行目录：
 * Windows 包根目录自带 node.exe / npm.cmd / npx.cmd（win-shim 按 PATH 探测 .cmd/.exe）；
 * unix 前置包内 bin/（node/npm/npx 都在）。
 * 便携 Node 不存在时返回 null。
 */
export function portableNodeBinDir(): string | null {
  const root = packageRootDir()
  if (!fs.existsSync(portableNodeExe())) return null
  return process.platform === 'win32' ? root : path.join(root, 'bin')
}

/**
 * 校验下载包 SHA256 是否与官方钉版一致（解压前最后一道关）。
 * expectedOverride 仅用于测试注入；prod 调用不传，自动按 platformKey 取 NODE_PINNED_SHA256。
 */
export function verifyNodeArchiveHash(filePath: string, expectedOverride?: string): void {
  const expected = expectedOverride ?? NODE_PINNED_SHA256[platformKey()]
  if (!expected) {
    throw new Error(`当前平台缺少 Node 钉版 SHA256：${platformKey()}`)
  }
  const actual = createHash('sha256').update(fs.readFileSync(filePath)).digest()
  const expectedBuf = Buffer.from(expected, 'hex')
  if (actual.length !== expectedBuf.length || !timingSafeEqual(actual, expectedBuf)) {
    throw new Error(
      `便携 Node 校验和不匹配（可能下载损坏或被篡改），期望 ${expected.slice(0, 12)}…，实际 ${actual.toString('hex').slice(0, 12)}…`
    )
  }
}

/** 执行命令并返回 stdout 文本（失败返回 null） */
function execText(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    let out = ''
    const proc = spawn(cmd, args, { windowsHide: true })
    proc.stdout.on('data', (d) => (out += d.toString()))
    proc.stderr.on('data', (d) => (out += d.toString()))
    proc.on('error', () => resolve(null))
    proc.on('close', (code) => resolve(code === 0 ? out.trim() : null))
  })
}

/** 探测单个候选 node 可执行文件的版本 */
async function probe(candidate: string): Promise<{ version: string; path: string } | null> {
  const out = await execText(candidate, ['--version'])
  if (!out) return null
  const m = out.match(/v?(\d+\.\d+\.\d+)/)
  if (!m) return null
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

/** 检测系统已安装的 Node（走 PATH 探测裸 node 命令） */
export async function detectSystemNode(): Promise<NodeRuntime[]> {
  const out = await execText('node', ['--version'])
  if (!out) return []
  const m = out.match(/v?(\d+\.\d+\.\d+)/)
  if (!m) return []
  let realPath = 'node'
  try {
    if (process.platform === 'win32') {
      const where = await execText('where', ['node'])
      if (where) realPath = where.split(/\r?\n/)[0] ?? realPath
    } else {
      const which = await execText('which', ['node'])
      if (which) realPath = which.split(/\r?\n/)[0] ?? realPath
    }
  } catch {
    /* ignore */
  }
  return [{ name: `Node ${m[1] ?? ''}`, version: m[1] ?? '', path: realPath, source: 'system' }]
}

/** 列出所有可用 Node 运行时（便携 + 系统） */
export async function listNodeRuntimes(): Promise<NodeRuntime[]> {
  const list: NodeRuntime[] = []
  const binDir = portableNodeBinDir()
  if (binDir) {
    const exe = portableNodeExe()
    const p = await probe(exe)
    if (p) list.push({ name: `Node ${p.version} (便携)`, version: p.version, path: p.path, source: 'portable' })
  }
  list.push(...(await detectSystemNode()))
  return list
}

// ---------- zip / tar.gz 下载与解压 ----------

/** 便携发行包体积上限（Node win zip 实测 ~30MB、tar.gz ~50MB，200MB 为异常/篡改留余量） */
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024
/** zip entry 解压总量上限（解压炸弹闸） */
const MAX_EXTRACT_TOTAL_BYTES = 512 * 1024 * 1024

/**
 * 下载 URL 到本地文件（照 python-runtime 同款：safeFetch 逐跳校验 + 体积/超时上限）。
 */
async function downloadToFile(url: string, dest: string): Promise<void> {
  const res = await safeFetch(url, {
    timeoutMs: 180_000,
    maxBytes: MAX_DOWNLOAD_BYTES,
    headers: { 'User-Agent': 'PocketAI' },
    useProxy: true
  })
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`下载失败：HTTP ${res.status}`)
  }
  fs.writeFileSync(dest, res.body)
}

/** zip entry 名归一后做 zip-slip / 绝对路径 / 盘符检查；违规直接抛错（照 mcpb-install 同款，导出供测试） */
export function safeZipEntryRelPath(rawName: string): string {
  const name = rawName.replace(/\\/g, '/')
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.startsWith('//')) {
    throw new Error(`包内出现绝对路径 entry，已拒绝: ${rawName}`)
  }
  const segments = name.split('/')
  if (segments.some((s) => s === '..')) {
    throw new Error(`包内出现 .. 路径段，已拒绝: ${rawName}`)
  }
  return segments.filter((s) => s !== '').join('/')
}

/** 流式读取 zip entry，超限立刻销毁流（解压炸弹不能等全读进内存才算账） */
function readEntryBounded(entry: unzipper.File, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const stream = entry.stream()
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const fail = (e: Error) => {
      if (settled) return
      settled = true
      try {
        stream.destroy()
      } catch {}
      reject(e)
    }
    stream.on('data', (c: Buffer) => {
      if (settled) return
      total += c.length
      if (total > maxBytes) {
        fail(new Error(`包内文件超过 ${maxBytes} 字节上限，已终止解压`))
        return
      }
      chunks.push(c)
    })
    stream.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
    stream.on('error', fail)
  })
}

/**
 * 解压 Windows zip 发行包（unzipper）。
 * 安全：entry 名归一 + 越界复核双重防护，解压按流式计数防炸弹。
 */
async function extractNodeZip(zipPath: string, destDir: string): Promise<void> {
  const fileBytes = fs.readFileSync(zipPath)
  const zip = await unzipper.Open.buffer(fileBytes)
  let totalBytes = 0
  for (const entry of zip.files) {
    if (entry.type === 'Directory') continue
    const rel = safeZipEntryRelPath(entry.path)
    const target = path.resolve(destDir, rel)
    if (!target.startsWith(path.resolve(destDir) + path.sep)) {
      throw new Error(`entry 解析后越出解包目录，已拒绝: ${entry.path}`)
    }
    const data = await readEntryBounded(entry, MAX_DOWNLOAD_BYTES)
    totalBytes += data.length
    if (totalBytes > MAX_EXTRACT_TOTAL_BYTES) {
      throw new Error(`解压总量超过 ${MAX_EXTRACT_TOTAL_BYTES} 字节上限，已终止`)
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, data)
  }
}

/** 下载并解压便携 Node 到 runtime 目录 */
export async function downloadPortableNode(
  onProgress?: (percent: number, stage: 'download' | 'extract' | 'done') => void
): Promise<NodeRuntime> {
  const url = nodeDownloadUrl()
  if (!url) throw new Error(`不支持的平台：${platformKey()}`)

  const dir = portableDir()
  // 先清理旧的（若存在）
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })

  const isZip = process.platform === 'win32'
  const tmpArchive = path.join(dir, isZip ? 'node.zip' : 'node.tar.gz')

  // 下载（重试 3 次）；每次下载后立即做 SHA256 钉版校验，不通过按下载失败重试
  let lastErr: Error | null = null
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      onProgress?.(0, 'download')
      await downloadToFile(url, tmpArchive)
      verifyNodeArchiveHash(tmpArchive)
      lastErr = null
      break
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e))
      if (fs.existsSync(tmpArchive)) fs.unlinkSync(tmpArchive)
      await new Promise((r) => setTimeout(r, 1000 * attempt))
    }
  }
  if (lastErr) throw new Error(`便携 Node 下载失败：${lastErr.message}`)

  // 解压
  onProgress?.(0, 'extract')
  try {
    if (isZip) await extractNodeZip(tmpArchive, dir)
    else await extractTarGz(tmpArchive, dir)
  } catch (e) {
    throw new Error(`便携 Node 解压失败：${errMsg(e)}`)
  } finally {
    if (fs.existsSync(tmpArchive)) fs.unlinkSync(tmpArchive)
  }

  // 验证
  const exe = portableNodeExe()
  const p = await probe(exe)
  if (!p) throw new Error('便携 Node 安装验证失败：无法执行 node --version')

  onProgress?.(100, 'done')
  return { name: `Node ${p.version} (便携)`, version: p.version, path: p.path, source: 'portable' }
}

/** 已下载便携 Node 的信息（未下载返回 exists:false） */
export function getPortableNodeInfo(): { path: string; binDir: string | null; exists: boolean } {
  const exe = portableNodeExe()
  return { path: exe, binDir: portableNodeBinDir(), exists: fs.existsSync(exe) }
}

// Ollama 便携运行时管理：下载官方便携发行包 → 解压到 runtime/ → 以平台目录为模型库启动
//
// 设计目标（与便携 Python 同一哲学）：
//  - 不写系统目录、不要管理员权限、不污染 PATH；
//  - 二进制在 runtime/ollama-{platform}-{arch}/，模型在 data/ollama-models/，整个平台文件夹可拷走；
//  - 若系统已装 Ollama 且 11434 在跑，直接复用，不重复下载、不争抢端口；
//  - 发行包 SHA256 钉版（取自 GitHub Release API 的 digest），下载后、解压前校验。
//
// v0.34 起发行包格式：Windows = zip（~1.4GB，含 CUDA 库），Linux = tar.zst（~1.4GB）。
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import { sha256File } from '../hash-file'
import unzipper from 'unzipper'
import { RUNTIME_DIR, DATA_DIR } from '../portable'
import { errMsg } from '../error'
import { safeFetch, safeFetchResponse } from '../net/safe-fetch'
import { createLogger } from '../logger'
import { appConfigRepo } from '../db/repositories/app-config.repo'
import {
  parseOllamaPs,
  parseOllamaTags,
  type OllamaLoadedModel,
  type OllamaModelDetail
} from '../../shared/ollama-models'
import type {
  OllamaRuntimeStatus,
  OllamaInstallEvent,
  OllamaLiveness,
  OllamaPullEvent
} from '../../shared/types'
import { classifyProbeFailure, OLLAMA_PROBE_TIMEOUT_MS } from '../../shared/ollama-probe'

const log = createLogger('ollama')

const OLLAMA_VERSION = 'v0.40.17'
const HOST = '127.0.0.1'
const PORT = 11434
const BASE_URL = `http://${HOST}:${PORT}`
// §380：等待预算搬到 shared——设置页那句"未在 {seconds} 秒内答话"要报同一个数，不能两处各抄一遍

/** app_config 里的下载镜像前缀（gh-proxy 风格：前缀直接拼官方完整 URL）；空=官方源 */
const K_MIRROR = 'ollama_download_mirror'

interface AssetSpec {
  file: string
  /** GitHub Release API 提供的 sha256 digest（权威，升级版本时重新查取） */
  sha256: string
  format: 'zip' | 'tar.zst'
  size: number
}

/**
 * 钉版资产表（仅 amd64；arm64 Windows / arm64 Linux 暂不支持，UI 会如实告知）。
 * 体积大是因为含 CUDA/ROCm 推理库；CPU-only 用户也用同一包（ollama 按硬件自动选择）。
 */
const ASSETS: Partial<Record<string, AssetSpec>> = {
  'win32-x64': {
    file: 'ollama-windows-amd64.zip',
    sha256: '3dd80f6e3a9699f2eadf4ac418f00529cee594df9557541806eda1f1f3f5588a',
    format: 'zip',
    size: 1_618_522_644
  },
  'linux-x64': {
    file: 'ollama-linux-amd64.tar.zst',
    sha256: '1df9d6228bac5a22e420b242708c0d10e5b886db97bab99d446a41760f4e79af',
    format: 'tar.zst',
    size: 1_545_470_208
  }
}

/** 下载硬上限 = 钉版体积 +10%（防异常/篡改把磁盘写满） */
const MAX_DOWNLOAD_BYTES = (spec: AssetSpec) => Math.floor(spec.size * 1.1)
const DOWNLOAD_TIMEOUT_MS = 40 * 60 * 1000
/** 模型拉取是长流（可能几十分钟）；沿用下载档的耐心，不用 safeFetch 的 15s 默认值 */
const PULL_TIMEOUT_MS = 40 * 60 * 1000

function platformKey(): string {
  return `${process.platform}-${process.arch}`
}

function installDir(): string {
  return path.join(RUNTIME_DIR, `ollama-${process.platform}-${process.arch}`)
}

/** 模型库锚定平台数据目录：U 盘拔走模型随行，不写 ~/.ollama */
function modelsDir(): string {
  return path.join(DATA_DIR, 'ollama-models')
}

/** 各平台解压后的可执行文件路径 */
function portableExe(): string | null {
  const dir = installDir()
  if (process.platform === 'win32') return path.join(dir, 'ollama.exe')
  if (process.platform === 'linux') return path.join(dir, 'usr', 'bin', 'ollama')
  return null
}

function officialDownloadUrl(spec: AssetSpec): string {
  return `https://github.com/ollama/ollama/releases/download/${OLLAMA_VERSION}/${spec.file}`
}

/** 镜像前缀（app_config）；DB 未就绪时静默回退官方源 */
function getMirror(): string {
  try {
    return (appConfigRepo.get(K_MIRROR) || '').trim()
  } catch {
    return ''
  }
}

// ---------- 本地 API 探测：仍走 safeFetch，但只对 BASE_URL 这个精确 origin 放行环回地址 ----------

async function apiGetJson<T>(apiPath: string, timeoutMs = OLLAMA_PROBE_TIMEOUT_MS): Promise<T | null> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await safeFetch(`${BASE_URL}${apiPath}`, {
      signal: ctrl.signal,
      timeoutMs,
      maxRedirects: 0,
      allowPrivateOrigin: BASE_URL
    })
    if (res.status < 200 || res.status >= 300) return null
    return JSON.parse(res.body.toString('utf8')) as T
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * §380：存活探测单独一条路，结果带原因。改前这里是 `apiGetJson('/api/version') != null`，
 * 于是那条 `catch { return null }` 把「连接被拒（真没跑）」与「3 秒没答话／回了 503／JSON 读不出」
 * 压成同一个 null ⇒ 上层一律画「未运行」，把**我们不知道**签成了**确定没有**。
 *
 * 顺带把版本号在这一次探测里就交出去：改前 `getStatus()` 为拿版本又发第二发 `/api/version`，
 * 那一发自己也可能超时 ⇒ "running:true 却 version:null" 这种自相矛盾的读数本来就存在。
 */
async function probeLiveness(timeoutMs = OLLAMA_PROBE_TIMEOUT_MS): Promise<{ liveness: OllamaLiveness; version: string | null }> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await safeFetch(`${BASE_URL}/api/version`, {
      signal: ctrl.signal,
      timeoutMs,
      maxRedirects: 0,
      allowPrivateOrigin: BASE_URL
    })
    // 有人监听不等于 API 可用，而非 2xx 究竟算不算"跑得起来能用"我们并不知道 ⇒ 不是 down
    if (res.status < 200 || res.status >= 300) return { liveness: 'unknown', version: null }
    const body = JSON.parse(res.body.toString('utf8')) as { version?: string }
    return { liveness: 'up', version: body.version ?? null }
  } catch (e) {
    return { liveness: classifyProbeFailure(e), version: null }
  } finally {
    clearTimeout(timer)
  }
}

/** 动作挡板用的布尔（要不要再 spawn 一个 serve、健康轮询到了没有）；**界面上的"运行中/已停止"不许用它** */
async function isApiUp(): Promise<boolean> {
  return (await probeLiveness()).liveness === 'up'
}

async function listApiModelDetails(): Promise<OllamaModelDetail[]> {
  const r = await apiGetJson<unknown>('/api/tags')
  return parseOllamaTags(r)
}

async function listApiModels(): Promise<string[]> {
  // 名字列表走同一份解析，避免出现"一处只读 name、一处读全量"的两条真相
  return (await listApiModelDetails()).map((m) => m.name)
}

/**
 * /api/ps 的账面驻留。sizeVramBytes 是 Ollama 自己的记账，**不等于 nvidia-smi 实占**：
 * V-0 里 ps 曾报三个模型同驻（合计恰等于显存总量），而真生成时后者把前者顶掉。
 */
async function listLoadedModels(): Promise<OllamaLoadedModel[]> {
  const r = await apiGetJson<unknown>('/api/ps')
  return parseOllamaPs(r)
}

// ---------- 便携 serve 进程 ----------

let serveProc: ChildProcess | null = null

async function killTree(proc: ChildProcess): Promise<void> {
  const pid = proc.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      // ollama.exe 会衍生 runner 子进程，必须 /T 整树终止
      // U-12 必须 await taskkill 完成，否则进程残留导致退出后 11434 端口下次冲突
      try {
        await execText('taskkill', ['/pid', String(pid), '/T', '/F'])
      } catch {
        /* taskkill 失败不阻塞退出流程；系统 killTreePid 路径会把错误抛给调用方 */
      }
    } else {
      // spawn 时 detached:true → 负 pid 杀整个进程组
      try {
        process.kill(-pid, 'SIGTERM')
      } catch {
        process.kill(pid, 'SIGTERM')
      }
    }
  } catch {
    /* 进程已退出 */
  }
}

/**
 * 启动便携 serve；若 11434 已有服务（系统 Ollama）则直接复用。
 *
 * 启动前做两件事兜住 Windows 上常见的崩溃：
 *   ① manifests 目录预清理 — Ollama 0.40.17 在 Windows 上首次启动会清旧 manifest，
 *      但如果目录是上个实例留下的残留，Go 的 os.Remove 会 race condition 秒崩
 *      （Error: remove ... manifests-v2: Access is denied.）；预先空/删一次让 serve 从零建
 *   ② 端口归属检查 — 如果 11434 被非我们自己 spawn 的进程占着（系统 Ollama 自启、
 *      上次退出没杀干净、甚至其他程序），就不盲目 spawn —— 新 serve 会 bind 失败，
 *      面板再报"启动后立即退出"，浪费用户排错时间
 */
async function startServe(): Promise<{ started: boolean; reused: boolean }> {
  if (await isApiUp()) return { started: false, reused: true }

  const exe = portableExe()
  if (!exe || !fs.existsSync(exe)) {
    throw new Error('便携 Ollama 未安装，请先下载')
  }

  fs.mkdirSync(modelsDir(), { recursive: true })

  // ① manifests 目录预清理（解决 race condition 秒崩）
  //    **只删空目录**。如果目录里有 manifest（用户已拉过模型），绝对不能删 ——
  //    删了 serve 就看不到任何模型，用户在面板里又得重新 pull。
  //    我们要解决的 race condition 场景是「空目录」，正常有内容的 manifests 永远不动。
  for (const sub of ['manifests-v2', 'manifests']) {
    const dir = path.join(modelsDir(), sub)
    try {
      if (!fs.existsSync(dir)) continue
      const entries = fs.readdirSync(dir)
      if (entries.length === 0) {
        // 空目录 —— race condition 场景，删掉让 serve 从零建
        fs.rmSync(dir, { recursive: true, force: true })
        log.debug(`ollama 预清理空目录: ${dir}`)
      } else {
        // 有 manifest —— 跳过，不要碰用户已拉的模型
        log.debug(`ollama 预清理跳过（有 ${entries.length} 个 manifest）: ${dir}`)
      }
    } catch {
      // 删不掉就跳过——最坏 serve 会再次尝试，最多就是再崩一次，但主流程不阻塞
      log.debug(`ollama 预清理跳过（目录可能被锁）: ${dir}`)
    }
  }

  // ② 端口归属检查（非自己进程占着就不 spawn）
  const pid = await findListenPid().catch(() => null)
  if (pid != null && pid !== process.pid && !serveProc) {
    // 有进程占着 11434，但 API 探测刚才又失败了 → 可能是系统 Ollama 启动中、
    // 或别的东西挂着端口没应答。不等它了，直接报清楚让用户处理。
    // （serveProc 分支：上次我们 spawn 的 serve 可能还在，允许继续走）
    throw new Error(
      `端口 ${PORT} 被进程 ${pid} 占用，但 Ollama API 无响应；请先在面板停止系统 Ollama 或重启 PocketAI 后再试`
    )
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OLLAMA_HOST: `${HOST}:${PORT}`,
    OLLAMA_MODELS: modelsDir()
  }
  if (process.platform === 'linux') {
    // tgz 布局：usr/bin/ollama + usr/lib/ollama/*，手动指定库搜索路径
    const libDir = path.join(installDir(), 'usr', 'lib', 'ollama')
    env.LD_LIBRARY_PATH = [libDir, env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter)
  }

  serveProc = spawn(exe, ['serve'], {
    cwd: path.dirname(exe),
    env,
    windowsHide: true,
    detached: process.platform !== 'win32'
  })
  serveProc.stdout?.on('data', () => { /* 吞掉常规日志，避免污染主进程输出 */ })
  serveProc.stderr?.on('data', (d) => {
    const msg = String(d).trim()
    if (msg) log.debug(msg)
  })
  serveProc.on('error', (e) => {
    log.warn(`ollama serve 启动失败：${errMsg(e)}`)
    serveProc = null
  })
  serveProc.on('exit', (code) => {
    if (code !== 0 && code !== null) log.warn(`serve 退出，code=${code}`)
    serveProc = null
  })

  // 健康轮询（最多约 30s；首次启动要加载 GPU 库）
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000))
    if (serveProc.killed || serveProc.exitCode !== null) {
      throw new Error('Ollama 服务启动后立即退出，可能被安全软件拦截或缺少系统依赖（Linux 需 glibc 2.31+）')
    }
    if (await isApiUp()) return { started: true, reused: false }
  }
  await killTree(serveProc)
  serveProc = null
  throw new Error('Ollama 服务启动超时（30 秒内未响应），请检查端口 11434 是否被占用')
}

/** 仅停止本平台启动的便携 serve；系统 Ollama 不动 */
async function stopServe(): Promise<void> {
  if (!serveProc) return
  const proc = serveProc
  serveProc = null
  await killTree(proc)
}

// ---------- 系统 Ollama 停止：严格校验后才动进程 ----------

/** 从端口查询命令输出里解析唯一监听 PID；多个不同 PID 或格式不符一律拒绝（不猜） */
export function parseListenPid(stdout: string, platform: NodeJS.Platform, port = PORT): number | null {
  const pids = new Set<number>()
  if (platform === 'win32') {
    for (const rawLine of stdout.split(/\r?\n/)) {
      const cols = rawLine.trim().split(/\s+/)
      const proto = cols[0] ?? ''
      const local = cols[1] ?? ''
      const state = cols[3] ?? ''
      // netstat -ano：Proto / Local / Foreign / State / PID；只认本地地址端口，且必须 LISTENING
      if (cols.length < 5 || proto.toUpperCase() !== 'TCP' || state.toUpperCase() !== 'LISTENING') continue
      const localPort = local.match(/:(\d+)$/)
      if (!localPort || Number(localPort[1]) !== port) continue
      const pid = Number(cols[cols.length - 1] ?? '')
      if (Number.isInteger(pid) && pid > 0) pids.add(pid)
    }
  } else {
    // lsof -tiTCP:<port> -sTCP:LISTEN：每行一个 PID
    for (const line of stdout.split(/\r?\n/)) {
      const token = line.trim()
      if (!/^\d+$/.test(token)) continue
      const pid = Number(token)
      if (pid > 0) pids.add(pid)
    }
  }
  return pids.size === 1 ? [...pids][0] ?? null : null
}

/** execFile 的参数数组形式（不经 shell）+ 超时/缓冲上限，供端口与进程身份查询共用 */
function execText(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        // U-12 友好翻译：让上层 findListenPid / verifySystemOllamaIdentity 拿到可读错误
        // 而不是只看到原生 Node 错误码
        if (err.code === 'ENOENT') {
          reject(new Error(`未找到系统命令「${cmd}」，请确保 netstat / lsof 已安装`))
        } else if (err.code === 'ETIMEDOUT') {
          reject(new Error(`命令「${cmd}」执行超时（5s），系统可能卡顿或命令被挂起`))
        } else if (err.killed) {
          reject(new Error(`命令「${cmd}」执行超时（5s），已被强制终止`))
        } else {
          reject(err)
        }
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

async function findListenPid(): Promise<number | null> {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execText('netstat', ['-ano', '-p', 'tcp'])
      return parseListenPid(stdout, process.platform, PORT)
    }
    const { stdout } = await execText('lsof', ['-nP', `-tiTCP:${PORT}`, '-sTCP:LISTEN'])
    return parseListenPid(stdout, process.platform, PORT)
  } catch (e) {
    log.warn(`查询 ${PORT} 端口占用失败：${errMsg(e)}`)
    return null
  }
}

/** 进程名/命令行必须能证明是 ollama；读不到、查不到、名字不符都判失败 */
async function verifySystemOllamaIdentity(pid: number): Promise<boolean> {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execText('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'])
      const line = stdout.split(/\r?\n/).find((l) => l.includes(String(pid)))
      return !!line && /ollama/i.test(line)
    }
    if (process.platform === 'linux') {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim()
      return /ollama/i.test(cmdline)
    }
    const { stdout } = await execText('ps', ['-p', String(pid), '-o', 'command='])
    return /ollama/i.test(stdout)
  } catch {
    return false
  }
}

/** 按 PID 终止整棵树；与便携版 killTree 不同，这里必须把错误交给调用方 */
async function killTreePid(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`无效进程 PID：${pid}`)
  if (process.platform === 'win32') {
    await execText('taskkill', ['/pid', String(pid), '/T', '/F'])
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    // spawn 时可能不是进程组组长；退回单 PID，仍失败就把错误上抛
    process.kill(pid, 'SIGTERM')
  }
}

/**
 * 停止系统 Ollama（用户自行安装/启动、本应用没有进程句柄的那一版）。
 * 全局破坏性操作：先复测 API，再反查唯一监听 PID，严格校验进程身份，最后才杀树并复测。
 * 任何一步对不上都返回 ok:false，绝不误杀、不强制杀、不提权。
 */
export async function stopSystemOllama(): Promise<{ ok: boolean; error?: string }> {
  const before = await probeLiveness()
  if (before.liveness !== 'up') {
    return {
      ok: false,
      error: before.liveness === 'down'
        ? 'Ollama 当前未运行，无需停止'
        : '无法确认 Ollama 是否在运行，未停止任何进程'
    }
  }

  const pid = await findListenPid()
  if (pid == null) return { ok: false, error: `无法唯一确认监听 ${PORT} 的进程，未停止任何进程` }
  if (pid === process.pid || pid === serveProc?.pid) {
    return { ok: false, error: `${PORT} 由本应用启动的服务占用，请从面板停止便携版，未停止系统进程` }
  }
  if (!(await verifySystemOllamaIdentity(pid))) {
    return { ok: false, error: `进程 ${pid} 无法确认是 Ollama，未停止任何进程` }
  }

  try {
    await killTreePid(pid)
  } catch (e) {
    const detail = errMsg(e)
    const denied = /EPERM|EACCES|没有权限|拒绝访问|Access is denied|operation not permitted/i.test(detail)
    return {
      ok: false,
      error: denied
        ? `没有权限停止 Ollama（${detail}），请以管理员身份运行，或从系统托盘手动停止`
        : `停止 Ollama 失败：${detail}`
    }
  }

  // 杀树后必须看到 API 真的不再应答；unknown 也不算成功（不能把"不知道"说成"已停止"）
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 500))
    const after = await probeLiveness()
    if (after.liveness === 'down') return { ok: true }
  }
  return { ok: false, error: 'Ollama 仍在运行（或无法确认是否已停止），未强制终止' }
}

// ---------- 下载与解压 ----------

async function verifyHash(filePath: string, spec: AssetSpec): Promise<void> {
  const actual = await sha256File(filePath)
  const expected = Buffer.from(spec.sha256, 'hex')
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error(
      `Ollama 发行包校验和不匹配（下载损坏或被篡改），期望 ${spec.sha256.slice(0, 12)}…，实际 ${actual.toString('hex').slice(0, 12)}…`
    )
  }
}

/** zip 条目名安全校验（与 backup-service 同一 Zip Slip 规则；本地副本避免拉入备份模块重依赖链） */
function isSafeZipEntryName(rawName: string): boolean {
  const name = String(rawName ?? '').replace(/\\/g, '/')
  if (!name) return false
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return false
  return !name.split('/').includes('..')
}

async function extractZip(archive: string, dest: string): Promise<void> {
  // 与 backup-service 同一范式：Open.file 先读中央目录预校验全部条目（防 Zip Slip），
  // 再用 Extract 落盘到全新创建的 dest
  const zip = await unzipper.Open.file(archive)
  for (const f of zip.files) {
    if (!isSafeZipEntryName(f.path)) {
      throw new Error(`zip 条目路径非法，已中止解压：${f.path}`)
    }
  }
  await new Promise<void>((resolve, reject) => {
    fs.createReadStream(archive)
      .on('error', reject)
      .pipe(unzipper.Extract({ path: dest }))
      .on('close', resolve)
      .on('error', reject)
  })
}

/** 执行一条解压命令，成功 resolve 失败 reject（收集 stderr 用于提示） */
function runExtract(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { windowsHide: true })
    let err = ''
    proc.stderr.on('data', (d) => (err += d.toString()))
    proc.on('error', reject)
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `exit ${code}`))))
  })
}

/** L6：系统 tar 不校验条目，解压完成后拒绝任何符号链接（含逃逸链接） */
function assertNoSymlinks(root: string): void {
  const walk = (dir: string): void => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      const st = fs.lstatSync(full)
      if (st.isSymbolicLink()) throw new Error(`解压结果含符号链接，已拒绝：${full}`)
      if (st.isDirectory()) walk(full)
    }
  }
  if (fs.existsSync(root)) walk(root)
}

async function extractTarZst(archive: string, dest: string): Promise<void> {
  // 现代 GNU tar / Windows 11 bsdtar 能按内容自动识别 zstd；不行再显式指定 zstd 程序
  try {
    await runExtract('tar', ['-xf', archive, '-C', dest])
    return
  } catch (e1) {
    try {
      await runExtract('tar', ['--use-compress-program=zstd', '-xf', archive, '-C', dest])
      return
    } catch {
      throw new Error(
        `解压 tar.zst 失败：系统缺少 zstd 支持（Ubuntu/Debian 可执行 sudo apt install zstd；错误：${errMsg(e1).slice(0, 200)}）`
      )
    }
  }
}

/** 下载并解压便携 Ollama */
async function install(onEvent?: (e: OllamaInstallEvent) => void): Promise<OllamaRuntimeStatus> {
  const spec = ASSETS[platformKey()]
  if (!spec) throw new Error(`当前平台（${platformKey()}）暂无便携 Ollama 发行包，仅支持 Windows x64 / Linux x64`)
  if (await isApiUp()) throw new Error('已检测到运行中的 Ollama 服务（系统安装版），无需重复安装便携版')

  const dir = installDir()
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const tmpArchive = path.join(dir, spec.file)

  const url = (() => {
    const official = officialDownloadUrl(spec)
    const mirror = getMirror()
    // gh-proxy 类约定：代理地址前缀 + 官方完整 URL
    return mirror ? `${mirror.replace(/\/+$/, '')}/${official}` : official
  })()

  // 下载（2 次重试）
  let lastErr: Error | null = null
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      onEvent?.({ stage: 'download', percent: 0, receivedBytes: 0, totalBytes: spec.size })
      await safeFetch(url, {
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        maxBytes: MAX_DOWNLOAD_BYTES(spec),
        sinkFile: tmpArchive,
        headers: { 'User-Agent': 'PocketAI' },
        useProxy: true,
        onProgress: (received, total) => {
          const t = total ?? spec.size
          onEvent?.({
            stage: 'download',
            percent: Math.min(94, (received / t) * 94),
            receivedBytes: received,
            totalBytes: t
          })
        }
      })
      lastErr = null
      break
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e))
      if (fs.existsSync(tmpArchive)) fs.rmSync(tmpArchive, { force: true })
      await new Promise((r) => setTimeout(r, 1500 * attempt))
    }
  }
  if (lastErr) throw new Error(`下载失败：${lastErr.message}（可在设置中切换国内镜像后重试）`)

  // 钉版校验
  onEvent?.({ stage: 'verify', percent: 95 })
  await verifyHash(tmpArchive, spec)

  // 解压
  onEvent?.({ stage: 'extract', percent: 96 })
  try {
    if (spec.format === 'zip') await extractZip(tmpArchive, dir)
    else {
      await extractTarZst(tmpArchive, dir)
      assertNoSymlinks(dir)
    }
  } catch (e) {
    throw new Error(`解压失败：${errMsg(e)}`)
  } finally {
    fs.rmSync(tmpArchive, { force: true })
  }

  // Linux 二进制补执行权限
  const exe = portableExe()
  if (exe && process.platform === 'linux') {
    try {
      fs.chmodSync(exe, 0o755)
    } catch {
      /* 某些 FAT 格式 U 盘不支持权限位，忽略 */
    }
  }

  // 验证可执行
  onEvent?.({ stage: 'verify', percent: 99 })
  if (!exe || !fs.existsSync(exe)) throw new Error('安装验证失败：解压后未找到 ollama 可执行文件')
  const ver = await probeExeVersion(exe)
  if (!ver) throw new Error('安装验证失败：ollama --version 无响应，可能被安全软件拦截')

  onEvent?.({ stage: 'done', percent: 100 })
  return getStatus()
}

function probeExeVersion(exe: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(exe, ['--version'], { windowsHide: true, timeout: 8000 }, (_err, stdout, stderr) => {
      const m = `${stdout} ${stderr}`.match(/(\d+\.\d+\.\d+)/)
      resolve(m ? m[1] ?? null : null)
    })
  })
}

// ---------- 模型拉取（/api/pull NDJSON 流式） ----------

let pullCtrl: AbortController | null = null

async function pullModel(model: string, onEvent?: (e: OllamaPullEvent) => void): Promise<void> {
  // §380：两种失败脸分两句话。「没在跑」与「3 秒没答话」不是一回事，
  // 把后者也说成"未运行"会让人去装/起一遍——而那正是超时想避免的。
  const { liveness } = await probeLiveness()
  if (liveness === 'down') throw new Error('Ollama 服务未运行，请先启动')
  if (liveness === 'unknown') throw new Error('未能确认 Ollama 服务状态（探测没有成功），请重试')
  if (!/^[\w.\-:]+(\/[\w.\-:]+)*$/.test(model)) {
    // 仅允许模型名安全字符，防止把任意 JSON/头注入到本地 API
    throw new Error('模型名包含非法字符')
  }

  pullCtrl?.abort()
  const ctrl = new AbortController()
  pullCtrl = ctrl

  const res = await safeFetchResponse(`${BASE_URL}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: model, stream: true }),
    signal: ctrl.signal,
    timeoutMs: PULL_TIMEOUT_MS,
    maxBytes: 50 * 1024 * 1024,
    maxRedirects: 0,
    allowPrivateOrigin: BASE_URL
  })
  if (!res.ok || !res.body) throw new Error(`拉取请求失败：HTTP ${res.status}`)

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  // 聚合多层下载进度：Ollama 按 digest 分层下载，每层有独立的 total/completed。
  // 若直接用单层的 completed/total 显示，层切换时进度会从 80% 跳回 0%。
  // 这里维护 digest → {total, completed}，整体进度 = Σcompleted / Σtotal。
  const layers = new Map<string, { total: number; completed: number }>()
  let lastPercent = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        const evt = JSON.parse(line) as {
          status?: string; digest?: string; total?: number; completed?: number; error?: string
        }
        if (evt.error) {
          // Ollama 原生返回 "EOF" / "connection reset" 等网络中断错误，
          // 翻译为用户可理解的提示
          const msg = evt.error.toLowerCase()
          if (msg.includes('eof') || msg.includes('connection reset') || msg.includes('broken pipe')) {
            throw new Error('下载连接中断，请检查网络后重试（Ollama 服务正常）')
          }
          throw new Error(evt.error)
        }

        // Ollama 的下载进度行 status 形如 "downloading sha256:…"（digest 拼在状态串里），
        // 不能做全等匹配；这里直接以 digest/total 字段为判据，兼容 pulling <digest> 等阶段。
        // verifying/writing manifest 等无 total 的行不参与聚合，保持原进度。
        if (evt.digest && evt.total != null) {
          layers.set(evt.digest, { total: evt.total, completed: evt.completed ?? 0 })
        }

        let percent = 0
        let totalSum = 0
        let completedSum = 0
        for (const l of layers.values()) {
          totalSum += l.total
          completedSum += Math.min(l.completed, l.total)
        }
        if (totalSum > 0) {
          percent = Math.min(100, (completedSum / totalSum) * 100)
        }
        // 单调递增：防止层切换或校验阶段导致进度回退
        if (percent < lastPercent) percent = lastPercent
        else lastPercent = percent

        const finished = evt.status === 'success'
        if (finished) percent = 100
        onEvent?.({ model, status: evt.status ?? '', percent, done: finished })
        if (finished) return
      }
    }
  } finally {
    if (pullCtrl === ctrl) pullCtrl = null
  }
}

function abortPull(): void {
  pullCtrl?.abort()
  pullCtrl = null
}

// ---------- 状态聚合 ----------

async function getStatus(): Promise<OllamaRuntimeStatus> {
  const spec = ASSETS[platformKey()]
  const exe = portableExe()
  const installed = !!exe && fs.existsSync(exe)
  const { liveness, version } = await probeLiveness()
  // §380：清单只在答上了话那一支去取。`unknown` 时留空数组**不等于**"确实没有模型"，
  // 消费面必须先判 `liveness` 再读这份清单（闸门钉住那一侧：`tests/ollama-liveness-gate-380.test.ts`）。
  const models = liveness === 'up' ? await listApiModels() : []
  return {
    platformSupported: !!spec,
    installed,
    liveness,
    source: liveness === 'up' ? (serveProc ? 'portable' : 'system') : null,
    version,
    installDir: installed && exe ? path.dirname(exe) : null,
    modelsDir: modelsDir(),
    downloadUrl: spec ? officialDownloadUrl(spec) : null,
    downloadBytes: spec?.size ?? null,
    models
  }
}

export const ollamaRuntime = {
  getStatus,
  install,
  start: startServe,
  stop: stopServe,
  /** 停止用户自行安装/启动的系统 Ollama（严格校验后才动进程） */
  stopSystemOllama,
  listModels: listApiModels,
  /** 模型明细（含体积与 digest）——容量判据与判据缓存失效键的输入，V4-Iter-140 */
  listModelDetails: listApiModelDetails,
  /** /api/ps 的账面驻留（不等于实占，见 shared/ollama-models 注释） */
  listLoadedModels,
  pullModel,
  abortPull,
  /** 应用退出时调用：只清理本平台启动的 serve */
  cleanup: stopServe,
  getMirror,
  setMirror: (prefix: string): void => {
    const v = String(prefix ?? '').trim()
    // 空值=回官方源；非空必须是 http(s) 前缀（真正下载时 safeFetch 还会逐跳做 SSRF 校验）
    if (v && !/^https?:\/\/[^\s/$.?#].\S*$/i.test(v)) {
      throw new Error('镜像地址需以 http:// 或 https:// 开头')
    }
    appConfigRepo.set(K_MIRROR, v)
  },
  mirrorConfigKey: K_MIRROR
}

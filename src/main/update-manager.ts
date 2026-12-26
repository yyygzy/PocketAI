import { app, webContents } from 'electron'
import { autoUpdater } from 'electron-updater'
import EventEmitter from 'node:events'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { IPC, type UpdateStatus, type UpdateEvent } from '../shared/types'
import { compareVersionStrings } from '../shared/version'
import { acquireKeepAwake, releaseKeepAwake } from './keep-awake'
import { appConfigRepo } from './db/repositories/app-config.repo'
import { downloadAsarPatch, restartToApplyPatch, isPatchPending, clearPendingPatch } from './update/asar-patcher'
import { DATA_DIR, isPortableRuntime } from './portable'
import { licenseService } from './license/license'
import { safeFetch } from './net/safe-fetch'
import { safeHandle, argsSchema, z } from './ipc/safe-handle'
import { createLogger } from './logger'
import { errMsg } from './error'

/** GitHub Releases API 条目（仅用到的字段） */
interface GitHubReleaseApi {
  draft: boolean
  tag_name?: string
  name?: string
  published_at?: string
  body?: string
  html_url?: string
  prerelease?: boolean
  assets?: Array<{
    name?: string
    size?: number
    digest?: string
    browser_download_url?: string
  }>
}

// ─── 单例 UpdateManager ──────────────────────────────────────────
// 负责封装 electron-updater，维护状态机 + 互斥锁
// 事件通过 IPC.UPDATE_EVENT 通道推送到渲染进程

const log = createLogger('update')

/** 更新期结束时的统一提示（UI 另有 i18n 文案，这里只作为 IPC 兜底） */
const UPDATES_ENDED_MSG = '更新期已结束：当前版本可继续使用，如需获取新版本请续购更新'

/** 便携版只能「查」新版本：electron-builder 的 portable 包不生成 app-update.yml */
const RELEASE_API_URL = 'https://api.github.com/repos/yyygzy/PocketAI/releases/latest'
/** 兜底下载页（Releases API 没给 html_url 时用；同仓，不引第三方外链） */
const RELEASES_PAGE_URL = 'https://github.com/yyygzy/PocketAI/releases'
/** 便携版安装包只允许从本仓库 Releases 的官方下载域获取 */
const PORTABLE_ASSET_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
])

/**
 * 解析并校验便携版下载 URL。digests 只校内容、不校来源；若解析时不锁 https 与域名，
 * 发布页 JSON 里塞一个 http:// 或第三方域名就能让下载链拿到任意 exe。
 */
export function parseTrustedPortableUrl(raw: string): URL | null {
  let url: URL
  try { url = new URL(raw) } catch { return null }
  if (url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  if (!PORTABLE_ASSET_HOSTS.has(url.hostname.toLowerCase())) return null
  if (url.port && url.port !== '443') return null
  return url
}

/**
 * 查 GitHub Releases 拿「最新正式版版本号 + 下载页」。
 * 便携版没有自动更新通道，这是唯一能知道「有没有新版本」的来源；只读，不下载、不替换。
 */
async function fetchLatestRelease(): Promise<{ version: string; url: string }> {
  const res = await safeFetch(RELEASE_API_URL, {
    timeoutMs: 12000,
    maxBytes: 1024 * 1024,
    headers: { Accept: 'application/vnd.github+json' },
    useProxy: true
  })
  if (res.status !== 200) throw new Error(`GitHub API HTTP ${res.status}`)
  const data = JSON.parse(res.body.toString()) as GitHubReleaseApi
  // V4-Iter-605：先 trim 再去 v，否则带空格的 tag（' v9.9.9 '）留下 v 前缀，
  // 污染 newVersion 并使便携版资产查找（Moxia-9.9.9-...）失配
  const version = String(data.tag_name ?? '').trim().replace(/^v/i, '')
  if (!version) throw new Error('GitHub API 返回格式异常')
  const url = String(data.html_url ?? '').trim() || RELEASES_PAGE_URL
  return { version, url }
}

/** 便携版安装包（来自 GitHub Release assets，带 digest 才算可信） */
export interface PortableReleaseAsset {
  name: string
  url: string
  sha256: string
  size: number | null
}

/**
 * 只认本仓库 Releases 里精确命名、且带 `sha256:` digest 的便携版资产。
 * 名字/域名/digest 任一不符就当没找到，绝不下载来路不明的 exe。
 */
export function parsePortableAsset(release: unknown, version: string): PortableReleaseAsset | null {
  const assets = (release as GitHubReleaseApi | null)?.assets
  if (!Array.isArray(assets)) return null
  const name = `Moxia-${version}-Portable-x64.exe`
  const asset = assets.find((a) => a?.name === name)
  if (!asset || typeof asset.browser_download_url !== 'string') return null
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(String(asset.digest ?? ''))
  if (!digest) return null
  const url = parseTrustedPortableUrl(asset.browser_download_url)
  if (!url) return null
  const size = Number(asset.size)
  return {
    name,
    url: url.toString(),
    sha256: digest[1]!.toLowerCase(),
    size: Number.isFinite(size) && size > 0 ? size : null
  }
}

async function fetchPortableAsset(version: string): Promise<PortableReleaseAsset> {
  const res = await safeFetch(RELEASE_API_URL, {
    timeoutMs: 15000,
    maxBytes: 4 * 1024 * 1024,
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Moxia-Updater' },
    useProxy: true
  })
  if (res.status !== 200) throw new Error(`GitHub API HTTP ${res.status}`)
  const asset = parsePortableAsset(JSON.parse(res.body.toString('utf8')), version)
  if (!asset) throw new Error(`未找到 ${version} 便携版安装包或 SHA-256 校验值`)
  return asset
}

/** 流式下载后的文件摘要，用来和 Release digest 对账 */
export function sha256File(file: string): string {
  const hash = createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    let read: number
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, read))
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

/** 独立 PowerShell 脚本：等主进程退出 → 替换原 exe → 重启；数据目录不动 */
export function portableUpdateScript(): string {
  return [
    'param([string]$Target, [string]$Staged, [int]$ParentPid)',
    "$ErrorActionPreference = 'Stop'",
    'if ($ParentPid -gt 0) { Wait-Process -Id $ParentPid -Timeout 60 -ErrorAction SilentlyContinue }',
    'try {',
    '  $done = $false',
    '  for ($i = 0; $i -lt 20; $i++) {',
    '    try { Copy-Item -LiteralPath $Staged -Destination $Target -Force; $done = $true; break }',
    '    catch { Start-Sleep -Milliseconds 500 }',
    '  }',
    '  if (-not $done) { throw "替换便携版失败: $Target" }',
    '  Start-Process -FilePath $Target',
    '} catch {',
    "  $_ | Out-File -FilePath (Join-Path (Split-Path -Parent $Staged) 'apply-error.log') -Append",
    '  exit 1',
    '}',
    ''
  ].join('\r\n')
}

function portableExePath(): string | null {
  // PORTABLE_EXECUTABLE_FILE 由 electron-builder 的 portable runner 注入，指向用户双击的那个 exe；
  // app.getPath('exe') 在 portable 运行时指向临时解压目录，不能拿来替换。
  const p = process.env.PORTABLE_EXECUTABLE_FILE
  if (!p || path.extname(p).toLowerCase() !== '.exe') return null
  return path.resolve(p)
}

/**
 * 便携版更新脚本用的 PowerShell 绝对路径。
 * 直接 spawn('powershell') 会按 PATH 查找，可能被同名伪造 exe 劫持；固定走 SystemRoot 下的系统自带副本。
 */
export function resolvePowerShellExe(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot || env.WINDIR || 'C:\\Windows'
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function launchPortableUpdate(target: string, staged: string): void {
  const dir = path.join(DATA_DIR, 'updates')
  fs.mkdirSync(dir, { recursive: true })
  const script = path.join(dir, 'apply-portable-update.ps1')
  fs.writeFileSync(script, portableUpdateScript(), 'utf8')
  const child = spawn(
    resolvePowerShellExe(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-Target', target, '-Staged', staged, '-ParentPid', String(process.pid)],
    { detached: true, stdio: 'ignore', windowsHide: true }
  )
  child.unref()
}

class UpdateManager extends EventEmitter {
  private status: UpdateStatus = 'idle'
  private newVersion?: string
  private progress = 0
  private totalBytes = 0
  private downloadedBytes = 0
  private error?: string
  /** 展示用下载页（安装版异常时兜底） */
  private downloadUrl?: string
  /** 便携版已下载并校验通过、等待重启替换的 exe */
  private pendingPortable?: { version: string; staged: string }
  /** 互斥锁：任何时刻只能一个流程在跑 */
  private busy = false
  /** 安装中互斥：防止 quitAndInstall 并发派生多份替换脚本 */
  private installing = false
  /** 自动更新开关（持久化于 app_config，默认关闭） */
  private autoUpdateEnabled = false

  /** 启动后延迟检查的计时器句柄（V4-Iter-200）：退出链与"关掉自动更新"都要能撤掉它 */
  private startupCheckTimer: NodeJS.Timeout | null = null

  // ── 初始化（主进程启动时调用一次）────────────────────────────────
  init(): void {
    // 读取开关并应用（默认关闭：不自动检查、不自动下载）
    this.autoUpdateEnabled = appConfigRepo.isAutoUpdateEnabled()
    this.applyAutoUpdateFlags()

    // 开发环境：不注册 electron-updater（会报错）
    if (!app.isPackaged) {
      // 仍然设置状态监听的 fallback，让 UI 能正常展示
      this.setStatus('unavailable', { error: '开发环境不支持自动更新' })
      return
    }

    // 更新期已结束（停更不停用）：不排自动检查，并关掉「退出时自动装」，
    // 否则上一轮遗留的暂存包会在用户退出应用时被 electron-updater 自行装上。
    if (this.updatesEnded()) {
      autoUpdater.autoDownload = false
      autoUpdater.autoInstallOnAppQuit = false
      this.setStatus('updates-ended', { error: UPDATES_ENDED_MSG })
    } else if (this.autoUpdateEnabled) {
      // 开启自动更新：启动后延迟检查一次（自动下载由 autoDownload 标志接管）
      this.startupCheckTimer = setTimeout(() => {
        this.startupCheckTimer = null
        this.check().catch((e) => log.warn('启动延迟 check 失败:', errMsg(e)))
      }, 5000)
    }

    // ── 注册事件 ──
    autoUpdater.on('checking-for-update', () => {
      this.setStatus('checking')
    })

    autoUpdater.on('update-available', (info) => {
      this.newVersion = info.version
      this.setStatus('available', { newVersion: info.version })
    })

    autoUpdater.on('update-not-available', (info) => {
      this.newVersion = info.version
      this.setStatus('unavailable', { newVersion: info.version })
    })

    autoUpdater.on('download-progress', (info) => {
      this.progress = Math.round(info.percent)
      this.totalBytes = info.total
      this.downloadedBytes = info.transferred
      this.setStatus('downloading', {
        progress: this.progress,
        totalBytes: this.totalBytes,
        downloadedBytes: this.downloadedBytes
      })
    })

    autoUpdater.on('update-downloaded', (info) => {
      this.newVersion = info.version
      this.progress = 100
      this.setStatus('downloaded', { newVersion: info.version })
    })

    autoUpdater.on('error', (err) => {
      this.error = errMsg(err)
      this.setStatus('error', { error: errMsg(err) })
    })
  }

  // ── 推送状态到所有渲染窗口 ──────────────────────────────────────
  private setStatus(status: UpdateStatus, extra: Partial<Omit<UpdateEvent, 'status'>> = {}): void {
    this.status = status
    this.emit('status', { status, ...extra })
    // 推送到所有 webContents
    try {
      for (const wc of webContents.getAllWebContents()) {
        wc.send(IPC.UPDATE_EVENT, { status, ...extra })
      }
    } catch { /* 某些时刻没有 webContents */ }
    // busy 锁：error / downloaded / unavailable / updates-ended / idle / available 释放
    if (['error', 'downloaded', 'unavailable', 'updates-ended', 'idle', 'available'].includes(status)) {
      this.busy = false
    }
  }

  /**
   * 许可证更新期是否已结束（A 口径：停更不停用）。
   * 只拦更新通道，不参与 hasFeature / 数量门控；无许可证 = 免费版，不拦。
   */
  private updatesEnded(): boolean {
    try {
      return licenseService.getStatus().updatesExpired
    } catch {
      return false
    }
  }

  /** 撤掉启动后那次延迟检查（V4-Iter-200：清理链跑到一半时不该再发出网络检查） */
  cancelStartupCheck(): void {
    if (this.startupCheckTimer) {
      clearTimeout(this.startupCheckTimer)
      this.startupCheckTimer = null
    }
  }

  // ── 查询当前状态（IPC 直接返回，不用事件）───────────────────────
  getStatusSnapshot(): Pick<UpdateEvent, 'status' | 'newVersion' | 'progress' | 'error' | 'downloadUrl'> {
    return {
      status: this.status,
      newVersion: this.newVersion,
      progress: this.progress,
      error: this.error,
      downloadUrl: this.downloadUrl
    }
  }

  // ── 应用自动更新标志 ─────────────────────────────────────────────
  private applyAutoUpdateFlags(): void {
    if (!app.isPackaged) return
    autoUpdater.autoDownload = this.autoUpdateEnabled // 开=自动下载；关=用户点了才下载
    // 更新权益结束后的 setAutoUpdate 也会走到这里：不能重新打开退出时自动安装
    autoUpdater.autoInstallOnAppQuit = !this.updatesEnded()
  }

  // ── 获取环境信息 ────────────────────────────────────────────────
  getInfo() {
    return {
      currentVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      isPortable: app.isPackaged && isPortableRuntime(),
      autoUpdateEnabled: this.autoUpdateEnabled,
      updatesExpired: this.updatesEnded()
    }
  }

  // ── 设置自动更新开关（持久化 + 立即生效）────────────────────────
  async setAutoUpdate(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    this.autoUpdateEnabled = !!enabled
    try {
      appConfigRepo.setAutoUpdateEnabled(this.autoUpdateEnabled)
    } catch (e) {
      return { ok: false, error: errMsg(e) }
    }
    this.applyAutoUpdateFlags()

    // 用户刚明确表过态 ⇒ 那发启动延迟检查作废：关＝不该再检查，开＝下面已经立即查了一次
    this.cancelStartupCheck()

    // 开启时立即检查一次（仅打包环境）；关闭时不打断进行中的流程
    // 更新期已结束时不再自动检查：开关只表达偏好，不越过许可边界
    if (this.autoUpdateEnabled && app.isPackaged && !this.busy && !this.updatesEnded()) {
      this.check().catch((e) => log.warn('toggle autoUpdate 后 check 失败:', errMsg(e)))
    }
    return { ok: true }
  }

  // ── 检查更新 ────────────────────────────────────────────────────
  async check(): Promise<{ ok: boolean; error?: string }> {
    if (this.busy) return { ok: false, error: '正在进行中的更新流程' }

    if (!app.isPackaged) {
      // dev 环境：mock 一个"不可用"，让 UI 能正常展示
      this.setStatus('unavailable', { error: '开发环境不支持自动更新（打包后可用）' })
      return { ok: true }
    }

    // 更新期已结束：应用内不再提供新版本（便携版同样按此提示，手动下载无法拦截）
    if (this.updatesEnded()) {
      autoUpdater.autoInstallOnAppQuit = false
      this.setStatus('updates-ended', { error: UPDATES_ENDED_MSG })
      return { ok: false, error: UPDATES_ENDED_MSG }
    }

    // Linux：仅 AppImage 形态支持自动更新（electron-updater 的 AppImageUpdater 依赖 APPIMAGE env）
    if (process.platform === 'linux' && !process.env.APPIMAGE) {
      this.setStatus('unavailable', { error: '当前 Linux 运行形态不支持自动更新，请手动下载最新 AppImage' })
      return { ok: true }
    }

    // Windows Portable：electron-builder 不生成 app-update.yml，走不了 electron-updater。
    // 这里只查 GitHub Releases 拿版本号与下载页；真正的下载/替换在 download()/quitAndInstall() 里走专用链路。
    if (process.platform === 'win32' && isPortableRuntime()) {
      this.busy = true
      this.error = undefined
      this.setStatus('checking')
      try {
        const rel = await fetchLatestRelease()
        this.newVersion = rel.version
        this.downloadUrl = rel.url
        if (compareVersionStrings(rel.version, app.getVersion()) > 0) {
          this.setStatus('available', { newVersion: rel.version, downloadUrl: rel.url })
        } else {
          this.setStatus('unavailable', { newVersion: rel.version })
        }
        return { ok: true }
      } catch (e) {
        this.error = errMsg(e)
        this.setStatus('error', { error: this.error })
        return { ok: false, error: this.error }
      }
    }

    this.busy = true
    this.error = undefined
    try {
      await autoUpdater.checkForUpdates()
      return { ok: true }
    } catch (e) {
      this.error = errMsg(e)
      this.setStatus('error', { error: this.error })
      return { ok: false, error: this.error }
    }
  }

  // ── 下载更新 ────────────────────────────────────────────────────
  async download(): Promise<{ ok: boolean; error?: string }> {
    if (this.busy) return { ok: false, error: '正在进行中的更新流程' }
    // 更新期已结束：即便状态还停在 available（例如续费前就查到了新版本）也不许下载
    if (this.updatesEnded()) {
      autoUpdater.autoInstallOnAppQuit = false
      this.setStatus('updates-ended', { error: UPDATES_ENDED_MSG })
      return { ok: false, error: UPDATES_ENDED_MSG }
    }
    if (this.status !== 'available') {
      return { ok: false, error: `当前状态 ${this.status}，需要先检查更新` }
    }

    // 便携版：不走 electron-updater，下载 Release 里的 Portable exe + SHA-256 校验后暂存，
    // 重启时由独立脚本替换原 exe（原文件所在目录不变 ⇒ data/ 数据目录原样保留）。
    if (process.platform === 'win32' && isPortableRuntime()) {
      if (!this.newVersion) return { ok: false, error: '请先检查更新' }
      this.busy = true
      this.error = undefined
      acquireKeepAwake()
      let staged: string | undefined
      try {
        const asset = await fetchPortableAsset(this.newVersion)
        // 双重保险：即使 asset 对象被别处改写/反序列化污染，也必须过同一套来源校验
        const assetUrl = parseTrustedPortableUrl(asset.url)
        if (!assetUrl) throw new Error('安装包下载地址不是受信任的 GitHub HTTPS 地址')
        const dir = path.join(DATA_DIR, 'updates')
        fs.mkdirSync(dir, { recursive: true })
        staged = path.join(dir, `${asset.name}.${Date.now()}`)
        const version = this.newVersion
        const res = await safeFetch(assetUrl.toString(), {
          timeoutMs: 10 * 60 * 1000,
          maxBytes: 500 * 1024 * 1024,
          useProxy: true,
          sinkFile: staged,
          onProgress: (received, total) => {
            const pct = total && total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0
            if (pct !== this.progress) {
              this.progress = pct
              this.setStatus('downloading', { progress: pct, newVersion: version })
            }
          }
        })
        if (res.status !== 200) throw new Error(`下载 HTTP ${res.status}`)
        if (asset.size !== null && fs.statSync(staged).size !== asset.size) throw new Error('下载包大小与发布页不一致')
        if (sha256File(staged) !== asset.sha256) throw new Error('下载包 SHA-256 校验失败，已丢弃')
        this.pendingPortable = { version, staged }
        this.progress = 100
        this.setStatus('downloaded', { newVersion: version })
        return { ok: true }
      } catch (e) {
        // HTTP 非 200 / 大小或 SHA-256 不符时删掉未验暂存包，避免半包与未验 exe 累积
        if (staged) fs.rmSync(staged, { force: true })
        this.pendingPortable = undefined
        this.error = errMsg(e)
        this.setStatus('error', { error: this.error })
        return { ok: false, error: this.error }
      } finally {
        releaseKeepAwake()
      }
    }

    if (!app.isPackaged) {
      return { ok: false, error: '开发环境不支持下载' }
    }

    this.busy = true
    this.error = undefined
    acquireKeepAwake() // 下载期间阻止系统睡眠（后台保活）
    try {
      // ── 增量优先（仅 Windows 安装版；便携版/AppImage 跳过）──
      // 任何一步失败（补丁不存在/校验失败/网络错误）静默回退全量更新
      if (!isPortableRuntime()) {
        try {
          // §312：先把上一轮留下的暂存清掉再打这一轮的补丁——这一发若 404／校验失败，
          // 残料不能留着被后面的 quitAndInstall 当成"补丁就绪"（那会让延迟脚本与 NSIS 抢写同一份 app.asar）
          clearPendingPatch()
          const patch = await downloadAsarPatch(this.newVersion ?? '')
          if (patch.ok) {
            this.progress = 100
            this.downloadedBytes = patch.patchBytes
            this.totalBytes = patch.newSize
            this.setStatus('downloaded', { newVersion: this.newVersion })
            return { ok: true }
          }
        } catch {
          // 回退全量（electron-updater）
        }
      }

      await autoUpdater.downloadUpdate()
      return { ok: true }
    } catch (e) {
      this.error = errMsg(e)
      this.setStatus('error', { error: this.error })
      return { ok: false, error: this.error }
    } finally {
      releaseKeepAwake()
    }
  }

  // ── 退出并安装 ──────────────────────────────────────────────────
  async quitAndInstall(): Promise<{ ok: boolean; error?: string }> {
    // 重复点击/重复 IPC 会派生两份替换脚本并竞争 move /y 同一个 app.asar
    if (this.installing) return { ok: false, error: '安装已在进行中' }
    this.installing = true
    try {
      return await this.doQuitAndInstall()
    } finally {
      this.installing = false
    }
  }

  private async doQuitAndInstall(): Promise<{ ok: boolean; error?: string }> {
    // 安装前最后一刻再判一次：达标前下载的暂存包不能越过更新截止
    if (this.updatesEnded()) {
      autoUpdater.autoInstallOnAppQuit = false
      this.setStatus('updates-ended', { error: UPDATES_ENDED_MSG })
      return { ok: false, error: UPDATES_ENDED_MSG }
    }
    if (this.status !== 'downloaded') {
      return { ok: false, error: `当前状态 ${this.status}，需要先下载完成` }
    }
    if (!app.isPackaged) {
      return { ok: false, error: '开发环境不支持安装' }
    }

    // 便携版：退出后由独立脚本替换用户双击的那个 exe，再重启；不碰 app.asar 补丁与 NSIS
    if (process.platform === 'win32' && isPortableRuntime()) {
      const pending = this.pendingPortable
      if (!pending || pending.version !== this.newVersion || !fs.existsSync(pending.staged)) {
        return { ok: false, error: '更新包尚未下载完成，请重新下载' }
      }
      const target = portableExePath()
      if (!target || !fs.existsSync(target)) {
        return { ok: false, error: '无法定位便携版主程序，请关闭后手动替换' }
      }
      try {
        launchPortableUpdate(target, pending.staged)
        app.quit()
        return { ok: true }
      } catch (e) {
        this.error = errMsg(e)
        this.setStatus('error', { error: this.error })
        return { ok: false, error: this.error }
      }
    }

    // 增量补丁就绪**且对得上这次要装的版本**（§312）→ 延迟替换脚本 + 重启（不走 NSIS 安装器）
    if (isPatchPending(this.newVersion ?? '')) {
      try {
        // §313：这一轮**可能已经下载过全量**（electron-updater 那条「退出时自动装」的 handler 是在全量下载
        // 完成时挂上的，BaseUpdater.js:33），而它在 app.quit() 时只重查这个标志（:79-81）。补丁支的意思是
        // 「这一版只由那份延迟脚本装」——不关掉它，app.quit() 会同时把 NSIS 起来，两条安装链一起写
        // resources/，脚本还在第 2 秒就把应用重新拉起（可能撞上写到一半的目录）。
        autoUpdater.autoInstallOnAppQuit = false
        restartToApplyPatch(this.newVersion ?? '') // 内部 app.quit()
        return { ok: true }
      } catch (e) {
        this.error = errMsg(e)
        this.setStatus('error', { error: this.error })
        return { ok: false, error: this.error }
      }
    }

    try {
      // silent: true = 静默安装（不用 NSIS 界面）
      autoUpdater.quitAndInstall(true, true)
      return { ok: true }
    } catch (e) {
      this.error = errMsg(e)
      this.setStatus('error', { error: this.error })
      return { ok: false, error: this.error }
    }
  }
}

export const updateManager = new UpdateManager()

// ── 初始化入口（在 boot 中调用）──────────────────────────────────
export function initUpdateManager(): void {
  updateManager.init()

  // 注册 IPC handlers
  safeHandle(IPC.UPDATE_GET_INFO, () => updateManager.getInfo())
  safeHandle(IPC.UPDATE_CHECK, () => updateManager.check())
  safeHandle(IPC.UPDATE_DOWNLOAD, () => updateManager.download())
  safeHandle(IPC.UPDATE_QUIT_INSTALL, () => updateManager.quitAndInstall())
  safeHandle(IPC.UPDATE_SET_SETTINGS, (_e, enabled: boolean) =>
    updateManager.setAutoUpdate(!!enabled),
  argsSchema(z.boolean()))

  // 状态快照（渲染首次连接时调一下）
  safeHandle('update:get-status', () => updateManager.getStatusSnapshot())

  // 更新日志：从 GitHub Releases API 拉取
  safeHandle(IPC.CHANGELOG_FETCH, async () => {
    try {
      const url = 'https://api.github.com/repos/yyygzy/PocketAI/releases?per_page=10'
      const res = await safeFetch(url, {
        timeoutMs: 12000,
        maxBytes: 2 * 1024 * 1024,
        headers: { Accept: 'application/vnd.github+json' },
        useProxy: true
      })
      if (res.status !== 200) {
        return { ok: false, error: `GitHub API HTTP ${res.status}` }
      }
      const data: unknown = JSON.parse(res.body.toString())
      if (!Array.isArray(data)) {
        return { ok: false, error: 'GitHub API 返回格式异常' }
      }
      const releases = (data as GitHubReleaseApi[])
        .filter((r) => !r.draft)
        .map((r) => ({
          tag: String(r.tag_name ?? ''),
          name: String(r.name ?? ''),
          date: String(r.published_at ?? ''),
          body: String(r.body ?? ''),
          url: String(r.html_url ?? ''),
          prerelease: !!r.prerelease,
        }))
      return { ok: true, releases }
    } catch (e) {
      return { ok: false, error: errMsg(e) || '拉取更新日志失败' }
    }
  })
}

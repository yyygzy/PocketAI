// 快捷浮窗（v1 尾巴）：快捷问答 + 选区助手
//
// 设计要点（参考多窗口踩坑经验）：
// 1. 全应用唯一浮窗实例，所有入口（快捷键/选区）收敛到 openPopup() 幂等函数：
//    已存在 → show+focus+换 payload；不存在 → new。杜绝"按一次弹三个"。
// 2. 无边框透明置顶窗口，skipTaskbar；失焦/Esc 隐藏（Spotlight 式），hide 而非 close。
// 3. 选区取词零原生依赖：Windows 用 PowerShell SendKeys 模拟 Ctrl+C，
//    macOS 用 osascript 模拟 Cmd+C，前后做剪贴板备份/还原；Linux 暂不支持。
// 4. 快捷键开关持久化在 app_config，设置页切换后立即重新注册。
import { app, BrowserWindow, clipboard, ClipboardItem, globalShortcut, screen } from 'electron'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { appConfigRepo } from './db/repositories/app-config.repo'
import { IPC } from '../shared/types'
import type {
  BeginRegionSelectResult,
  ChatAttachment,
  PopupConfig,
  PopupPayload,
  PopupSetConfigResult,
  ScreenshotCaptureResult,
  ScreenshotFailCode,
  ScreenshotRect,
  ScreenshotTarget,
  SelectionAction
} from '../shared/types'
import { isScreenshotPlatformSupported } from '../shared/screenshot'
import { popupAccelConflict } from '../shared/popup-config'
import { lockService } from './lock/lock'
import { denyNewWindows } from './net/external-links'
import { errMsg } from './error'
import { createLogger } from './logger'
import { safeHandle, argsSchema, z } from './ipc/safe-handle'
import { captureScreenshot, popupHwndString, queryForegroundHwnd } from './screenshot'

const log = createLogger('popup')

const WIN_W = 440
const WIN_H = 600

const DEFAULT_QUICK_ACCEL = 'CommandOrControl+Shift+Space'
const DEFAULT_SELECT_ACCEL = 'CommandOrControl+Shift+U'
// P1-4 截图进对话：避开 Ctrl+Shift+S（其它程序常作"另存为"）与仓库内另两个默认键
const DEFAULT_SHOT_ACCEL = 'CommandOrControl+Alt+S'
// Wayland 会话下 Electron 的 globalShortcut 依赖 X11 抓键，注册必然失败；
// 失败日志里带上换 XWayland 启动的提示，避免被误判成"被其他程序占用"
const WAYLAND_ACCEL_HINT = process.env.WAYLAND_DISPLAY
  ? '（Wayland 会话不支持全局快捷键，可用 --ozone-platform=x11 启动）'
  : ''
const CFG_QUICK = 'popup.quick_enabled'
const CFG_SELECTION = 'popup.selection_enabled'
const CFG_SHOT = 'popup.screenshot_enabled'
const CFG_QUICK_ACCEL = 'popup.quick_accel'
const CFG_SELECT_ACCEL = 'popup.selection_accel'
const CFG_SHOT_ACCEL = 'popup.screenshot_accel'

let popupWin: BrowserWindow | null = null
let lastPayload: PopupPayload | null = null
let grabbing: Promise<unknown> | null = null // 取词串行锁，防连按
let regionSelecting = false // 区域框选中：抑制 blur 自动隐藏，捕获/取消后才恢复
let restoreClipSeq = 0 // 体检第四批 G4：选区剪贴板还原代次，防 250ms 覆盖新剪贴板
// 当前已注册的快捷键（更换/退出时按此清单反注册）
let registeredAccels: string[] = []

// ─── 配置 ─────────────────────────────────────────────────────────

function readEnabled(key: string): boolean {
  return appConfigRepo.get(key) !== '0' // 默认开启
}

function readAccelerator(key: string, fallback: string): string {
  const v = appConfigRepo.get(key)
  // 只做粗校验（含 + 且非空），占用冲突在注册阶段发现
  return v && v.length <= 100 && v.includes('+') ? v : fallback
}

export function getPopupConfig(): PopupConfig {
  const screenshotSupported = isScreenshotPlatformSupported(process.platform)
  return {
    quickEnabled: readEnabled(CFG_QUICK),
    selectionEnabled: readEnabled(CFG_SELECTION),
    // 非 Windows 上不假装支持：开关保持关闭，避免占着全局键却截不了图
    screenshotEnabled: screenshotSupported && readEnabled(CFG_SHOT),
    quickAccelerator: readAccelerator(CFG_QUICK_ACCEL, DEFAULT_QUICK_ACCEL),
    selectionAccelerator: readAccelerator(CFG_SELECT_ACCEL, DEFAULT_SELECT_ACCEL),
    screenshotAccelerator: readAccelerator(CFG_SHOT_ACCEL, DEFAULT_SHOT_ACCEL),
    screenshotSupported
  }
}

/** 按给定配置注册快捷键（内部会先反注册旧的）；返回失败的 accel，全部成功返回 null */
function registerWith(cfg: PopupConfig): string | null {
  for (const a of registeredAccels) globalShortcut.unregister(a)
  registeredAccels = []

  if (cfg.quickEnabled) {
    const ok = globalShortcut.register(cfg.quickAccelerator, () => openPopup('quick'))
    if (!ok) {
      log.warn(`快捷问答快捷键注册失败（可能被其他程序占用）${WAYLAND_ACCEL_HINT}:`, cfg.quickAccelerator)
      return cfg.quickAccelerator
    }
    registeredAccels.push(cfg.quickAccelerator)
  }
  if (cfg.selectionEnabled) {
    const ok = globalShortcut.register(cfg.selectionAccelerator, () => {
      // 取词是异步的，串行化避免连按导致剪贴板错乱
      if (grabbing) return
      grabbing = grabSelectedText()
        .then((text) => openPopup(text ? 'selection' : 'quick', text || undefined))
        .catch(() => openPopup('quick'))
        .finally(() => {
          grabbing = null
        })
    })
    if (!ok) {
      log.warn(`选区助手快捷键注册失败（可能被其他程序占用）${WAYLAND_ACCEL_HINT}:`, cfg.selectionAccelerator)
      // 失败时保留已成功注册的另一个
      return cfg.selectionAccelerator
    }
    registeredAccels.push(cfg.selectionAccelerator)
  }
  if (cfg.screenshotEnabled && cfg.screenshotSupported) {
    const hotkeyTarget: ScreenshotTarget = process.platform === 'darwin' ? 'screen' : 'window'
    const ok = globalShortcut.register(cfg.screenshotAccelerator, () => triggerScreenshot(hotkeyTarget))
    if (!ok) {
      log.warn(`截图快捷键注册失败（可能被其他程序占用）${WAYLAND_ACCEL_HINT}:`, cfg.screenshotAccelerator)
      return cfg.screenshotAccelerator
    }
    registeredAccels.push(cfg.screenshotAccelerator)
  }
  return null
}

function registerShortcuts(): void {
  registerWith(getPopupConfig())
}

// ─── 选区取词（模拟复制 → 读剪贴板 → 还原） ─────────────────────────

function runCmd(file: string, args: string[], timeout = 2500): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      const p = execFile(file, args, { timeout, windowsHide: true }, (err) => {
        if (err) reject(err)
        else resolve()
      })
      p.on('error', reject)
    } catch (e) {
      // 统一拒绝值为 Error 实例（同步抛出理论上只有 Error，兜底包一层）
      reject(e instanceof Error ? e : new Error(errMsg(e)))
    }
  })
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function sendCopyHotkey(): Promise<void> {
  if (process.platform === 'win32') {
    // powershell.exe 默认 STA，SendKeys 可用；启动+执行约 200~400ms
    await runCmd(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
        "Add-Type -AssemblyName System.Windows.Forms; Start-Sleep -Milliseconds 60; [System.Windows.Forms.SendKeys]::SendWait('^c'); Start-Sleep -Milliseconds 120"
      ],
      3000
    )
  } else if (process.platform === 'darwin') {
    // 需要"辅助功能"权限；无权限时静默失败
    await runCmd('/usr/bin/osascript', [
      '-e', 'tell application "System Events" to keystroke "c" using command down'
    ])
    await sleep(150)
  }
  // Linux：无零依赖的统一取词方案（xdotool/xclip 不一定存在），v1 不支持
}

async function grabSelectedText(): Promise<string> {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return ''

  // 1) 备份当前剪贴板（文本或图片）—— E44 起 clipboard 重构为异步 W3C 风格 API
  const hadText = await clipboard.has('text/plain')
  const backupText = hadText ? await clipboard.readText() : ''
  let backupImage: Blob | null = null
  if (!hadText && (await clipboard.has('image/png'))) {
    try {
      for (const item of await clipboard.read()) {
        if (item.types.includes('image/png')) {
          backupImage = (await item.getType('image/png')) as Blob
          break
        }
      }
    } catch {
      backupImage = null
    }
  }

  // 2) 向当前前台窗口发送复制快捷键，再读剪贴板
  try {
    await sendCopyHotkey()
  } catch (e) {
    log.warn('模拟复制失败:', errMsg(e))
    return ''
  }
  const text = (await clipboard.readText()).trim()

  // 3) 剪贴板确实被选区内容替换 → 稍后还原用户原剪贴板
  if (text && text !== backupText.trim()) {
    const mySeq = ++restoreClipSeq // 体检第四批 G4：代次 token
    setTimeout(() => {
      void (async () => {
        // 代次已过期（250ms 内又发生了新取词）→ 放弃这次还原
        if (restoreClipSeq !== mySeq) return
        try {
          // 还原前二次检查：如果用户在这 250ms 内复制了别的内容，就别覆盖
          const currentText = await clipboard.readText()
          if (currentText !== text) return
          if (hadText) await clipboard.writeText(backupText)
          else if (backupImage) {
            await clipboard.write([new ClipboardItem({ 'image/png': backupImage })])
          }
        } catch {
          // 还原失败不影响主流程
        }
      })()
    }, 250)
  }
  // 选区文本长度保护（防止误抓到整页文本灌爆浮窗）
  return text.slice(0, 8000)
}

// ─── 浮窗窗口（单例幂等） ───────────────────────────────────────────

function positionFor(mode: 'quick' | 'selection') {
  const cursor = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(cursor)
  const wa = display.workArea
  const w = Math.min(WIN_W, wa.width - 16)
  const h = Math.min(WIN_H, wa.height - 16)
  let x: number
  let y: number
  if (mode === 'selection') {
    // 贴近鼠标右下方
    x = cursor.x + 12
    y = cursor.y + 24
  } else {
    // 所在屏幕居中
    x = wa.x + Math.round((wa.width - w) / 2)
    y = wa.y + Math.round((wa.height - h) * 0.38)
  }
  // 夹取到工作区内
  x = Math.max(wa.x + 8, Math.min(x, wa.x + wa.width - w - 8))
  y = Math.max(wa.y + 8, Math.min(y, wa.y + wa.height - h - 8))
  return { x, y, width: w, height: h }
}

function createPopupWindow(payload: PopupPayload): BrowserWindow {
  const win = new BrowserWindow({
    ...positionFor(payload.mode as PopupPayload['mode']),
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#00000000',
    title: '墨匣 Moxia - PocketAI',
    icon: process.platform === 'win32'
      ? path.join(app.getAppPath(), 'build/icon/icon.ico')
      : path.join(app.getAppPath(), 'build/icon/icon-256.png'),
    webPreferences: {
      preload: path.join(__dirname, '../preload/popup.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  })
  win.setAlwaysOnTop(true, 'screen-saver')

  // 浮窗渲染助手回复（含 markdown 链接），外链必须收口：拒开应用内新窗
  denyNewWindows(win.webContents)

  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'] + '#/popup')
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'), { hash: '/popup' })
  }

  win.webContents.once('did-finish-load', () => {
    win.webContents.send(IPC.POPUP_PAYLOAD_EVENT, lastPayload)
  })

  win.on('ready-to-show', () => {
    win.show()
    win.focus()
  })

  // 失焦自动隐藏（Spotlight 式）；流式回复在主进程继续，隐藏不中断
  win.on('blur', () => {
    if (!regionSelecting && !win.webContents.isDevToolsOpened()) win.hide()
  })
  win.on('closed', () => {
    if (popupWin === win) {
      popupWin = null
      // 体检第三批 E8：窗口都没了还留着框选态，会让后续浮窗 blur 永远不隐藏。
      regionSelecting = false
    }
  })
  return win
}

/** 选区文本上限（应用内划词与模拟复制取词同一口径，防灌爆浮窗） */
const MAX_SELECTION_TEXT = 8000

/** 截图入口附加在 payload 上的内容（图片先上屏、可删，或失败原因） */
interface PopupPayloadExtra {
  screenshot?: ChatAttachment
  screenshotError?: ScreenshotFailCode
  /** 热键已按下、捕获还在路上：浮窗先出并显示"正在捕获" */
  capturing?: boolean
}

/** 唯一入口：幂等打开/聚焦浮窗；锁屏状态下拒绝唤起，返回 null */
export function openPopup(
  mode: 'quick' | 'selection',
  text?: string,
  action?: SelectionAction,
  extra?: PopupPayloadExtra
): BrowserWindow | null {
  // 浮窗会展示会话/选区文本，锁屏时唤起会绕过主窗口锁屏遮罩
  if (lockService.getStatus().state === 'locked') {
    regionSelecting = false
    return null
  }
  lastPayload = {
    mode,
    text,
    action: mode === 'selection' ? action : undefined,
    screenshot: extra?.screenshot,
    screenshotError: extra?.screenshotError,
    capturing: extra?.capturing,
    ts: Date.now()
  }
  if (popupWin && !popupWin.isDestroyed()) {
    popupWin.setBounds(positionFor(mode))
    if (!popupWin.isVisible()) popupWin.show()
    popupWin.focus()
    // 已加载完成则立即推送；未完成时 did-finish-load 会推 lastPayload
    if (popupWin.webContents.isLoadingMainFrame() === false) {
      popupWin.webContents.send(IPC.POPUP_PAYLOAD_EVENT, lastPayload)
    }
    return popupWin
  }
  popupWin = createPopupWindow(lastPayload)
  return popupWin
}

function hidePopup(): void {
  // 任何显式隐藏都是一次框选流程的终止；否则"框选态不响应 blur"会残留到下一次打开。
  regionSelecting = false
  if (popupWin && !popupWin.isDestroyed()) popupWin.hide()
}

/** 区域框选：把同一个浮窗临时铺满当前 display，不新建第二个窗口 */
function beginRegionSelect(): BeginRegionSelectResult {
  if (lockService.getStatus().state === 'locked') return { ok: false, error: 'locked' }
  const cursor = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(cursor)
  const win = popupWin && !popupWin.isDestroyed()
    ? popupWin
    : createPopupWindow(lastPayload ?? { mode: 'quick', ts: Date.now() })
  regionSelecting = true
  popupWin = win
  win.setBounds(display.bounds)
  win.setAlwaysOnTop(true, 'screen-saver')
  win.show()
  win.focus()
  return {
    ok: true,
    display: {
      ...display.bounds,
      scaleFactor: Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1
    }
  }
}

/** 取消或捕获完成后恢复浮窗常规位置；不主动 show，交给截图结果流程 */
function endRegionSelect(): void {
  regionSelecting = false
  if (popupWin && !popupWin.isDestroyed()) popupWin.setBounds(positionFor('quick'))
}

// ─── 截图进对话（P1-4：Windows 窗口/整屏；macOS 整屏；双平台区域） ──
// 捕获总是先隐藏浮窗，避免把浮窗自己截进去；真机实测隐藏后 Windows 不会改派前台，
// 所以目标窗口由捕获脚本按浮窗句柄做命中测试确定（见 screenshot.ts popupHwndString）。
// 失败不吞：带失败原因码重新打开浮窗，由渲染层显示可读文案。

let screenshotBusy = false

function reopenWithCapture(result: ScreenshotCaptureResult): void {
  if (result.ok) openPopup('quick', undefined, undefined, { screenshot: result.attachment })
  else openPopup('quick', undefined, undefined, { screenshotError: result.code })
}

/** 全局快捷键入口：截当前活动窗口 */
export function triggerScreenshot(target: ScreenshotTarget): void {
  if (screenshotBusy) return
  if (lockService.getStatus().state === 'locked') return
  screenshotBusy = true
  void (async () => {
    try {
      // 1) Windows 在热键瞬间记下前台窗口；macOS 走 desktopCapturer，不碰 PowerShell 宿主
      let foreground: string | undefined
      if (process.platform === 'win32') {
        try {
          foreground = await queryForegroundHwnd()
        } catch (e) {
          log.warn('读取前台窗口失败，退回隐藏浮窗后按命中测试抓:', errMsg(e))
        }
      }
      if (!foreground) {
        // 宿主还没就绪/已崩溃：保持旧流程，至少不会截错目标
        const popupHwnd = popupHwndString(popupWin)
        hidePopup()
        reopenWithCapture(await captureScreenshot(target, { popupHwnd }))
        return
      }
      const popupHwnd = popupHwndString(popupWin)
      if (popupHwnd && foreground === popupHwnd) {
        // 浮窗自己在前台（用户正开着浮窗按热键）：必须先把浮窗藏掉，
        // 否则命中测试会打回浮窗自身；抓完再按结果重新上屏
        hidePopup()
        reopenWithCapture(await captureScreenshot(target, { popupHwnd }))
        return
      }
      // 2) 浮窗先出：用户立刻看到"正在捕获"，窗口创建与捕获并行
      openPopup('quick', undefined, undefined, { capturing: true })
      // 3) 目标按热键瞬间的 HWND 取源，浮窗保持可见也不影响 PrintWindow；
      //    只有兜底 CopyFromScreen 时主进程才临时藏浮窗，避免把它自己截进去
      const result = await captureScreenshot(target, { targetHwnd: foreground, onFallback: hidePopup })
      reopenWithCapture(result)
    } catch (e) {
      log.error('截图入口失败:', errMsg(e))
      reopenWithCapture({ ok: false, code: 'failed' })
    } finally {
      screenshotBusy = false
    }
  })()
}

// ─── 初始化（boot 阶段 DB/IPC 就绪后调用一次） ──────────────────────

export function initPopup(): void {
  // 体检第三批 E8：模块级框选态不允许跨初始化残留（测试/热重载/重复 boot 都会踩到）。
  regionSelecting = false
  // 截图宿主不再在启动时预热：PowerShell 拉起 + Add-Type 编译在真机上实测 8–31s，
  // 与渲染进程抢 CPU 正是冷启动白屏的帮凶之一。改为首次截图/问答时按需启动
  // （queryForegroundHwnd → ensureReady，宿主带 60s 启动上限），功能不受影响。
  // 锁屏时自动隐藏已打开的浮窗（浮窗内容属于敏感上下文）；框选态一并清掉，
  // 否则锁屏期间残留的 regionSelecting 会让解锁后的浮窗失焦不隐藏。
  lockService.onStateChange((evt) => {
    if (evt.state === 'locked') {
      endRegionSelect()
      // 体检第四批 G1：锁屏 hide 必须连带清内存里的 payload / screenshot。
      // 只 hide 不清的话，渲染端通过 POPUP_GET_PAYLOAD 仍能读到旧截图/回答。
      lastPayload = null
      hidePopup()
    }
  })

  safeHandle(IPC.POPUP_HIDE, () => {
    hidePopup()
    return { ok: true }
  })
  // 应用内划词浮条入口：带文本与动作唤起浮窗单例（锁屏拒绝→ ok:false）
  safeHandle(
    IPC.POPUP_OPEN_SELECTION,
    (_e, args: { text: string; action: SelectionAction }) => {
      const text = args.text.trim().slice(0, MAX_SELECTION_TEXT)
      if (!text) return { ok: false }
      const win = openPopup('selection', text, args.action)
      return { ok: win !== null }
    },
    argsSchema(z.object({
      text: z.string().min(1).max(MAX_SELECTION_TEXT),
      action: z.enum(['translate', 'summary', 'polish', 'ask'])
    }))
  )
  safeHandle(IPC.POPUP_GET_PAYLOAD, () => lastPayload)
  safeHandle(IPC.POPUP_GET_CONFIG, () => getPopupConfig())

  // 截图入口：先藏浮窗（避免把自己截进去），抓完只恢复原本就可见的浮窗。
  // 浮窗内 📷 会看到它回来；主窗 Composer 调用时浮窗本来是隐藏的，抓完不该把焦点抢走。
  // 附件由渲染层加进各自附件栏；失败原因码同样原样回传，由上屏方解释。
  safeHandle(
    IPC.SCREENSHOT_CAPTURE,
    async (_e, target: ScreenshotTarget, rect?: ScreenshotRect): Promise<ScreenshotCaptureResult> => {
      if (lockService.getStatus().state === 'locked') return { ok: false, code: 'locked' }
      if (screenshotBusy) return { ok: false, code: 'failed', detail: 'capture busy' }
      screenshotBusy = true
      const popupHwnd = popupHwndString(popupWin)
      const popupWasVisible = !!popupWin && !popupWin.isDestroyed() && popupWin.isVisible()
      try {
        endRegionSelect()
        hidePopup()
        const result = await captureScreenshot(target, { popupHwnd, rect })
        if (popupWasVisible && popupWin && !popupWin.isDestroyed()) {
          popupWin.show()
          popupWin.focus()
        }
        return result
      } finally {
        screenshotBusy = false
      }
    },
    argsSchema(
      z.enum(['window', 'screen', 'region']),
      z.object({
        x: z.number().min(0).max(100000),
        y: z.number().min(0).max(100000),
        width: z.number().min(1).max(100000),
        height: z.number().min(1).max(100000)
      }).optional()
    )
  )

  safeHandle(IPC.POPUP_BEGIN_REGION_SELECT, () => beginRegionSelect())
  safeHandle(IPC.POPUP_END_REGION_SELECT, () => {
    endRegionSelect()
    return { ok: true }
  })

  safeHandle(
    IPC.POPUP_SET_CONFIG,
    (_e, patch: Partial<PopupConfig>): PopupSetConfigResult => {
      const current = getPopupConfig()
      const screenshotSupported = isScreenshotPlatformSupported(process.platform)
      const nextQuick =
        typeof patch.quickAccelerator === 'string'
          ? patch.quickAccelerator.trim()
          : current.quickAccelerator
      const nextSelect =
        typeof patch.selectionAccelerator === 'string'
          ? patch.selectionAccelerator.trim()
          : current.selectionAccelerator
      const nextShot =
        typeof patch.screenshotAccelerator === 'string'
          ? patch.screenshotAccelerator.trim()
          : current.screenshotAccelerator
      const next: PopupConfig = {
        quickEnabled:
          typeof patch.quickEnabled === 'boolean' ? patch.quickEnabled : current.quickEnabled,
        selectionEnabled:
          typeof patch.selectionEnabled === 'boolean'
            ? patch.selectionEnabled
            : current.selectionEnabled,
        // 非 Windows 上即使旧配置写着开启，也不注册、不参与冲突判定
        screenshotEnabled:
          screenshotSupported &&
          (typeof patch.screenshotEnabled === 'boolean'
            ? patch.screenshotEnabled
            : current.screenshotEnabled),
        quickAccelerator: nextQuick,
        selectionAccelerator: nextSelect,
        screenshotAccelerator: nextShot,
        screenshotSupported
      }

      // 已启用的入口之间不能共用快捷键（否则后注册的会顶掉前一个）
      if (popupAccelConflict(next)) {
        return { ok: false, error: 'same', config: current }
      }

      // 先按新配置试注册：成功才落库；失败则用旧配置恢复，原快捷键不受影响
      const failedAccel = registerWith(next)
      if (failedAccel) {
        registerShortcuts() // 恢复旧注册
        return { ok: false, error: 'occupied', accel: failedAccel, config: current }
      }

      // 试注册通过 → 持久化（已注册的快捷键继续保留，无需再注册一次）
      appConfigRepo.set(CFG_QUICK, next.quickEnabled ? '1' : '0')
      appConfigRepo.set(CFG_SELECTION, next.selectionEnabled ? '1' : '0')
      appConfigRepo.set(CFG_QUICK_ACCEL, nextQuick)
      appConfigRepo.set(CFG_SELECT_ACCEL, nextSelect)
      appConfigRepo.set(CFG_SHOT, next.screenshotEnabled ? '1' : '0')
      appConfigRepo.set(CFG_SHOT_ACCEL, nextShot)
      return { ok: true, config: getPopupConfig() }
    },
    argsSchema(z.object({
      quickEnabled: z.boolean().optional(),
      selectionEnabled: z.boolean().optional(),
      screenshotEnabled: z.boolean().optional(),
      quickAccelerator: z.string().optional(),
      selectionAccelerator: z.string().optional(),
      screenshotAccelerator: z.string().optional()
    }))
  )

  // app ready 后才能注册全局快捷键
  if (app.isReady()) registerShortcuts()
  else app.whenReady().then(registerShortcuts).catch((e) => log.error('registerShortcuts 失败:', errMsg(e)))
  app.on('will-quit', () => {
    for (const a of registeredAccels) globalShortcut.unregister(a)
    registeredAccels = []
  })
}

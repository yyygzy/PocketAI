// 墨匣主进程入口
//
// 启动流程（Phase 4 加密版）：
// ┌─────────────────────────────────────────────────────────┐
// │  1. 确保数据目录 + 重定向 Electron userData → data/     │
// │  2. 打开数据库（先无密码打开以读取 app_config）          │
// │  3. runMigrations() 确保 schema 完整                     │
// │  4. 读 app_config.encryption_mode + has_master_password │
// │     ├─ 'none'  → 主密钥管理器初始化无密码模式           │
// │     └─ 'db'    → 关闭 DB → 显示解锁窗口 → 输入密码     │
// │                    → setKey(password, salt)             │
// │                    → dbService.open(masterKey)          │
// │  5. 同步内置助手                                        │
// │  6. 注册 IPC handlers                                   │
// │  7. 验证 License（如果存在 license.lic）                 │
// │  8. 创建主窗口                                          │
// └─────────────────────────────────────────────────────────┘
//
// 为什么"先无密码打开 DB 读配置"？
// - 首次启动：明文库，app_config 表刚被 migration 创建，读 encryption_mode='none'
// - 加密模式：如果 DB 是加密的，无密码 open() 会立即抛 SQLITE_NOTADB，catch 后
//             直接显示解锁窗口（不需要先无密码打开）

import { app, BrowserWindow, dialog, Menu, powerMonitor } from 'electron'
import { clipboardGuard } from './crypto/clipboard-guard'
import path from 'node:path'
import fs from 'node:fs'
import { SESSION_DATA_DIR_NAME, USER_DATA_DIR_NAME } from '../shared/data-dirs'
import { IS_DEV_MODE, appIconPath, installLoadRetry, installShowFallback } from './windows/boot-guards'
import { closeUnlockWindow, showUnlockWindow } from './windows/unlock-window'
import {
  ensureDirs,
  migrateInstalledDataDir,
  migrateInstalledDataToSharedDir,
  migrateMcpExtensionsDir,
  needsInstalledDataDirMigration,
  needsSharedDataRootMigration,
  inspectUiDataRoot,
  setUiDataRootPointer,
  DATA_DIR,
  DATA_DIR_SOURCE,
  LEGACY_DATA_DIR,
  LOGS_DIR
} from './portable'
import { createMigrationProgressWindow } from './migration-window'
import { broadcast } from './ipc/broadcast'
import { IPC, type DataMigrationProgress } from '../shared/types'
import { acquireDataLock } from './data-lock'
import { dbService } from './db/database'
import type { DbMigrationProgress } from './db/database'
import { conversationRunRepo } from './db/repositories/conversation-run.repo'
// P2-3：加载仓储即把真实写入口注入纯审计模块（纯逻辑路径不 import 仓储）
import './db/repositories/import-result-audit.repo'
import {
  reconcileInterruptedRuns,
  setConversationUnreadHook,
  setRuntimePersistence
} from './chat/runtime-registry'
import { markConversationUnread } from './chat/unread-state'
import { startAutoResume } from './chat/auto-resume'
import { registerIpcHandlers, initChannelRuntime } from './ipc'
import { syncBuiltinAssistants, syncBuiltinSkills } from './assistant/builtin'
import { masterKeyManager } from './crypto/master-key'
import { commitNewMasterKeyState, prepareNewMasterKey, verifyAndOpenMasterKey } from './crypto/master-password'
import { bootNeedsReverify, unlockCoordinator } from './crypto/unlock-coordinator'
import { migrateKvSecrets } from './crypto/secret-store'
import { migrateLegacyWebSearchKey } from './tools/websearch-config'
import { exportFieldCredentials, restoreFieldCredentials } from './crypto/credential-rotation'
import { recoveryKeyManager } from './crypto/recovery-key'
import { providerRepo } from './db/repositories/provider.repo'
import { mcpServerRepo } from './db/repositories/mcp-server.repo'
import { mcpManager } from './mcp/manager'
import { appConfigRepo } from './db/repositories/app-config.repo'
import { getHardwareInfo, probeHardwareInfo, HARDWARE_BACKGROUND_BUDGET_MS } from './steward/hardware'
import { configureLocalSlot, SLOT_WAIT_PERF_LABEL } from './providers/local-slot'
import { largestCudaVramMiB } from './agent/local-capacity'
import { recordPerf } from './steward/perf-probe'
import { licenseService } from './license/license'
import { getDiskFingerprintAsync } from './steward/hardware'
import { loadCachedOnlineState, refreshOnlineState } from './license/online-state'
import { initUpdateManager } from './update-manager'
import { buildAppMenu } from './menu'
import { initTray, destroyTray } from './tray'
import { applyLaunchAtLogin, isCloseToTray, registerWindowBehaviorHandlers } from './window-behavior'
import { applyProxySettings, registerProxyHandlers } from './net/proxy'
import { initPopup } from './popup'
import { lockService } from './lock/lock'
import { installLockGate } from './lock/ipc-gate'
import { denyNewWindows } from './net/external-links'
import { installContentSecurityPolicy } from './security/csp'
import { installPermissionGuards } from './security/permissions'
import { initBackupScheduler } from './backup/backup-scheduler'
// §385：boot 首次设主密码那一发也要搬 WebDAV 备份口令，与四发轮换点共用同一对出口
import { captureWebDAVForRekey, restoreWebDAVAfterRekey } from './backup/backup-service'
import { openFieldKey } from './crypto/os-keychain'
import { initTaskScheduler } from './backup/task-scheduler'
import { initReminderScheduler } from './reminder/scheduler'
import { applyOpacityToMainWindows, awaitRendererTheme, hasStoredUiTheme, MAIN_WINDOW_MARKER, markThemedWindow, syncNativeTheme, titlebarOverlayFor, windowBackground, type MarkedBrowserWindow } from './ui-preferences'
import { beginQuit, isCleanupDone, isQuitting, runCleanupOnce, runFallbackCleanup } from './quit-manager'
// SEC-16-04 遗留收口：窗口隐藏/最小化即终止终端子进程树——不依赖隐私锁是否开启
// （lockService.onAppHidden 只在 autoLockTimeout>0 时才进 locked，未开自动锁时无事件可订阅）。
import { killAllTerminals } from './terminal/terminal-service'
import { createLogger, configureLogDir } from './logger'
import { bootMark } from './steward/boot-perf'
import { sweepStaleProfileCaches } from './steward/stale-cache-sweep'
import { errMsg } from './error'
import { preloadLocalEmbedding } from './knowledge/local-embedding'
import { indexQueue } from './knowledge/index-queue'

// 模块标签分散（boot/db/crypto/provider/license/quit/assistants/skills），按需各取一个 logger
const log = createLogger('boot')
const dbLog = createLogger('db')
const cryptoLog = createLogger('crypto')
const providerLog = createLogger('provider')
const licenseLog = createLogger('license')
const quitLog = createLogger('quit')
const assistantsLog = createLogger('assistants')
const skillsLog = createLogger('skills')

// app.setPath 延后到 ensureDirs 之后执行：若 DATA_DIR 存在但非目录，
// ensureDirs 会先删除重建，setPath 再使用时路径才安全。

let mainWindow: BrowserWindow | null = null

// B-3：运行态注册表的落地面（模块级接线；repo 内部会自己判 dbService 是否已 open）
setRuntimePersistence(conversationRunRepo)
// B-4：助手一轮正常结束 → 按 D3 判定未读（注册表不 import 数据库，这里注入）
setConversationUnreadHook(markConversationUnread)

// ─── DB 打开（先尝试无密码，失败 = 已加密） ────────────────────────

/**
 * U-12④：迁移进度窗跨两阶段共用——文件搬迁（copy/verify/done）在 boot 开头探明，
 * DB 分块回填（stage:'db'）要等库打开后才探明。窗口在两阶段都结束后才销毁，
 * 每条 db 进度按 shared 的 DataMigrationProgress 口径广播给同一个 onMigrationProgress 桥。
 */
let migrationWindow: ReturnType<typeof createMigrationProgressWindow> | null = null

function ensureMigrationWindow(): void {
  if (!migrationWindow || migrationWindow.isDestroyed()) {
    migrationWindow = createMigrationProgressWindow()
  }
}

function closeMigrationWindow(): void {
  if (migrationWindow && !migrationWindow.isDestroyed()) migrationWindow.destroy()
  migrationWindow = null
}

function reportDbProgress(
  p: DbMigrationProgress,
  report: (progress: DataMigrationProgress) => void
): void {
  report({
    stage: 'db',
    doneFiles: p.done,
    totalFiles: p.total,
    label: p.label,
    version: p.version
  })
}

async function tryOpenDbNoPassword(
  onDbProgress?: (p: DbMigrationProgress) => void,
  ensureWindow?: () => void
): Promise<boolean> {
  try {
    dbService.open()
    // U-12④：分块回填在窗口存活期间异步逐批执行；非分块迁移随后同步跑完。
    if (onDbProgress && dbService.hasPendingChunkedMigrations()) {
      ensureWindow?.()
      await dbService.runChunkedMigrationsWithProgress(onDbProgress)
    }
    dbService.runMigrations()
    dbService.sweepStaleStreamingMessages()
    dbService.repairLegacyAgentLabels()
    // v60/B-3：上一进程残留的运行态标 interrupted（只在这里做——此刻本进程还没起任何 run）
    reconcileInterruptedRuns()
    // P1-3e：对账之后才复核并自动续跑；每进程最多一次，失败只记日志不阻塞启动
    void startAutoResume()
    return true
  } catch (e) {
    // SQLITE_NOTADB = 文件是加密的，必须用密码打开
    const code = (e as { code?: string } | null)?.code
    const msg = errMsg(e, '')
    if (code === 'SQLITE_NOTADB' || msg.includes('not a database')) {
      // 关掉无 key 的死连接：dbService.open() 对已开连接幂等返回，
      // 死连接不关掉，后续带 key 重开和 salt 读取都会撞上它
      try { dbService.close() } catch (e) { dbLog.debug('[openDatabase] dbService.close ignore:', e) }
      return false
    }
    // 其他错误：未知 DB 损坏
    dbLog.error('打开失败:', msg || e)
    dialog.showErrorBox('数据库损坏', msg || errMsg(e))
    process.exit(1)
  }
  return false
}

// ─── 主窗口 ───────────────────────────────────────────────────────

function createMainWindow(): void {
  // 建窗底色是否已有可信来源（KV 里的用户主题）。没有值（首装/升级后第一次启动）时
  // 底色只能先给默认深色，真实主题要等渲染端首帧前上报，见下方显示门控。
  const themeKnown = hasStoredUiTheme()
  // 启动即把 KV 主题同步到原生层：菜单栏/标题栏（Win 直接生效；GTK 主题支持时跟随）与 Web
  // 的 prefers-color-scheme 不用等用户手动切一次主题才对齐
  syncNativeTheme()
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    show: false,
    backgroundColor: windowBackground(),
    title: '墨匣 Moxia - PocketAI',
    icon: appIconPath(),
    // Linux：Wayland 的系统标题栏（SSD）不跟随应用内主题，换成 Electron 自绘覆盖层，
    // 颜色随主题切换（applyThemeToWindows → setTitleBarOverlay）；Windows 保持原生框（DWM 深色已跟随）
    ...(process.platform === 'linux'
      ? { titleBarStyle: 'hidden' as const, titleBarOverlay: titlebarOverlayFor() }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  })

  // 首帧底色门控（D1 收尾）：KV 有值时底色已是用户主题，ready-to-show 直接显示（原行为不变）；
  // KV 无值时先等渲染端在首帧前上报 localStorage 里的真实主题（主进程据上报改写底色）再显示，
  // 避免首启闪一帧深色。最多等 300ms，超时照旧显示——兜底不把窗口卡在隐藏态。
  let contentReady = false
  let themeReady = themeKnown
  let shown = false
  const revealWhenReady = () => {
    if (shown || !contentReady || !themeReady) return
    if (!mainWindow || mainWindow.isDestroyed()) return
    shown = true
    mainWindow.show()
    // U-12⑤：真实首帧可见时刻（含主题门控等待），相对主进程 BOOT_T0
    bootMark('主窗口已显示（渲染层首帧可见）')
  }
  mainWindow.on('ready-to-show', () => {
    contentReady = true
    // U-12⑤：渲染进程画出首帧的时刻（可能早于实际 show——主题门控/兜底还在等）
    bootMark('渲染层 ready-to-show')
    revealWhenReady()
    if (!themeReady) {
      setTimeout(() => {
        themeReady = true
        revealWhenReady()
      }, 300)
    }
  })
  if (!themeKnown) {
    awaitRendererTheme(mainWindow, () => {
      themeReady = true
      revealWhenReady()
    })
  }
  // 后台保活（2/2）：该窗口的 webContents 不参与 Chromium 背景节流
  mainWindow.webContents.setBackgroundThrottling(false)
  // 菜单栏已整行移除（menu.ts）：F12 兜底开关开发者工具，避免排查问题没有入口
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') {
      mainWindow?.webContents.toggleDevTools()
      event.preventDefault()
    }
  })
  // textarea / input / contenteditable 右键 → 弹标准文本编辑菜单。
  // 只拦 isEditable=true（Composer 输入框、设置页输入框等），其他元素（消息气泡、侧边栏）
  // 跳过，让 renderer 自己的自定义上下文菜单（消息复制/重跑等）正常弹出。
  // 菜单项全用 role：Electron 自动按上下文启用/禁用（没选中就灰剪切/复制，剪贴板空就灰粘贴）。
  mainWindow.webContents.on('context-menu', (_event, params) => {
    if (!params.isEditable) return
    const menu = Menu.buildFromTemplate([
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { type: 'separator' },
      { role: 'selectAll' }
    ])
    menu.popup({ window: mainWindow ?? undefined })
  })
  // 关闭按钮 → 二次确认（防止误触），确认后才真正退出并清理所有子进程
  mainWindow.on('close', async (e) => {
    if (isQuitting()) return // 已在退出流程中（如托盘退出菜单主动设标志后 app.quit()）
    e.preventDefault()
    // 关窗到托盘：开启后关窗只隐藏不退出，托盘「退出墨匣」菜单仍可真退出
    if (isCloseToTray()) {
      mainWindow?.hide()
      return
    }
    const choice = await dialog.showMessageBox(mainWindow!, {
      type: 'warning',
      title: '关闭墨匣',
      message: '确定要关闭墨匣吗？',
      detail: '关闭后将停止所有后台进程（包括本地 Ollama 模型引擎、MCP 服务等）。下次启动需要重新加载模型。',
      buttons: ['取消', '退出墨匣'],
      defaultId: 1,
      cancelId: 0,
      noLink: true
    })
    if (choice.response === 1) beginQuit()
  })
  mainWindow.on('closed', () => { mainWindow = null })
  // 标记主窗口：透明度等窗口级偏好只应用到主窗口（浮窗/独立窗口不打此标记）
  ;(mainWindow as MarkedBrowserWindow)[MAIN_WINDOW_MARKER] = true
  // A-3：切主题时主窗口底色跟着变（与独立窗口同一标记口径）
  markThemedWindow(mainWindow)
  // 隐私锁：窗口隐藏/最小化 → 计时；重新显示 → 取消计时
  // SEC-16-04：隐藏即杀终端会话（即使未开自动锁屏，终端子进程也不在前台之外继续跑）；
  // 与锁屏钩子的 killAllTerminals 是同一入口，重复调用幂等。
  mainWindow.on('hide', () => {
    try { killAllTerminals() } catch (e) { log.debug('[mainWindow.hide] killAllTerminals 跳过:', e) }
    lockService.onAppHidden()
    // 体检第四批 G3：隐藏立即清剪贴板敏感内容；不等自动锁到期
    void clipboardGuard.purge()
  })
  mainWindow.on('show', () => lockService.onAppShown())
  mainWindow.on('minimize', () => {
    try { killAllTerminals() } catch (e) { log.debug('[mainWindow.minimize] killAllTerminals 跳过:', e) }
    lockService.onAppHidden()
    // 体检第四批 G3：最小化立即清剪贴板敏感内容
    void clipboardGuard.purge()
  })
  mainWindow.on('restore', () => lockService.onAppShown())

  // 硬件画像：首帧之后 1.5s 再采（PowerShell 冷启动 + CIM 查询在真机上可占 8–30s）。
  // 过去这活是 whenReady 里一个 setImmediate 同步跑的，直接把窗口导航、8s 加载重试与
  // 12s 显示兜底计时器一起推迟——2026-11-16 冷启动白屏的根因。
  // 现在主线程只发一条异步探测：预算给足 30s（磁盘那条命令单独就要 ~24s），采到的结果进快照；
  // 向导/能力页经 IPC 等同一趟（向导等真数据 30s，能力页 8s 先答 + 后台补采）。
  let hardwareProbeScheduled = false
  mainWindow.once('show', () => {
    if (hardwareProbeScheduled) return
    hardwareProbeScheduled = true
    setTimeout(() => { void probeHardwareInfo({ waitMs: HARDWARE_BACKGROUND_BUDGET_MS }) }, 1500)
  })

  /** 主窗口的导航入口：加载重试要用它重发，而不是 reload()（导航没提交时那只是 about:blank） */
  const load = () => {
    if (process.env['ELECTRON_RENDERER_URL']) {
      mainWindow?.loadURL(process.env['ELECTRON_RENDERER_URL'])
    } else {
      mainWindow?.loadFile(path.join(__dirname, '../renderer/index.html'))
    }
  }

  // 外链收口：应用内拒开新窗，仅 http/https 跳系统浏览器（防 file:/javascript: 等）
  denyNewWindows(mainWindow.webContents)
  installLoadRetry(mainWindow, '主窗口', load)
  // 与解锁窗同款显示兜底：ready-to-show 迟迟不来时别让用户对着空桌面
  installShowFallback(mainWindow, '主窗口')
  load()
}

// ─── 核心启动流程 ─────────────────────────────────────────────────

// 启动埋点已抽至 steward/boot-perf（内存记录供数据健康面板读取，日志打点不变）

async function boot(): Promise<void> {
  // U-13：安装版在设置页手动选过共享数据目录时，这个目录此刻必须真的可用。
  // 拔了移动硬盘 / 目录被删 → 绝不静默回退本机默认目录（那等于把用户的数据"演丢"了，
  // 还会在本机新建一个空库）。给两条明确出口：改回本机数据（清指针后重启），或退出等盘。
  // 顶层 mkdir 之前就坏掉的 UI 数据目录不能被"事后存在"骗过去；以预检结果为准。
  const inspectedUiRoot = inspectUiDataRoot()
  const uiRoot = uiDataRootStartupReason
    ? { ok: false as const, reason: uiDataRootStartupReason }
    : inspectedUiRoot
  if (!uiRoot.ok) {
    const reason =
      uiRoot.reason === 'missing'
        ? '目录不存在（移动硬盘未插入？路径被删除？）'
        : uiRoot.reason === 'notdir'
          ? '该路径存在但不是目录'
          : '目录不可读或不可写（权限问题？）'
    const choice = dialog.showMessageBoxSync({
      type: 'warning',
      title: '共享数据目录不可用',
      message: `你在设置里选择的数据目录当前不可用：\n${DATA_DIR}\n（${reason}）`,
      detail:
        '「改回本机数据」：清除该设置并立即重启应用，用本机默认目录启动（之后可在设置页重新选择）。\n' +
        '「退出」：插回磁盘 / 恢复目录后再启动，数据原样还在。',
      buttons: ['改回本机数据并重启', '退出'],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    })
    if (choice === 0) {
      try {
        setUiDataRootPointer(null)
        log.info('共享数据目录不可用，已按用户选择清除指针，重启后使用本机默认目录')
        app.relaunch()
      } catch (e) {
        log.error('清除共享数据目录指针失败:', errMsg(e))
        dialog.showErrorBox('无法改回本机数据', `清除设置失败：${errMsg(e)}\n请手动删除：\n${path.join(app.getPath('appData'), 'Moxia', 'data-root.json')}`)
      }
    }
    app.quit()
    return
  }

  // 安装版：把 ≤1.2.8 留在安装目录里的数据搬到 appData 下。必须早于 ensureDirs——
  // 先造目录就分不清「新位置已有数据」还是「刚建的空目录」，会把旧数据当不存在。
  // 失败时原数据仍在旧位置，这里只负责把话说清楚并放弃启动，绝不带着空库继续。
  //
  // U-12③：迁移可能耗时数十秒（大附件目录整目录复制）。先便宜探测这轮会不会迁移，
  // 需要就先开「迁移进度窗」，让用户看得见进度而不是黑屏；迁移语义不变——
  // 完成前不进入后续启动（锁/IPC/DB 全部原地等待），失败照旧弹窗退出。
  const needsMigration = needsSharedDataRootMigration() || needsInstalledDataDirMigration()
  if (needsMigration) ensureMigrationWindow()
  const reportProgress = (p: DataMigrationProgress): void => {
    broadcast(IPC.MIGRATION_PROGRESS, p)
  }
  try {
    const sharedMigrated = await migrateInstalledDataToSharedDir(reportProgress)
    if (sharedMigrated) {
      log.info(`本机数据已复制到共享数据根：${sharedMigrated.from} → ${sharedMigrated.to}`)
    }
    const migrated = await migrateInstalledDataDir(reportProgress)
    if (migrated) {
      log.info(`数据目录迁移完成：${migrated.from} → ${migrated.to}（${migrated.files} 个文件 / ${migrated.bytes} 字节，旧目录已清理=${migrated.removedLegacy}）`)
    }
  } catch (e) {
    const msg = errMsg(e, '未知错误')
    log.error('数据目录迁移失败:', msg)
    dialog.showErrorBox(
      '数据迁移失败',
      `${msg}\n\n原始数据完整保留在：\n${LEGACY_DATA_DIR}\n\n请确认磁盘空间与权限后重新启动；也可以手动把该目录复制到：\n${DATA_DIR}\n\n程序不会带着空数据库继续启动。`
    )
    app.quit()
    return
  }

  ensureDirs()

  // 共享数据根一次只允许一个实例写；第二个实例明确拒绝，避免两个系统并发写坏 SQLite
  const dataLock = acquireDataLock()
  if (!dataLock) {
    dialog.showErrorBox(
      '数据目录已被占用',
      `共享数据目录 ${DATA_DIR} 正在被另一个客户端使用。\n请退出另一个实例后再启动；不要在两个系统/两个进程间同时写同一份数据。`
    )
    app.quit()
    return
  }

  configureLogDir(LOGS_DIR)
  migrateMcpExtensionsDir()
  bootMark('目录/日志初始化')

  // ensureDirs 之后才设置路径：此时 DATA_DIR 一定是合法目录
  app.setPath('userData', path.join(DATA_DIR, USER_DATA_DIR_NAME))
  app.setPath('sessionData', path.join(DATA_DIR, SESSION_DATA_DIR_NAME))

  // IPC 必须在任何窗口（含解锁窗）创建/加载前就位：
  // 解锁窗挂载即会调用 encryption:unlock / menu:set-language 等通道，
  // 若延后到解锁流程之后注册，这些 invoke 会得到 "No handler registered"。
  // handler 均为惰性闭包，DB 尚未打开时注册也安全。
  installLockGate()
  registerIpcHandlers()

  // 阶段 1：尝试无密码打开 DB（含 U-12④ DB 分块回填进度，窗口活到这一阶段结束）
  const openedPlaintext = await tryOpenDbNoPassword(
    (p) => reportDbProgress(p, reportProgress),
    ensureMigrationWindow
  )
  closeMigrationWindow()
  bootMark(openedPlaintext ? 'DB 无密码打开+迁移' : 'DB 加密探测')

  let needUnlock = false
  let hasExistingPassword = false

  if (openedPlaintext) {
    // 读配置判断是否需要主密码
    const mode = appConfigRepo.getEncryptionMode()
    hasExistingPassword = appConfigRepo.hasMasterPassword()

    if (mode === 'db' || hasExistingPassword) {
      // 配置里写了需要密码，但我们是无密码打开的 → 这说明：
      // 1. 用户设置过密码但 DB 实际没加密（异常状态），或
      // 2. 用户取消密码后 app_config 没清理干净
      // 保守处理：要求用户重新设置密码，先让 DB 以无密码模式打开
      log.warn('app_config 标记需要密码，但 DB 实际可无密码打开 → 进入解锁/重设流程')
      needUnlock = true
    } else {
      // 纯无密码模式
      masterKeyManager.init('none')
    }
  } else {
    // DB 是加密的，必须解锁
    masterKeyManager.init('db') // 先标记模式：锁屏 UI 与状态查询在解锁前就要依赖它
    needUnlock = true
    hasExistingPassword = true
  }

  // 阶段 2：如需要密码 → 显示解锁窗口
  if (needUnlock) {
    // 如果 DB 已经被无密码打开过（上面的 tryOpenDbNoPassword），要先关闭再以密码重开
    if (dbService.getEncryptionMode() === 'none' && !hasExistingPassword) {
      // 无密码打开成功 → 说明 DB 实际是明文，让用户设置新密码
      log.info('明文 DB，显示"设置主密码"流程')
    }

    const unlockMode: 'unlock' | 'setPassword' =
      dbService.getEncryptionMode() === 'none' && !hasExistingPassword ? 'setPassword' : 'unlock'
    // quitOnClose：启动期解锁是强制模态，用户关掉窗就是放弃启动
    showUnlockWindow(unlockMode, { quitOnClose: true })
    // 「已弹出」那句由解锁窗自己在 ready-to-show 之后打（此前无条件打在这里，窗口没显示也照说）
    const result = await unlockCoordinator.waitForUnlock()

    if (!result) {
      // 用户关闭了解锁窗口，不继续启动
      return
    }

    if ('password' in result) {
      // 解锁（验证已有密码）：按落盘档位逐个派生并真正打开库
      // 这一段的耗时（scrypt 派生 + 真正开库）由函数自己打 [perf] 行——启动与锁屏后解锁两条路都经过它。
      // handler 预验证过（令牌 + 内存里确有密钥）时跳过第二趟；两个条件缺一就回退成自己验一趟（V4-Iter-187）
      if (bootNeedsReverify(result, masterKeyManager.hasKey())) {
        const opened = verifyAndOpenMasterKey(result.password)
        if (!opened) {
          masterKeyManager.clear()
          log.error('密码错误或 DB 损坏（已试过全部已知 scrypt 档位）')
          dialog.showErrorBox('解锁失败', '密码错误或数据库已损坏')
          app.quit()
          return
        }
      }
      // 走到这里：库要么刚被本趟验开，要么被 handler 预验过（那次已 close）——下面这一次 open 是完整路径（含向量扩展）
      if (!dbService.isOpen()) dbService.open(masterKeyManager.getDbKey() ?? undefined)
      // U-12④：加密库的分块回填发生在解锁之后，这里单独开窗并把 db 阶段进度接上同一通道
      if (dbService.hasPendingChunkedMigrations()) {
        ensureMigrationWindow()
        await dbService.runChunkedMigrationsWithProgress((p) => reportDbProgress(p, reportProgress))
        closeMigrationWindow()
      }
      if (!openedPlaintext) dbService.runMigrations()
      dbService.sweepStaleStreamingMessages()
      dbService.repairLegacyAgentLabels()
      reconcileInterruptedRuns()
      void startAutoResume()
      log.info('DB 解锁成功')
    } else if ('setPassword' in result) {
      // 设置新密码（明文 DB 首次加密）
      const newPwd = result.setPassword

      if (!openedPlaintext) {
        // 不应该走到这里（如果 DB 是加密的，用户应该走解锁流程）
        log.error('加密 DB 收到设置密码请求 → 拒绝')
        app.quit()
        return
      }

      // 明文 DB → enableEncryption
      // 字段密钥将从固定混淆密钥切为主密码密钥：先在旧密钥下导出字段凭据
      // §385：这一发此前只搬字段凭据快照、**整行没搬 app_config 里的 WebDAV 备份口令**，
      // 于是这一次换钥把那份口令留在旧固定密钥下＝从此真解不开（用户路径：禁用加密 → 再在这里首次设密码）。
      // 现在与四发轮换点同源：旧钥下先读一次，换钥后再用新密钥落回（解不开的那一份不进回写）。
      const webdavTicket = captureWebDAVForRekey()
      const fieldSnapshot = exportFieldCredentials()
      // 新设密码：新 salt + 现行档位成对落盘（见 crypto/master-password.ts）
      // 新设密码的顺序是刻意的（V4-Iter-195，对齐 SEC-33 那条写序）：内存派生 → **库真的加密成功**
      // → 才把 salt/档位成对落盘、并把内存里的 mode 定成 db。反过来（先落 salt 再加密）一旦
      // enableEncryption 抛错，就留下「配置里有盐、库里是明文」的组合：下次启动拿这把盐派生去解明文库
      // 必然失败，只能报「数据库已损坏」。模式同步在 commitNewMasterKeyState 里一并做掉。
      const prepared = prepareNewMasterKey(newPwd)
      dbService.enableEncryption(prepared.key)
      commitNewMasterKeyState(prepared)
      appConfigRepo.setEncryptionMode('db')
      appConfigRepo.setHasMasterPassword(true)
      // 新库不应携带任何历史恢复包
      recoveryKeyManager.disableRecovery()
      restoreFieldCredentials(fieldSnapshot)
      restoreWebDAVAfterRekey(webdavTicket)
      if (webdavTicket.undecryptable) {
        // 这一发没有对应的界面回执（解锁窗此刻正在关闭）⇒ 至少留痕，且设置页那一格（§382 的三档脸）会自己说
        log.warn('WebDAV 备份口令用旧字段密钥解不开，本次首次设密码未重写它（需在设置 → 数据与安全 重填）')
      }
      log.info('DB 已加密')
    }

    closeUnlockWindow()
    bootMark('解锁流程完成（含用户输入等待）')
  }

  // U-01：keychain 模式下 DB 仍是明文，字段密钥必须先从 OS 钥匙串解封，
  // 后面的历史明文迁移才会用真正的字段密钥落盘。解不开一律 fail-closed：
  // 带着固定混淆密钥继续等于把已受保护的凭据降成"看起来还在"的密文。
  if (appConfigRepo.getCredentialProtection() === 'keychain' && !masterKeyManager.hasKeychainKey()) {
    const sealed = appConfigRepo.getCredentialFieldKeySealed()
    if (!sealed) {
      dialog.showErrorBox(
        '凭据保护异常',
        '本机配置为使用系统钥匙串保护凭据，但找不到封装后的字段密钥。请从备份恢复数据，或在设置页重新配置凭据保护。'
      )
      app.quit()
      return
    }
    try {
      masterKeyManager.setKeychainKey(openFieldKey(sealed))
    } catch (e) {
      dialog.showErrorBox('凭据保护异常', `系统钥匙串无法解封字段密钥：${errMsg(e)}`)
      app.quit()
      return
    }
  }

  // 阶段 2（时序优化）：主窗口尽早创建。
  // IPC handlers 已在 boot 开头注册（惰性闭包），渲染层数据全部经 IPC 拉取，
  // 不依赖下方同步杂务；窗口 loadFile 异步加载渲染 bundle 与主进程杂务并行，
  // 开窗时间从「杂务之和 + 渲染加载」降为「max(杂务, 渲染加载)」。
  createMainWindow()
  bootMark('主窗口已创建（渲染 bundle 开始加载）')

  // 阶段 3：全部挪到主窗口 show 之后 fire-and-forget，不阻塞启动主流程。
  // 幂等性：migrateKvSecrets/migrateLegacyWebSearchKey/provider.deduplicate/migratePlaintextKeys
  // /migratePlaintextSecrets 都是 INSERT OR REPLACE 或纯清理；
  // syncBuiltinAssistants/syncBuiltinSkills 是 upsert（已存在则只更新非用户字段，不丢失自定义配置）。
  // 这些活全部是纯 DB/文件 IO，无网络，冷启动成本极低（实测 ~20ms），挪后不影响用户感知。
  const win = mainWindow
  if (win) {
    let deferredBootDone = false
    win.once('show', () => {
      if (deferredBootDone) return
      deferredBootDone = true
      bootMark('主窗口 show，延迟杂务开始')

      // 凭据一次性迁移（历史明文 → 字段加密；幂等）
      try {
        migrateKvSecrets()
        migrateLegacyWebSearchKey()
        providerRepo.migratePlaintextKeys()
        mcpServerRepo.migratePlaintextSecrets()
      } catch (e) {
        cryptoLog.warn('凭据迁移失败（不阻塞启动）:', e)
      }

      // 重复 provider 清理（幂等）
      try {
        providerRepo.deduplicate()
      } catch (e) {
        providerLog.warn('重复 provider 清理失败（不阻塞启动）:', e)
      }
      bootMark('凭据迁移 + provider 去重')

      // 内置助手 + 技能全量 upsert（幂等，保留用户自定义字段）
      const synced = syncBuiltinAssistants()
      assistantsLog.info(
        `内置助手同步完成: ${synced.count} 个` +
          (synced.errors.length ? `，错误: ${synced.errors.join('; ')}` : '')
      )
      const syncedSkills = syncBuiltinSkills()
      skillsLog.info(
        `内置技能同步完成: ${syncedSkills.count} 个` +
          (syncedSkills.errors.length ? `，错误: ${syncedSkills.errors.join('; ')}` : '')
      )
      bootMark('内置助手/技能同步')
    })
  }

  // 快捷浮窗（快捷问答 / 选区助手）：全局快捷键 + IPC
  // （IPC 网关于 boot 开头安装，此处 initPopup 注册的通道同样受其保护）
  initPopup()

  // Channels 网关运行时接线（需读 app_config，必须在 DB 打开之后）
  initChannelRuntime()

  // v77：恢复上次启用过的 MCP 连接器。必须等 DB 打开/解锁完成之后；
  // 不阻塞启动（部分连接器首次启动要现下载依赖），状态会进列表，失败带「重试」。
  void mcpManager
    .restoreAutoConnect()
    .catch((e) => log.warn('自动恢复 MCP 连接器失败（不阻塞启动）:', errMsg(e)))

  // 阶段 4：License 验证（仅当存在 license.lic 时）
  // 走异步版：绑盘指纹要跑 Get-Partition/Get-PhysicalDisk（本机实测 25s）。
  // boot **不等**它：托盘、隐私锁、提醒调度器不能被一条 PowerShell 拖着；
  // 但校验照常执行，期间到达的 license:get-status / has-feature 由 waitForBootLoad() 等到出结果
  // （见 ipc/handlers/license.ts），所以首个查询不会把付费用户误答成「未激活」。
  const linkOnlineState = async () => {
    const payload = licenseService.getStatus().payload
    if (!payload?.license_id) return
    try {
      const fp = await getDiskFingerprintAsync()
      if (!fp) return
      // 先装缓存态，首个 license:get-status 不被网络拖住；再静默刷新。
      licenseService.setOnlineState(loadCachedOnlineState(payload.license_id, fp))
      void refreshOnlineState(payload, fp)
        .then((state) => licenseService.setOnlineState(state))
        .catch((e) => licenseLog.debug('[refreshOnlineState] 静默刷新失败:', e))
    } catch (e) {
      licenseLog.warn('在线状态票加载跳过:', errMsg(e))
    }
  }
  const licenseBoot = (async () => {
    const licPath = appConfigRepo.getLicensePath()
    if (licPath) {
      await licenseService.loadFromFileAsync(licPath)
      licenseLog.info('已加载:', licPath)
      await linkOnlineState()
      return
    }
    // 尝试默认路径
    const defaultLic = path.join(DATA_DIR, 'license.lic')
    const fs = require('node:fs')
    if (fs.existsSync(defaultLic)) {
      await licenseService.loadFromFileAsync(defaultLic)
      appConfigRepo.setLicensePath(defaultLic)
      licenseLog.info('已加载默认 license.lic')
      await linkOnlineState()
    }
  })()
  licenseService.trackBootLoad(
    licenseBoot.catch((e) => {
      licenseLog.warn('加载失败:', errMsg(e))
    })
  )
  bootMark('浮窗/Channels/License')

  // 系统托盘：单击切换可见性，右键菜单显示/退出
  initTray('zh')
  // 窗口行为：注册 IPC + 应用开机自启配置（仅打包版生效）
  registerWindowBehaviorHandlers()
  applyLaunchAtLogin()
  // 网络代理：注册 IPC + 在任何模型 API 请求前应用已保存的代理（回环地址直连）
  registerProxyHandlers()
  applyProxySettings()
  // 应用已保存的窗口透明度
  applyOpacityToMainWindows()

  // 阶段 6：自动更新（必须在主窗口创建后，因为 setStatus 里有 webContents.send）
  initUpdateManager()

  // 阶段 7：隐私锁
  // db 模式锁定 → 清除主进程密钥并关闭数据库（兑现 lock.ts 设计承诺；
  // 解锁走 LOCK_UNLOCK 的「重开探针」重新验证主密码）。none 模式仅锁 UI：
  // 明文库无秘密可保护，且定时备份依赖字段密钥继续工作。
  lockService.onStateChange((evt) => {
    if (evt.state !== 'locked') return
    if (masterKeyManager.getMode() !== 'db') return
    // 先停索引队列并等在途任务/进度写收尾，再清密钥关库；否则后台任务会在库关掉后
    // 继续写 document/app_config，轻则报"库已关闭"，重则把取消的任务误记成失败。
    indexQueue.pause()
    void indexQueue.drain().then(() => {
      // 解锁可能发生在 drain 期间：只有仍处于 db 锁定态才真正关库
      if (lockService.getStatus().state !== 'locked' || masterKeyManager.getMode() !== 'db') return
      masterKeyManager.clear()
      dbService.close()
    }).catch((e) => log.warn('锁屏前停索引队列失败:', errMsg(e)))
  })
  // §228：把自动锁那一档从库里读回来。过去写入侧只改内存、启动也没有这一步 ⇒ 设了 5 分钟、
  // 重启就回到「永不」。走到这里库一定开着：阶段 2 两条分支（验密码／设新密码）走完才往下，
  // 而用户关掉解锁窗口时 boot 早已 return（lockService.init() 也不会跑）。
  lockService.setAutoTimeout(appConfigRepo.getAutoLockTimeout())
  lockService.init()
  // 定时 WebDAV 备份调度器（内部自行判断开关/锁屏状态）
  initBackupScheduler()
  // 通用定时任务调度器（知识库健康检查、备份校验等）
  initTaskScheduler()
  // Agent 定时提醒调度器（30s tick，到点系统通知 + 广播）
  initReminderScheduler()
  powerMonitor.on('suspend', () => lockService.onOsSleep())
  powerMonitor.on('resume', () => lockService.onOsWake())
  powerMonitor.on('lock-screen', () => lockService.lock('os-sleep'))
  powerMonitor.on('unlock-screen', () => { /* 保持锁定，等用户在应用内解锁 */ })
  bootMark('锁/备份/任务/提醒调度器启动完成')
  // 遗留浏览器缓存清扫 + 本地 embedding 后台预热：两个独立的非阻塞任务并行跑
  Promise.allSettled([
    sweepStaleProfileCaches().catch((e) => log.warn('遗留浏览器缓存清扫异常（不影响启动）:', errMsg(e))),
    preloadLocalEmbedding().catch((e) => log.debug('[boot] preloadLocalEmbedding 跳过:', e)),
  ])
}

// ─── 单实例锁 ───────────────────────────────────────────────────

// dev 判定见 windows/boot-guards 的 IS_DEV_MODE（不能只看 app.isPackaged）

// 在 requestSingleInstanceLock 之前重定向 userData：
// Electron 的 process singleton lock 文件位于 userData 目录下，
// 若不提前设置，会落到 %APPDATA%/<app-name>/lockfile，
// 在沙箱/受限环境下写入被拒导致启动失败。提前锚定到便携 data 目录。
const userDataDir = path.join(DATA_DIR, USER_DATA_DIR_NAME)
// U-13 fail-closed：模块顶层的 recursive mkdir 必须在"目录本来就在"的前提下做。
// 若 UI 指向的共享盘没插/目录被删，先记下原因给 boot()；否则 mkdir 会先造出空 data/userData，
// inspectUiDataRoot() 随后看到"存在且可写"而放行，等于把用户数据演丢。
let uiDataRootStartupReason: 'missing' | 'notdir' | 'inaccessible' | '' = ''
if (DATA_DIR_SOURCE === 'ui') {
  try {
    const st = fs.statSync(DATA_DIR)
    if (!st.isDirectory()) uiDataRootStartupReason = 'notdir'
    else fs.accessSync(DATA_DIR, fs.constants.R_OK | fs.constants.W_OK)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    uiDataRootStartupReason = code === 'ENOTDIR' ? 'notdir' : code === 'ENOENT' ? 'missing' : 'inaccessible'
  }
}
try {
  fs.mkdirSync(userDataDir, { recursive: true })
} catch (e) {
  // 非 UI 目录沿用原来的硬失败；UI 目录的失败交给 boot() 弹统一的人话提示。
  if (DATA_DIR_SOURCE !== 'ui') throw e
  if (!uiDataRootStartupReason) uiDataRootStartupReason = 'inaccessible'
}
app.setPath('userData', userDataDir)

// Windows 任务栏归组/图标：AUMID 决定任务栏按钮用哪个图标与名字。必须在 app ready 之前设，
// 放到 whenReady 里设会让 Chromium 已经按默认身份建好窗口（2026-11-18 实测对比）。
// 值必须与 package.json 的 build.appId 一致（tests/win-aumid-appid.test.ts 钉住）。
// ⚠️ 排查提示：任务栏显示 Electron 原子图标且归组名为「Electron」时，先查开始菜单里有没有
// 残留的 Electron.lnk（AUMID 同样是 ai.pocket.desktop 但指向 node_modules 的 electron.exe）——
// Windows 按 AUMID 反查快捷方式取图标和名字，这种残留 lnk 会把图标整个劫走，改代码没用。
// ⚠️ 便携版必须跳过 AUMID（1.3.0 便携版真机实测的任务栏白纸图标根因）：electron-builder
// portable 每次解压到随机 Temp 目录运行，没有安装快捷方式；开始菜单里若还残留指向旧解压
// 目录的死链，Windows 按 AUMID 反查快捷方式取图标必然落空 ⇒ 白纸图标。跳过 AUMID 后任务栏
// 直接用窗口/exe 的内嵌图标（BrowserWindow icon=appIconPath() 两态都已就位）。安装版不受
// 影响：NSIS 快捷方式带同款 AUMID，归组、跳转清单、通知身份照旧。
if (process.platform === 'win32' && !process.env.PORTABLE_EXECUTABLE_DIR) app.setAppUserModelId('ai.pocket.desktop')

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  // 已有实例在运行（含残留后台进程）：弹窗告知而非静默退出，
  // 避免「npm run dev 后没窗口、没报错」的排查困扰（残留进程常因
  // 终端 Ctrl+C 只杀 node/vite 不杀 electron 子进程树）
  try {
    dialog.showErrorBox('墨匣已在运行', '应用已有一个实例正在运行（可能最小化或在后台）。\n如无响应，请在任务管理器结束 electron.exe 后重试。')
  } catch (e) { log.debug('[singleInstance] dialog.showErrorBox 失败:', e) }
  app.quit()
} else {
  // 后台保活（1/2）：窗口最小化/被遮挡/失焦时禁用 Chromium 渲染节流，
  // 否则后台 renderer 定时器被降到 1Hz、线程降优先级，后台生成/流式 UI 卡顿。
  // 必须在 app ready 之前设置；应用整个生命周期生效。
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  app.commandLine.appendSwitch('disable-background-timer-throttling')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  // dev 专用：禁用系统代理。本机若运行代理/VPN 类软件（Clash、v2ray 等），
  // 其系统代理/TUN 可能拦截 localhost 回环请求 → 渲染层加载 5173 挂起、
  // 窗口永远空白；生产打包走 loadFile 不受影响，无需此开关。
  if (IS_DEV_MODE) {
    app.commandLine.appendSwitch('no-proxy-server')
    // dev 专用：禁用 Chromium 沙箱。受限环境（CI/沙箱/无 GPU 驱动）下
    // Chromium 网络服务与 GPU 进程可能因沙箱权限不足崩溃，导致窗口白屏。
    // 生产打包不启用，保持安全沙箱。
    app.commandLine.appendSwitch('no-sandbox')
    app.commandLine.appendSwitch('disable-gpu')
  }

  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    // 生产环境 CSP 必须在任何窗口创建前安装（解锁窗在 boot() 内创建）
    installContentSecurityPolicy()
    // 权限收口同理：默认拒绝 Chromium 所有权限（摄像头/麦克风/定位/通知/剪贴板等）
    installPermissionGuards()
    // 默认中文菜单；渲染进程加载后会上报实际语言并重建
    buildAppMenu('zh')

    // 本地推理槽位的接线（V4-Iter-141）：容量判据读硬件快照、慢等待进 perf 面板。
    // 这两件事必须在 composition root 做 —— local-slot 自己不 import hardware/perf-probe，
    // 否则任何用到适配器的测试都被 electron 依赖链拖挂（本批就是这么撞出来的）。
    // 忘记接的后果是不套槽（与今天一致），所以 CI 有一条 scan 用例钉这行调用存在。
    configureLocalSlot({
      readVramMiB: () => largestCudaVramMiB(getHardwareInfo().gpus),
      recordWait: (ms, detail) => recordPerf(SLOT_WAIT_PERF_LABEL, ms, detail)
    })
    boot().catch((err) => {
      log.error('启动失败:', err)
      dialog.showErrorBox('启动失败', errMsg(err))
      app.quit()
    })
    log.info('app ready, boot() 已发起')
  })
}

// 子进程级取证：网络服务崩溃（type=Network Service）过去只在控制台留一行 Chromium 自己的
// stderr，落盘日志里既没有时刻也没有上下文；2026-11-08「解锁窗永久不可见」正是靠它把
// loadURL 与崩溃的先后对上（见 windows/boot-guards 的「导航从未开始」那条判据）。
app.on('child-process-gone', (_event, details) => {
  log.warn(`子进程退出: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`)
})

app.on('before-quit', (e) => {
  // 197：这里判的必须是「链跑完没有」，不是「谁发起的退出」——isQuitting() 只表示别再弹确认框，
  // 拿它当守卫会让托盘退出与关窗确认两条路径整个跳过清理链（MCP 子进程成孤儿）。
  if (isCleanupDone()) return
  e.preventDefault()
  // 体检第四批 G3：退出前清剪贴板敏感内容——用户复制恢复码后直接关应用时，
  // 不能等 TTL 30s 到期。放在 runCleanupOnce 里保证即使有后台清理链在跑也能等到。
  void clipboardGuard.purge()
  // 第一次拦截：把异步链跑完（或等到超时放行）再走 app.quit。
  // 不能用 app.exit()：它不发出 will-quit，托盘 destroy 与兜底清理会被整个跳过。
  // 第二次 before-quit 由上面的判据放行，随后正常触发 will-quit。
  void runCleanupOnce().then(() => app.quit())
})

app.on('window-all-closed', () => {
  quitLog.info('window-all-closed')
  // macOS 上关掉所有窗口后仍保留 dock 图标，不自动退出
  if (process.platform === 'darwin') return
  if (isQuitting()) return // before-quit 已接管退出流程
  app.quit()
})

// 没有 activate 处理器时，macOS 关掉唯一窗口后点 Dock 图标只会亮一下进程，窗口再也不回来。
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
})

app.on('will-quit', () => {
  try { destroyTray() } catch (e) { quitLog.debug('[will-quit] destroyTray ignore:', e) }
  runFallbackCleanup()
})

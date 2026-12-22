import { Suspense, lazy, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { Sidebar, type ModuleId } from './components/Sidebar'
import { Workspace } from './components/Workspace'
import { ToolApprovalDialog } from './components/ToolApprovalDialog'
import { SelectionToolbar } from './components/SelectionToolbar'
import { ToastProvider } from './components/ToastProvider'
import { ReminderListener } from './hooks/ReminderListener'
import { BudgetWarningListener } from './hooks/BudgetWarningListener'
import { ApprovalAuditListener } from './hooks/ApprovalAuditListener'
import { McpDefinitionAlertListener } from './hooks/McpDefinitionAlertListener'
import { McpCallRateAlertListener } from './hooks/McpCallRateAlertListener'
import { useGlobalShortcuts } from './hooks/useGlobalShortcuts'
import { useI18n } from './i18n'
import { hasIpcFailed, reportIpcError, ipcFailText } from './utils/ipc'
import { createEncryptionFlagSyncer } from './utils/lock-flags'
import { consumeBootDeepLinkTarget } from './utils/deep-link'
import { requestOpenConversation } from './utils/palette-nav'
import { ShowingDefaultsNotice } from './components/ShowingDefaultsNotice'
import { MainProcessHandshakeNotice } from './components/MainProcessHandshakeNotice'
import { startLongTaskObserver } from './utils/longtask'
import { SWITCH_MODULE_EVENT } from './utils/app-events'
import { useAppStore } from './store/app-store'
import { getChatFontLoadError } from './chat-font'
import { getCodeCollapseLoadError } from './code-collapse'

// 以下组件非首屏必需。CommandPalette 按 Ctrl/Cmd+K 才激活；
// RemindersModal 只在 remindersOpen=true 时渲染；
// FirstRunWizard 只在首次启动 wizard 非空时渲染；
// LockOverlay 只在 locked=true 时渲染。
// 全部改成 lazy import，条件渲染 + Suspense 包一层，让 Vite 拆成独立 chunk。
const CommandPalette = lazy(() => import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette })))
const RemindersModal = lazy(() => import('./components/RemindersModal').then((m) => ({ default: m.RemindersModal })))
const FirstRunWizard = lazy(() => import('./modules/wizard/FirstRunWizard').then((m) => ({ default: m.FirstRunWizard })))
const LockOverlay = lazy(() => import('./components/LockOverlay').then((m) => ({ default: m.LockOverlay })))

export default function App() {
  const { t } = useI18n()

  // 跨模块状态从全局 store 读取
  const activeModule = useAppStore((s) => s.activeModule)
  const locked = useAppStore((s) => s.locked)
  const dbEncrypted = useAppStore((s) => s.dbEncrypted)
  const dbEncKnown = useAppStore((s) => s.dbEncKnown)
  const dbEncPending = useAppStore((s) => s.dbEncPending)
  const wizard = useAppStore((s) => s.wizard)

  const switchModule = useAppStore((s) => s.switchModule)
  const touchModule = useAppStore((s) => s.touchModule)
  const setLocked = useAppStore((s) => s.setLocked)
  const setDbEncrypted = useAppStore((s) => s.setDbEncrypted)
  const setDbEncKnown = useAppStore((s) => s.setDbEncKnown)
  const setDbEncPending = useAppStore((s) => s.setDbEncPending)
  const setWizard = useAppStore((s) => s.setWizard)

  // 仅 UI 本地状态：锁屏密码输入
  // 纸墨布局默认收起成 68px 印章图标栏，点「›」可展开回 200px
  const [collapsed, setCollapsed] = useState(true)
  // 待发提醒中心（仅主窗口；独立窗口/浮窗不挂）
  const [remindersOpen, setRemindersOpen] = useState(false)
  const [lockPwd, setLockPwd] = useState('')
  const [lockErr, setLockErr] = useState('')
  // Linux 自绘标题栏（main 进程 titleBarOverlay）生效时，窗口拖拽区只能由应用自己提供
  // （系统标题栏没了）：内容列顶部渲染一条应用内标题条（WebkitAppRegion: drag）。
  // Windows/macOS 走系统原生标题栏，不加（避免多一条空白）。
  // navigator.windowControlsOverlay 的 TS lib.dom 尚未收录，用结构断言（可选属性，运行时缺失即 false）
  const wcoTitlebar = !!(
    window.navigator as Navigator & { windowControlsOverlay?: { visible: boolean } }
  ).windowControlsOverlay?.visible

  // 挂载那两发读的失败原因（V4-Iter-250）：读不到 ≠ "没加密、没锁"，得在屏上说得出
  const [encReadErr, setEncReadErr] = useState<string | null>(null)
  const [lockReadErr, setLockReadErr] = useState<string | null>(null)
  // §278：启动时那两发 UI 偏好读（字体／折叠）失败时不许把"读不到"演成"没设过"
  const [chatFontUnread, setChatFontUnread] = useState<string | null>(null)
  const [codeCollapseUnread, setCodeCollapseUnread] = useState<string | null>(null)

  const contentRef = useRef<HTMLDivElement>(null)

  // 模块切换：更新保活 LRU（挂载新模块、超阈值时休眠最久未访问者）
  useEffect(() => {
    touchModule(activeModule)
  }, [activeModule, touchModule])

  // P4 批次 0：主窗口深链 `module=agent` → 对话页 + 最近一条工具会话。
  // 入口（main.tsx）已在渲染前解析好目标；这里在挂载后交给既有的 requestOpenConversation，
  // 复用它的「切助手 → 开会话 → 消费 pending」路径。子组件（对话壳）的监听先于本 effect 注册。
  useEffect(() => {
    const target = consumeBootDeepLinkTarget()
    if (target) requestOpenConversation(target)
  }, [])

  // 渲染层长任务观测（实测定位界面卡顿；不支持的环境静默跳过）
  useEffect(() => {
    startLongTaskObserver()
  }, [])

  // §278：启动时那两发 UI 偏好读（字体／折叠）失败时要在屏上说得出
  // main.tsx 顶层已经读过一次并应用到 DOM，这里只读模块记录的失败状态，不重复拉 IPC
  useEffect(() => {
    const chatErr = getChatFontLoadError()
    const collapseErr = getCodeCollapseLoadError()
    setChatFontUnread(chatErr)
    setCodeCollapseUnread(collapseErr)
  }, [])

  // 锁屏加固：inert 掉遮罩之外的全部内容
  useEffect(() => {
    const el = contentRef.current
    if (!el) return
    if (locked) el.setAttribute('inert', '')
    else el.removeAttribute('inert')
  }, [locked])

  // 隐私锁：监听状态变化
  useEffect(() => {
    // 这两发读只在挂载时跑一次、没有重试路径 ⇒ 失败不能只进 console：
    // 默认值是 dbEncrypted=false／locked=false，静默失败＝界面把"读不到"演成"没加密、没锁"。
    // 加密态还得在每次锁屏事件到达时重读（§342）：挂载那次读到的副本会漂——
    // 向导里设完主密码、设置页关掉加密，主进程 mode 当场变了，遮罩却还按旧值渲染。
    const syncEnc = createEncryptionFlagSyncer({
      setDbEncrypted, setEncReadErr, setEncKnown: setDbEncKnown, setEncPending: setDbEncPending, t
    })
    void syncEnc().catch(reportIpcError('app.getEncryptionStatus'))
    window.pocketai
      .getLockStatus()
      .then((s) => {
        if (hasIpcFailed(s)) {
          setLockReadErr(ipcFailText(s, t('common.unknownError')))
          return
        }
        setLockReadErr(null)
        setLocked(s.state === 'locked')
      })
      .catch(reportIpcError('app.getLockStatus'))
    const off = window.pocketai.onLockStateChange((e) => {
      setLockReadErr(null)
      setLocked(e.state === 'locked')
      setLockPwd('')
      setLockErr('')
      void syncEnc().catch(reportIpcError('app.getEncryptionStatus'))
    })
    return off
  }, [setDbEncrypted, setDbEncKnown, setDbEncPending, setLocked, t])

  // 首启向导 / 换电脑检测
  useEffect(() => {
    window.pocketai
      .getWizardState()
      .then((r) => {
        if (!r.ok || !r.data) return
        if (!r.data.wizardDone) setWizard('full')
        else if (r.data.machineChanged) setWizard('recheck')
      })
      .catch(reportIpcError('app.getWizardState'))
  }, [setWizard])

  // 上报用户活跃（节流 5s），用于自动锁屏计时
  useEffect(() => {
    let last = 0
    const onActivity = () => {
      const now = Date.now()
      if (now - last > 5000) {
        last = now
        window.pocketai.markActive()
      }
    }
    window.addEventListener('mousemove', onActivity)
    window.addEventListener('keydown', onActivity)
    return () => {
      window.removeEventListener('mousemove', onActivity)
      window.removeEventListener('keydown', onActivity)
    }
  }, [])

  // 应用内全局快捷键中枢（Ctrl+数字切侧栏第 N 个模块 / Ctrl+, 设置 / Ctrl+L 锁屏 / 会话类）
  useGlobalShortcuts()

  const handleModuleChange = useCallback(
    (id: ModuleId) => {
      switchModule(id)
    },
    [switchModule]
  )

  // 允许其他模块通过 window 事件请求切换模块；新代码可直接 useAppStore.getState().switchModule
  // 保留此入口兼容现有调用方。
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ moduleId: ModuleId }>).detail
      if (detail?.moduleId) handleModuleChange(detail.moduleId)
    }
    window.addEventListener(SWITCH_MODULE_EVENT, handler)
    return () => window.removeEventListener(SWITCH_MODULE_EVENT, handler)
  }, [handleModuleChange])

  async function handleUnlock() {
    setLockErr('')
    // §343：`dbEncrypted` 只是一份副本；不知道（还在飞或读失败）时按「可能设过主密码」处理——宁可让用户多输一次，也不空发 undefined 去白吃一发 SEC-10 的失败计数
    const res = await window.pocketai.unlock(!dbEncKnown || dbEncrypted ? lockPwd : undefined)
    if (!res.ok) {
      setLockErr(res.error ?? t('lock.unlockFailed'))
    }
  }

  return (
    <ToastProvider>
      <ReminderListener />
      <BudgetWarningListener />
      <ApprovalAuditListener />
      <McpDefinitionAlertListener />
      <McpCallRateAlertListener />
      <div className="flex h-screen w-screen overflow-hidden">
        <div ref={contentRef} className="flex flex-1 min-w-0 h-full">
          <Sidebar
            active={activeModule}
            onChange={handleModuleChange}
            collapsed={collapsed}
            onToggleCollapse={() => setCollapsed((c) => !c)}
            onOpenReminders={() => setRemindersOpen(true)}
          />
          {/* 侧栏即唯一导航：模块内容区直接顶到窗口顶部（原 36px 标签栏已随标签页系统下线） */}
          <div className="flex flex-col flex-1 min-w-0">
            {/* WCO 生效（Linux）：应用内标题条 = 窗口拖拽区，高度对齐 titleBarOverlay(36px)。
                右上角系统按钮在 overlay 层，点击不落入本条；双击本条 = 最大化/还原（系统行为）。 */}
            {wcoTitlebar && (
              <div
                className="h-9 shrink-0 flex items-center gap-2 px-3 select-none bg-[var(--color-surface)] border-b border-[var(--color-border)]"
                style={{ WebkitAppRegion: 'drag' } as CSSProperties}
              >
                <span className="text-xs font-semibold">墨匣</span>
                <span className="text-xs text-[var(--color-text-muted)]">{t(`sidebar.${activeModule}`)}</span>
              </div>
            )}
            {/* V4-Iter-475：新界面 + 旧主进程时给一条统一提示（对齐时不渲染任何东西，不阻断模块） */}
            <MainProcessHandshakeNotice />
            {(encReadErr || lockReadErr || chatFontUnread || codeCollapseUnread) && (
              <div className="px-3 pt-2 space-y-1">
                {encReadErr && <ShowingDefaultsNotice what={t('enc.dbEnc')} msg={encReadErr} />}
                {lockReadErr && <ShowingDefaultsNotice what={t('enc.lockState')} msg={lockReadErr} />}
                {chatFontUnread && <ShowingDefaultsNotice what={t('ui.fontSize')} msg={chatFontUnread} />}
                {codeCollapseUnread && <ShowingDefaultsNotice what={t('ui.codeCollapse')} msg={codeCollapseUnread} />}
              </div>
            )}
            <Workspace activeModule={activeModule} />
          </div>
        </div>

        {/* 锁屏只隐藏、不卸载：审批队列存在组件 state 里，卸载会丢掉主进程发出的 pending 请求，
            解锁后无人应答只能等 5 分钟超时自动拒绝。 */}
        <div className={locked ? 'hidden' : undefined}>
          <ToolApprovalDialog />
        </div>

        {/* 待发提醒中心（⏰ 入口在 Sidebar） */}
        {!locked && remindersOpen && (
          <Suspense fallback={null}>
            <RemindersModal onClose={() => setRemindersOpen(false)} />
          </Suspense>
        )}

        {/* 全局命令面板（Ctrl/⌘+P；锁屏不挂载，中枢亦拦截快捷键） */}
        {!locked && (
          <Suspense fallback={null}>
            <CommandPalette />
          </Suspense>
        )}

        {/* 应用内划词浮条（选区助手；锁屏不挂载，杜绝敏感内容外泄） */}
        {!locked && <SelectionToolbar />}

        {!locked && wizard && (
          <Suspense fallback={null}>
            <FirstRunWizard variant={wizard} onClose={() => setWizard(null)} />
          </Suspense>
        )}

        {locked && (
          <Suspense fallback={null}>
            <LockOverlay
              encKnown={dbEncKnown}
              encPending={dbEncPending}
              encErr={encReadErr}
              dbEncrypted={dbEncrypted}
              pwd={lockPwd}
              onPwdChange={setLockPwd}
              error={lockErr}
              onUnlock={handleUnlock}
            />
          </Suspense>
        )}
      </div>
    </ToastProvider>
  )
}

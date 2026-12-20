// U-12⑤ 冷启动打点：本 import 必须保持在首位——T0 早于 App 等大模块求值，
// 第一个 mark 的差值才包含渲染 bundle 的模块求值耗时
import { markRendererBoot } from './utils/boot-perf'
import React, { Suspense, lazy } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
// PopupApp / DetachedApp 通过 hash 分流（#/popup、#/detached），
// 绝大多数用户走不到这两个入口。改成 lazy 让它们作为独立 chunk 按需加载，
// 主包只保留 App（主窗口）+ I18nProvider + ErrorBoundary 这个核心壳。
const PopupApp = lazy(() => import('./popup/PopupApp').then((m) => ({ default: m.PopupApp })))
const DetachedApp = lazy(() => import('./detached/DetachedApp').then((m) => ({ default: m.DetachedApp })))
import type { ModuleId } from './components/Sidebar'
import { DETACHABLE_MODULE_IDS } from '../../shared/types'
import { I18nProvider, preloadInitialLang, useI18n } from './i18n'
import { ToastProvider } from './components/ToastProvider'
import { AppErrorBoundary } from './components/AppErrorBoundary'
import { loadAndApplyChatFontSize } from './chat-font'
import { loadCodeCollapseLines } from './code-collapse'
import { loadCodeBlockStates } from './code-block-state'
import { backfillThemeIfUnset } from './theme-boot'
import {
  parseModuleDeepLink,
  resolveAgentDeepLinkTarget,
  resolveDetachedModuleId,
  setBootDeepLinkTarget
} from './utils/deep-link'
import './styles.css'

// 快捷浮窗与主窗口共用 index.html，用 hash 区分（#/popup），避免新增构建入口
const isPopup = window.location.hash.startsWith('#/popup')

// 独立窗口（从侧栏右键弹出）：#/detached?module=xxx，同样共用 index.html 入口。
// 白名单外的参数（含批次 2 摘掉 agent 之后的旧链接）回退成对话窗口，不再把整窗主界面
// 塞进分体窗口——见 utils/deep-link 的口径说明。
const detachedModule: ModuleId | null = resolveDetachedModuleId(
  window.location.hash,
  DETACHABLE_MODULE_IDS
) as ModuleId | null
const isDetached = detachedModule !== null

// 安全桥（preload → contextBridge）整块没注入时，任何 `window.pocketai.*` 都是一发
// "Cannot read properties of undefined"；交给根错误边界只会得到一行难以归因的 TypeError。
// 在挂载前先认这一种环境异常，给一屏说得清"是这个窗口没加载到 preload"的提示。
const bridgeMissing = typeof window.pocketai === 'undefined'

// ErrorBoundary 的场景级稳定 key：区分主窗口 / 分体窗口 / 快捷浮窗 / preload 缺失等入口。
// 不同入口的 ErrorBoundary 天然隔离，避免 A 入口残留的白屏状态被带到 B 入口。
const boundaryResetKey = bridgeMissing
  ? 'bridge-missing'
  : isPopup
    ? 'popup'
    : isDetached
      ? `detached-${detachedModule}`
      : 'main'

function BridgeMissingScreen(): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="flex h-full w-full items-center justify-center p-6">
      <div className="max-w-md text-center space-y-3">
        <div className="text-sm font-semibold text-[var(--color-text)]">{t('bridge.missing.title')}</div>
        <div className="text-xs text-[var(--color-text-muted)] leading-relaxed">{t('bridge.missing.hint')}</div>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="text-xs px-3 py-1.5 rounded border border-[var(--color-border)] hover:bg-[var(--color-hover-overlay)]"
        >
          {t('bridge.missing.reload')}
        </button>
      </div>
    </div>
  )
}

// 标签页系统已下线（V4-Iter-112：标签从不携带实例状态，导航只剩侧栏），
// 清掉它遗留在 localStorage 的布局键，不给后续版本留孤儿数据
localStorage.removeItem('pocketai.tabs.v1')

// U-12⑤：模块求值完成（含 App 等全部 import）。此后到 react-submitted 的差值 = boot() + React render 提交
markRendererBoot('renderer:module-loaded')

// 先应用聊天字号档位，再渲染（异步，可能有极短暂闪烁）
loadAndApplyChatFontSize()
loadCodeCollapseLines()
loadCodeBlockStates()

function renderApp(): void {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <I18nProvider>
        {/* 根错误边界（V4-Iter-146）：本仓此前没有任何边界，任何一个组件 render 抛错都会让
            React 把整棵 root 卸载 ⇒ 全站白屏（144 的自测就这么撞到过一次）。
            刻意放在 I18nProvider **里面**：兜底屏的文案要走四语字典。代价是 i18n 自身崩了兜不住，
            这条取舍写进台账，不假装全覆盖。 */}
        <AppErrorBoundary resetKey={boundaryResetKey}>
          {bridgeMissing ? (
            <BridgeMissingScreen />
          ) : isPopup ? (
            <ToastProvider>
              <Suspense fallback={null}>
                <PopupApp />
              </Suspense>
            </ToastProvider>
          ) : isDetached ? (
            <Suspense fallback={null}>
              <DetachedApp moduleId={detachedModule!} />
            </Suspense>
          ) : (
            <App />
          )}
        </AppErrorBoundary>
      </I18nProvider>
    </React.StrictMode>
  )
}

/**
 * P4 批次 0：主窗口深链 `module=agent`。
 * 解析放在渲染入口（与 popup/detached 的 hash 分流同一层），本函数只做一次「解析 → 找目标」，
 * 真正的跳转交给 App 挂载后调用 `requestOpenConversation`（那时对话壳的事件订阅已就位）。
 * 任何失败都不阻断启动：读不到就按普通启动落到对话页。
 */
async function boot(): Promise<void> {
  // 启动提速：字典预载不再挡首帧，提前发起后由 I18nProvider 加载完成时补一次渲染。
  // 非 zh 用户可能看到一帧 zh 兜底，但最多省掉原来 150ms 的等待上限。
  void preloadInitialLang()
  if (!bridgeMissing && !isPopup && !isDetached) {
    // A-3 回填：KV 无值时把当前生效主题写一次，让下次启动建窗就用对底色（失败只记日志）
    void backfillThemeIfUnset()
    const link = parseModuleDeepLink(window.location.search, window.location.hash)
    if (link) {
      const target = await resolveAgentDeepLinkTarget(() =>
        window.pocketai.listConversations(undefined, true)
      )
      if (target) setBootDeepLinkTarget(target)
    }
  }
  renderApp()
  // React 18 createRoot 的 render() 同步返回（首帧提交可能在后续帧完成），
  // 此处差值 = boot() 的深链解析 + 组件树构造耗时；真实首帧由主进程 ready-to-show 打点
  markRendererBoot('renderer:react-submitted')
}

void boot()


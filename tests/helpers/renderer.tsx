// 渲染层用例共用底座：window.pocketai 桩 + i18n Provider + 自动卸载
//
// 桩的关键取向：**未预置的 IPC 一律当场抛错**，而不是回一个 resolve(undefined) 的
// Promise。组件调到我没 mock 的通道时，静默 undefined 会让用例"绿着"验证一段空行为；
// 抛错则立刻暴露（调用仍会被记录，报错信息里能看到是哪个通道）。
import { afterEach } from 'vitest'
import React from 'react'
import { cleanup, render } from '@testing-library/react'
import { I18nProvider } from '../../src/renderer/src/i18n'
import { ToastProvider } from '../../src/renderer/src/components/ToastProvider'
import type { AgentToolConfigs } from '../../src/renderer/src/modules/chat/useAgentToolConfigs'

/**
 * 桩的入参故意放宽成 `any[]`：每条真实通道有自己的入参类型，而 `(...args: unknown[]) => unknown`
 * 会因参数逆变把 `(patch: Record<string, unknown>) => …` 这类实现全判成不兼容（V4-Iter-178 现查出 32 处）。
 * **返回值仍锁 `unknown`**——桩返回什么，调用方必须自己判形状（`hasIpcFailed` 那族断言就靠这个）。
 */
type Impl = (...args: any[]) => unknown

const state = {
  impls: new Map<string, Impl>(),
  calls: [] as Array<{ fn: string; args: unknown[] }>
}

function buildStub(): Record<string, unknown> {
  return new Proxy({} as Record<string, unknown>, {
    get: (_target, prop) => {
      if (typeof prop !== 'string') return undefined
      // Promise 相关探测（await / .then）不该记成一次 IPC 调用
      if (prop === 'then' || prop === 'catch' || prop === '__esModule') return undefined
      return (...args: unknown[]) => {
        state.calls.push({ fn: prop, args })
        const impl = state.impls.get(prop)
        if (!impl) throw new Error(`未预置的 IPC 通道：window.pocketai.${prop}（用例里补上 mock，别让它静默返回 undefined）`)
        const out = impl(...args)
        // 订阅类通道（如 onPythonEnvEvent）同步返回**卸载函数**，包装成 Promise 会让
        // React 把 Promise 当 cleanup 调用而报错 ⇒ 函数原样放行
        if (typeof out === 'function') return out
        // 真实 preload 走 ipcRenderer.invoke，永远返回 Promise；
        // 用例里常图省事写 `() => []`，而组件直接 .then() 就炸 ⇒ 这里统一包一层
        return out instanceof Promise ? out : Promise.resolve(out)
      }
    },
    has: () => true
  })
}

/** 安装 window.pocketai 桩；impls 里给了实现的通道按实现返回，其余通道被调用即抛错 */
export function stubPocketai(impls: Record<string, Impl> = {}): void {
  state.impls = new Map(Object.entries(impls))
  // i18n Provider 挂载时会同步调这个通道（真实代码里是可选链 + catch），默认给个空实现
  if (!state.impls.has('setAppLanguage')) state.impls.set('setAppLanguage', () => Promise.resolve())
  // §436：订阅类通道（useStreamSession 挂载即订阅）默认给一个"空退订函数"——
  // 它是 mount 的固定副作用，不是用例要断言的业务调用；不给会被 buildStub 当成漏 mock 直接抛（§266）。
  if (!state.impls.has('onAgentStep')) state.impls.set('onAgentStep', () => () => {})
  if (!state.impls.has('onAgentChunk')) state.impls.set('onAgentChunk', () => () => {})
  if (!state.impls.has('onAgentDone')) state.impls.set('onAgentDone', () => () => {})
  if (!state.impls.has('onAgentError')) state.impls.set('onAgentError', () => () => {})
  // P0-4b：设置页挂载即读的第二份判定表（和 listDelegateCapabilities 一样是 mount 固定副作用）。
  // 默认空表：挂 ProviderSettings 的旧用例主体不是工具判定，不该因为多一读就全红；
  // 专门判这条读的用例必须自己覆盖这个键（覆盖后才验证得到失败面）。
  // 知识库详情挂载即读文件夹来源（v97）；没有来源的库是常态，默认空清单，
  // 专门断言来源面板的用例自己覆盖这个键。
  if (!state.impls.has('listKbSources')) state.impls.set('listKbSources', () => [])
  // 路线④深化：知识库表单挂载即读隐私开关（决定是否提示「云端 embedding 会被拒绝」）。
  // 默认返回关闭——旧用例主体不是这条提示，不该因为多一读就全红；专门断言的用例自己覆盖。
  if (!state.impls.has('getUsageBudget')) {
    state.impls.set('getUsageBudget', () => ({ routePrivacyLocalEnabled: false }))
  }
  // 导入进度是「busy 期间」的被动轮询（重建/导入用例会触发）；默认空快照，
  // 专门断言进度条的用例自己覆盖这个键。
  if (!state.impls.has('getKbIngestStatus')) {
    state.impls.set('getKbIngestStatus', () => ({
      queue: { pending: 0, active: 0, succeeded: 0, failed: 0, retries: 0, updatedAt: 0 },
      docs: []
    }))
  }
  if (!state.impls.has('listToolCapabilities')) state.impls.set('listToolCapabilities', () => [])
  // PERF-04：首屏满页后滚到顶会触发「加载更早」；默认空一页避免挂载用例因漏 mock 炸掉，
  // 专门断言分页的用例自行覆盖该键。
  if (!state.impls.has('listMessagePage')) state.impls.set('listMessagePage', () => ({ messages: [], hasMore: false }))
  // Iter-64 置顶独立通道：消息加载会顺带读置顶列表、拖拽排序写回；默认空列表/成功，
  // 专门断言置顶横幅/排序的用例自行覆盖这两个键。
  if (!state.impls.has('listPinnedMessages')) state.impls.set('listPinnedMessages', () => [])
  if (!state.impls.has('reorderPinnedMessages')) state.impls.set('reorderPinnedMessages', () => ({ ok: true }))
  // 检索日志：检索测试面板挂载即读最近记录；默认空列表/清空成功，专门断言者自行覆盖。
  if (!state.impls.has('listRetrievalLogs')) state.impls.set('listRetrievalLogs', () => ({ ok: true, logs: [] }))
  if (!state.impls.has('clearRetrievalLogs')) state.impls.set('clearRetrievalLogs', () => ({ ok: true, removed: 0 }))
  // 提醒中心历史分页缺省从既有 listReminders('history') 派生，旧用例只桩旧通道也能继续跑；
  // 专门断言分页/筛选的用例自己覆盖 listReminderHistory。
  if (!state.impls.has('listReminderHistory')) {
    state.impls.set('listReminderHistory', async (query?: { status?: string; limit?: number; offset?: number }) => {
      const limit = query?.limit ?? 20
      const offset = query?.offset ?? 0
      const listImpl = state.impls.get('listReminders')
      const raw = listImpl ? await listImpl('history') : []
      const all = (Array.isArray(raw) ? raw : []) as Array<{ status?: string }>
      const filtered = query?.status ? all.filter((r) => r.status === query.status) : all
      const items = filtered.slice(offset, offset + limit)
      return { items, hasMore: offset + items.length < filtered.length, offset, limit }
    })
  }
  if (!state.impls.has('deleteReminderHistory')) state.impls.set('deleteReminderHistory', () => ({ ok: true }))
  // 代码块展开态记忆：Markdown 代码块切换时写主进程、启动时读一次。默认空表/成功，
  // 专门断言记忆的用例自行覆盖这两个键。
  if (!state.impls.has('getCodeBlockStates')) state.impls.set('getCodeBlockStates', () => ({ ok: true, data: {} }))
  if (!state.impls.has('setCodeBlockState')) state.impls.set('setCodeBlockState', () => ({ ok: true }))
  // v78：模型级「关闭思考」清单是模型附加菜单挂载即读的固定副作用；默认空清单，
  // 专门断言这条读的用例自己覆盖该键（覆盖后才验证得到"已关闭"那一面）。
  if (!state.impls.has('getAgentThinkingDisabled')) state.impls.set('getAgentThinkingDisabled', () => [])
  // v78：MCP 面板挂载即订阅 OAuth 状态、并读一次 OAuth 视图——它们是 mount 的固定副作用，
  // 与 §436 的订阅类通道同口径给空默认；专门断言 OAuth 面的用例自己覆盖这两个键。
  if (!state.impls.has('onMcpOauthStatus')) state.impls.set('onMcpOauthStatus', () => () => { /* 订阅卸载 */ })
  if (!state.impls.has('listMcpOauthViews')) state.impls.set('listMcpOauthViews', () => ({ ok: true, views: [] }))
  // Ollama 面板挂载即读 keep_alive（模型驻留配置）——与 mirror 一样是 mount 固定副作用；
  // 专门断言这一格的用例自己覆盖该键。
  if (!state.impls.has('getOllamaKeepAlive')) state.impls.set('getOllamaKeepAlive', () => ({ ok: true, keepAlive: '' }))
  // Jev 语义审核配置与 keep_alive 同属挂载即读的固定副作用；默认关闭，专门断言者自行覆盖。
  if (!state.impls.has('getJevReviewPrefs')) state.impls.set('getJevReviewPrefs', () => ({ enabled: false, model: 'tev1:0.8b', threshold: 0.7 }))
  // 模型策略：Composer「+」菜单打开即读 model_strategy——挂载固定副作用，默认线上模型；
  // 专门断言策略的用例自行覆盖该键。
  if (!state.impls.has('getAppConfig')) state.impls.set('getAppConfig', () => 'cloudOnly')
  // 编辑后自动验证缺省关，AppearancePanel 挂载即读
  if (!state.impls.has('getPostEditValidation')) state.impls.set('getPostEditValidation', () => ({ ok: true, data: { enabled: false } }))
  // U-07：精简提示词缺省关，McpPanel 挂载即读；专门断言者自行覆盖
  if (!state.impls.has('getAgentCompactPrompt')) state.impls.set('getAgentCompactPrompt', () => ({ ok: true, data: { enabled: false } }))
  // U-07 第三步：工具目录模式缺省关，McpPanel 挂载即读；专门断言者自行覆盖
  if (!state.impls.has('getAgentToolCatalog')) state.impls.set('getAgentToolCatalog', () => ({ ok: true, data: { enabled: false } }))
  // per-run 工具授权开关缺省关，AppearancePanel 挂载即读；专门断言者自行覆盖
  if (!state.impls.has('getPerRunToolGrant')) state.impls.set('getPerRunToolGrant', () => ({ ok: true, data: { enabled: false } }))
  // 出网策略面板挂载即读；默认关闭，专门断言策略的用例自行覆盖。
  if (!state.impls.has('getOutboundPolicy')) state.impls.set('getOutboundPolicy', () => ({ enabled: false, allowedHosts: [] }))
  if (!state.impls.has('setOutboundPolicy')) state.impls.set('setOutboundPolicy', (p: unknown) => p)
  const g = globalThis as unknown as { window: { pocketai: unknown } }
  g.window.pocketai = buildStub()
}

/** 已发生的 IPC 调用（按顺序），用于断言「确认前不该有写操作」这类时序不变量 */
export function pocketaiCalls(): Array<{ fn: string; args: unknown[] }> {
  return state.calls
}

export function calledFns(): string[] {
  return state.calls.map((c) => c.fn)
}

/** 渲染层通用 Provider 组合（i18n + Toast）：组件挂载和 renderHook 的 wrapper 都用它 */
export function HookProviders({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <I18nProvider>
      <ToastProvider>{children}</ToastProvider>
    </I18nProvider>
  )
}

/** 包上渲染层通用 Provider（i18n + Toast）后渲染；组件挂在 Modal/遮罩里也能查到 */
export function mountWithProviders(ui: React.ReactElement): ReturnType<typeof render> {
  return render(<HookProviders>{ui}</HookProviders>)
}

/**
 * §399②b：输入框那颗「+」整份收着 `useAgentToolConfigs` 的返回值，凡挂 `AgentComposer` 的用例都要给一份。
 * 默认＝四发都读到、三个开关都关着（＝没有任何一句「读不到」，那颗徽标不转色）；
 * 要演坏消息的用例按 `over` 覆盖对应那一格。
 */
export function agentToolsStub(over: Partial<AgentToolConfigs> = {}): AgentToolConfigs {
  return {
    workspaceDir: '',
    shellConfig: { enabled: false, policy: 'confirm' },
    calConfig: { enabled: false, paths: [] },
    wsConfig: {
      enabled: false,
      provider: 'tavily',
      apiKey: '',
      hasKey: false,
      searxngBaseUrl: '',
      searxngAllowPrivate: false,
      depth: 'quick'
    },
    wsKeyDraft: '',
    wsUrlDraft: '',
    toolUnread: { workspace: null, shell: null, webSearch: null, calendar: null },
    setWsKeyDraft: () => { /* 那颗凭据框自己的行为由 §340 那族用例判 */ },
    setWsUrlDraft: () => { /* 同上：SearXNG 地址草稿 */ },
    pickWorkspace: async () => { /* 同上：拉起本机对话框那一发在 CI 里只能数被调次数 */ },
    retryWorkspace: () => { /* 同上 */ },
    patchShellConfig: async () => { /* 同上 */ },
    patchWsConfig: async () => { /* 同上 */ },
    // SEC-16-09：patchCalConfig 返回保存后的回读配置（null=失败）；桩只保形状，不演业务
    patchCalConfig: async () => null,
    addIcs: async () => { /* 同上 */ },
    ...over
  }
}

afterEach(() => {
  cleanup()
  state.calls = []
  state.impls = new Map()
})

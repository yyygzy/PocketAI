// preload IPC bridge：Agent 与 capability
import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { DelegateCapabilityView, DelegateFailure, DelegateProbeResult } from '../../shared/delegate-capability'
import type { ToolCapabilityEntry, ToolCapabilityView, ToolProbeResult } from '../../shared/tool-capability'
import type { AgentStepEvent, AgentChunkEvent, AgentDoneEvent, AgentSuggestionsEvent, AgentErrorEvent, AgentRunStats, AgentSessionStats, AgentTraceRecord, AgentRunIndexEntry, DryRunReplayResult, ShellConfig, WebSearchConfig, CalendarConfig, IcsFilePickResult, CalendarConfigPatch } from '../../shared/types'

export function createAgentApi(IPC: typeof import('../../shared/types').IPC) {
  return {
    // ---------- Work Agent ----------
    // §265：同 abortChat——类型不许再说"不会失败"（这一发的结果过去连 `.catch` 都没有，界面已经替它说"已停"）
    abortAgent: (requestId: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.AGENT_ABORT, requestId),
    // 运行中插队（V4-Iter-238）：ok:false 表示这轮运行已经收不到（结束/不是主干），
    // 界面据此把消息退回队列而不是当成"发出去了"
    interjectAgent: (payload: {
      requestId: string
      clientRef: string
      text: string
    }): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.AGENT_INTERJECT, payload),
    getAgentWorkspaceDir: (): Promise<string> =>
      ipcRenderer.invoke(IPC.AGENT_GET_WORKSPACE_DIR),
    pickAgentWorkspaceDir: (): Promise<string> =>
      ipcRenderer.invoke(IPC.AGENT_PICK_WORKSPACE_DIR),
    getShellConfig: (): Promise<ShellConfig> =>
      ipcRenderer.invoke(IPC.AGENT_GET_SHELL_CONFIG),
    setShellConfig: (patch: Partial<ShellConfig>): Promise<ShellConfig> =>
      ipcRenderer.invoke(IPC.AGENT_SET_SHELL_CONFIG, patch),

    // ---------- 联网搜索配置（web.search；Key 明文不出主进程） ----------
    getWebSearchConfig: (): Promise<WebSearchConfig> =>
      ipcRenderer.invoke(IPC.AGENT_GET_WEBSEARCH_CONFIG),
    setWebSearchConfig: (
      patch: Partial<
        Pick<
          WebSearchConfig,
          'enabled' | 'provider' | 'apiKey' | 'searxngBaseUrl' | 'searxngAllowPrivate' | 'depth'
        >
      >
    ): Promise<WebSearchConfig> => ipcRenderer.invoke(IPC.AGENT_SET_WEBSEARCH_CONFIG, patch),

    // ---------- 本地日历配置（calendar.read） ----------
    getCalendarConfig: (): Promise<CalendarConfig> =>
      ipcRenderer.invoke(IPC.AGENT_GET_CALENDAR_CONFIG),
    // SEC-16-09：paths 收 path token（pickIcsFile 签发），removePaths 收回读的绝对路径
    setCalendarConfig: (patch: CalendarConfigPatch): Promise<CalendarConfig> =>
      ipcRenderer.invoke(IPC.AGENT_SET_CALENDAR_CONFIG, patch),
    // SEC-16-09：绝对路径不出主进程，只回一次性 token + 文件名
    pickIcsFile: (): Promise<IcsFilePickResult> =>
      ipcRenderer.invoke(IPC.AGENT_PICK_ICS_FILE),
    /** 会话最近一次 Agent 运行统计（步数/耗时/token）；无记录返回 null */
    getLatestRunStats: (conversationId: string): Promise<AgentRunStats | null> =>
      ipcRenderer.invoke(IPC.AGENT_GET_LATEST_RUN_STATS, conversationId),
    /**
     * §398：**按这一次运行**（requestId）取统计，与上面那发的问法不同——它不会顺着会话退到上一轮。
     * 零行时回的是三个 0（那是"这一轮账本里就是没步"这个真值），不是 null；库读不出来才回失败对象。
     */
    getRunStats: (requestId: string): Promise<AgentRunStats | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.AGENT_GET_RUN_STATS, requestId),
    /** 会话最近一次 Agent 运行分步明细（step_index 升序）；无记录返回空数组 */
    getLatestRunTraces: (conversationId: string): Promise<AgentTraceRecord[]> =>
      ipcRenderer.invoke(IPC.AGENT_GET_LATEST_RUN_TRACES, conversationId),
    /**
     * §398：**按这一次运行**（requestId）取分步明细，与 `getRunStats` 同一颗身份、同一个问法。
     * 本轮零行时回空数组＝"这一轮确实没有步"（与统计那格的三个 0 自洽），不是"读不到"。
     */
    getRunTraces: (requestId: string): Promise<AgentTraceRecord[] | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.AGENT_GET_RUN_TRACES, requestId),
    /** P0-5 dry-run 回放：只读账本重建，不做任何真实执行；返回报告与前后全等判据 */
    replayTraceDryRun: (requestId: string): Promise<DryRunReplayResult | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.AGENT_REPLAY_DRY_RUN, requestId),
    /** 会话级累计统计（跨全部运行：运行次数/总耗时/总 token）；无记录返回 null */
    getSessionStats: (conversationId: string): Promise<AgentSessionStats | null> =>
      ipcRenderer.invoke(IPC.AGENT_GET_SESSION_STATS, conversationId),
    /**
     * P2：会话全部 run 的索引（只读，按 request_id 聚合）。对话页用它把「本轮记录」挂到对应轮次；
     * 失败分支是 `{ok:false}` 信封（读取失败 ≠ 没有运行）。
     */
    listAgentRuns: (conversationId: string): Promise<AgentRunIndexEntry[] | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.AGENT_LIST_RUNS, conversationId),
    /** 被点名「走文本协议」的模型清单（元素形如 `providerId::model`） */
    getAgentTextProtocol: (): Promise<string[]> =>
      ipcRenderer.invoke(IPC.AGENT_GET_TEXT_PROTOCOL),
    /** 开/关某台模型的文本协议；返回最新清单（以库里为准，调用方不做乐观更新） */
    setAgentTextProtocol: (providerId: string, model: string, on: boolean): Promise<string[]> =>
      ipcRenderer.invoke(IPC.AGENT_SET_TEXT_PROTOCOL, { providerId, model, on }),
    /** 被显式关闭思考模式的模型清单（元素形如 `providerId::model`） */
    getAgentThinkingDisabled: (): Promise<string[]> =>
      ipcRenderer.invoke(IPC.AGENT_GET_THINKING_DISABLED),
    /** 开/关某台模型的思考模式；返回最新清单（以库里为准，调用方不做乐观更新） */
    setAgentThinkingDisabled: (providerId: string, model: string, on: boolean): Promise<string[]> =>
      ipcRenderer.invoke(IPC.AGENT_SET_THINKING_DISABLED, { providerId, model, on }),
    /** 工具面装载模式：grouped=按需装载（默认）/ full=与治理前一致（全局单键） */
    getAgentToolSurface: (): Promise<'grouped' | 'full'> =>
      ipcRenderer.invoke(IPC.AGENT_GET_TOOL_SURFACE),
    /** 切换工具面装载模式；返回库里回读的值（调用方不做乐观更新） */
    setAgentToolSurface: (mode: 'grouped' | 'full'): Promise<'grouped' | 'full'> =>
      ipcRenderer.invoke(IPC.AGENT_SET_TOOL_SURFACE, { mode }),
    /** U-07：精简系统提示词开关（默认关；仅在 grouped 面生效），读取失败由界面上屏 */
    getAgentCompactPrompt: (): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
      ipcRenderer.invoke(IPC.AGENT_GET_COMPACT_PROMPT),
    setAgentCompactPrompt: (enabled: boolean): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
      ipcRenderer.invoke(IPC.AGENT_SET_COMPACT_PROMPT, enabled),
    /** U-07 第三步：工具目录模式开关（默认关；仅 grouped 面生效） */
    getAgentToolCatalog: (): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
      ipcRenderer.invoke(IPC.AGENT_GET_TOOL_CATALOG),
    setAgentToolCatalog: (enabled: boolean): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
      ipcRenderer.invoke(IPC.AGENT_SET_TOOL_CATALOG, enabled),
    /** §234：每台模型声明的上下文窗口（键 `providerId::model`，值为 token 数）。失败分支是 {ok:false} */
    getModelContextWindows: (): Promise<Record<string, number> | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.AGENT_GET_MODEL_WINDOWS),
    /** §234：设/清一台模型的上下文窗口（tokens=null 为清除）；回传最新表＋拒绝码，调用方不做乐观更新 */
    setModelContextWindow: (
      providerId: string,
      model: string,
      tokens: number | null
    ): Promise<{ windows: Record<string, number>; rejected?: string } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.AGENT_SET_MODEL_WINDOW, { providerId, model, tokens }),
    // §237：每台模型的备用 target（`providerId::model` → 一台）。表里没有的那台＝没设过＝一句都不换。
    getFallbackTargets: (): Promise<
      Record<string, { providerId: string; model: string }> | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.AGENT_GET_FALLBACKS),
    /** 设/清某台模型的备用（target=null 为清除）；回传最新表＋拒绝码，调用方不做乐观更新 */
    setFallbackTarget: (
      providerId: string,
      model: string,
      target: { providerId: string; model: string } | null
    ): Promise<
      | { targets: Record<string, { providerId: string; model: string }>; rejected?: string }
      | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.AGENT_SET_FALLBACK, { providerId, model, target }),
    /** Jev 语义审核增强配置（默认关）；失败回 {ok:false} 由界面上屏 */
    getJevReviewPrefs: (): Promise<{
      enabled: boolean; model: string; threshold: number
    } | { ok: false; error: string }> => ipcRenderer.invoke(IPC.AGENT_GET_JEV_REVIEW),
    setJevReviewPrefs: (patch: { enabled?: boolean; model?: string; threshold?: number }): Promise<{
      ok: boolean; data?: { enabled: boolean; model: string; threshold: number }; error?: string
    }> => ipcRenderer.invoke(IPC.AGENT_SET_JEV_REVIEW, patch),
    /** 编辑后自动验证（缺省关）；读取失败由界面上屏 */
    getPostEditValidation: (): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
      ipcRenderer.invoke(IPC.AGENT_GET_POST_EDIT_VALIDATION),
    setPostEditValidation: (enabled: boolean): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
      ipcRenderer.invoke(IPC.AGENT_SET_POST_EDIT_VALIDATION, enabled),
    /** per-run 工具授权通道开关（缺省关）；读取失败由界面上屏 */
    getPerRunToolGrant: (): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
      ipcRenderer.invoke(IPC.AGENT_GET_PER_RUN_TOOL_GRANT),
    setPerRunToolGrant: (enabled: boolean): Promise<{ ok: boolean; data?: { enabled: boolean }; error?: string }> =>
      ipcRenderer.invoke(IPC.AGENT_SET_PER_RUN_TOOL_GRANT, enabled),
    /** 已判出的"这台模型当得了管控者吗"清单（带 stale：本地镜像换了就该重探） */
    listDelegateCapabilities: (): Promise<DelegateCapabilityView[]> =>
      ipcRenderer.invoke(IPC.AGENT_LIST_DELEGATE_CAPS),
    /** §246 停止正在跑的那一发；`stopped:false` = 这一台此刻没在探（没什么可停） */
    abortDelegateProbe: (
      providerId: string,
      model: string
    ): Promise<{ stopped: boolean } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.AGENT_ABORT_DELEGATE_PROBE, { providerId, model }),
    /** 对一台模型跑一次委派探针（默认 3 发真请求，走原生 tools 路径）；失败原因在 error 里 */
    probeDelegateCapability: (providerId: string, model: string): Promise<DelegateProbeResult> =>
      ipcRenderer.invoke(IPC.AGENT_PROBE_DELEGATE_CAP, { providerId, model }),
    /** 决策③：点名允许/取消某台模型做顺序委派。前置条件在主进程判，拒绝**只回码**（152），句子由界面按语言拼 */
    setAgentDelegateEnabled: (
      providerId: string,
      model: string,
      on: boolean
    ): Promise<{ ok: boolean; error: DelegateFailure | string | null; models: string[] }> =>
      ipcRenderer.invoke(IPC.AGENT_SET_DELEGATE_ENABLED, { providerId, model, on }),
    /** P0-4b：已判出的"这台模型会不会调工具"清单（带 stale：本地镜像换了就该重测） */
    listToolCapabilities: (): Promise<ToolCapabilityView[]> =>
      ipcRenderer.invoke(IPC.AGENT_LIST_TOOL_CAPS),
    /** P0-4b：对一台模型跑一次工具调用探针（3 发真请求，计入你的额度）；失败原因在 error 里 */
    probeToolCapability: (providerId: string, model: string): Promise<ToolProbeResult> =>
      ipcRenderer.invoke(IPC.AGENT_PROBE_TOOL_CAP, { providerId, model }),
    /** P0-4b：停止正在跑的那一发工具探针；`stopped:false` = 这一台此刻没在探 */
    abortToolProbe: (
      providerId: string,
      model: string
    ): Promise<{ stopped: boolean } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.AGENT_ABORT_TOOL_PROBE, { providerId, model }),
    /** P0-4b：跳过自动检测（写 unknown/user_skipped，之后不再自动重复问；仍可在设置页手动测） */
    skipToolProbe: (providerId: string, model: string): Promise<ToolCapabilityEntry> =>
      ipcRenderer.invoke(IPC.AGENT_SKIP_TOOL_PROBE, { providerId, model }),
    /**
     * §231「还原到写入前」：一条写操作一次机会，快照用过即废。
     * 类型带失败分支（与 205 那一族同口径）——写成 `Promise<{path: string}>` 就等于让界面以为它不会失败。
     */
    restoreFileWrite: (
      snapshotId: string
    ): Promise<
      { ok: true; path: string; bytes: number; removed: boolean } | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.AGENT_RESTORE_FILE_WRITE, snapshotId),
    /**
     * P0-5 第三批：批量判「本机还有没有这几份快照」。
     * 只回存在的 id；调用方在消息列表变化时合并成一次，不按每条消息各查一次。
     */
    snapshotsExist: (snapshotIds: string[]): Promise<{ existing: string[] } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.AGENT_SNAPSHOTS_EXIST, snapshotIds),
    /**
     * §437「本轮文件变更」：本机尚未还原的 fs.write / fs.apply_patch 快照元数据（不含内容）。
     */
    listFileChanges: (): Promise<
      | { changes: Array<{ id: string; path: string; createdAt: number; prevExists: boolean; bytes: number }> }
      | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.AGENT_LIST_FILE_CHANGES),
    /**
     * §437 一键回滚：按一批快照 id 倒序还原；单笔失败不中断，成功/失败分开回。
     */
    restoreFileChanges: (
      snapshotIds: string[]
    ): Promise<
      | {
          ok: true
          restored: Array<{ id: string; ok: true; result: { path: string; bytes: number; removed: boolean } }>
          failed: Array<{ id: string; ok: false; error: string }>
        }
      | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.AGENT_RESTORE_FILE_CHANGES, snapshotIds),

    // ---------- 侧栏模块顺序与固定 ----------
    getSidebarOrder: (): Promise<{ ok: boolean; data?: import('../../shared/types').SidebarModuleId[]; error?: string }> =>
      ipcRenderer.invoke(IPC.SIDEBAR_GET_ORDER),
    setSidebarOrder: (
      order: import('../../shared/types').SidebarModuleId[]
    ): Promise<{ ok: boolean; data?: import('../../shared/types').SidebarModuleId[]; error?: string }> =>
      ipcRenderer.invoke(IPC.SIDEBAR_SET_ORDER, order),
    getSidebarPinned: (): Promise<{ ok: boolean; data?: import('../../shared/types').SidebarModuleId[]; error?: string }> =>
      ipcRenderer.invoke(IPC.SIDEBAR_GET_PINNED),
    setSidebarPinned: (
      list: import('../../shared/types').SidebarModuleId[]
    ): Promise<{ ok: boolean; data?: import('../../shared/types').SidebarModuleId[]; error?: string }> =>
      ipcRenderer.invoke(IPC.SIDEBAR_SET_PINNED, list),
    onPopupPayload: (handler: (e: import('../../shared/types').PopupPayload) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: import('../../shared/types').PopupPayload) =>
        handler(data)
      ipcRenderer.on(IPC.POPUP_PAYLOAD_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.POPUP_PAYLOAD_EVENT, listener)
    },

    onAgentStep: (handler: (e: AgentStepEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: AgentStepEvent) => handler(data)
      ipcRenderer.on(IPC.AGENT_STEP_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.AGENT_STEP_EVENT, listener)
    },
    onAgentChunk: (
      handler: (e: AgentChunkEvent) => void
    ): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: AgentChunkEvent) => handler(data)
      ipcRenderer.on(IPC.AGENT_CHUNK_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.AGENT_CHUNK_EVENT, listener)
    },
    onAgentDone: (handler: (e: AgentDoneEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: AgentDoneEvent) => handler(data)
      ipcRenderer.on(IPC.AGENT_DONE_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.AGENT_DONE_EVENT, listener)
    },
    onAgentSuggestions: (handler: (e: AgentSuggestionsEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: AgentSuggestionsEvent) => handler(data)
      ipcRenderer.on(IPC.AGENT_SUGGESTIONS_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.AGENT_SUGGESTIONS_EVENT, listener)
    },
    onAgentError: (handler: (e: AgentErrorEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: AgentErrorEvent) => handler(data)
      ipcRenderer.on(IPC.AGENT_ERROR_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.AGENT_ERROR_EVENT, listener)
    },
  }
}

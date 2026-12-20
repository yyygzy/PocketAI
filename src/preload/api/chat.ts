// preload IPC bridge：消息、聊天与问答
import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { LocalJudgementReport } from '../../shared/local-judgement'
import type { MessageRecord, StarredMessageItem, MessageSearchResult, UsageSummary, UsageConversationItem, UsageAssistantItem, UsagePricing, UsageModelItem, UsageDetailResult, DataHealthReport, ApprovalAuditPage, ApprovalAuditQuery, ApprovalExportQuery, ApprovalExportResult, SendMessagePayload, RegeneratePayload, ResendPayload, ResumeChatPayload, ChatResumeCandidate, ChatChunkEvent, ChatDoneEvent, ChatErrorEvent, ChatConversationStateEvent, ChatReadStateReport, ChatReadStateResult, ConversationTitleEvent, MessageSource, KbAskChunkEvent, KbAskDoneEvent, KbAskErrorEvent, KbAskSessionMeta, KbAskRoamItem, KbAskRetention, KbAskSessionRecord } from '../../shared/types'

export function createChatApi(IPC: typeof import('../../shared/types').IPC) {
  return {
    // ---------- 消息 ----------
    listMessages: (conversationId: string): Promise<MessageRecord[]> =>
      ipcRenderer.invoke(IPC.MESSAGE_LIST, conversationId),
    // PERF-04：游标分页（向更早加载）；hasMore=false 时停止继续请求
    listMessagePage: (
      conversationId: string,
      beforeTs?: number | null,
      limit?: number
    ): Promise<{ messages: MessageRecord[]; hasMore: boolean }> =>
      ipcRenderer.invoke(IPC.MESSAGE_LIST_PAGE, conversationId, beforeTs ?? null, limit),
    deleteMessage: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.MESSAGE_DELETE, id),
    deleteMessagesBatch: (ids: string[]): Promise<{ ok: boolean; deleted: number }> =>
      ipcRenderer.invoke(IPC.MESSAGE_DELETE_BATCH, ids),
    truncateMessagesFrom: (id: string): Promise<{ ok: boolean; deleted: number }> =>
      ipcRenderer.invoke(IPC.MESSAGE_TRUNCATE_FROM, id),
    searchMessages: (
      query: string,
      assistantId?: string | null,
      dateRange?: { from?: number; to?: number },
      offset?: number
    ): Promise<MessageSearchResult[]> =>
      ipcRenderer.invoke(IPC.MESSAGE_SEARCH, query, assistantId, dateRange, offset),
    setMessageStarred: (id: string, starred: boolean): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.MESSAGE_SET_STARRED, id, starred),
    listStarredMessages: (limit?: number): Promise<StarredMessageItem[]> =>
      ipcRenderer.invoke(IPC.MESSAGE_LIST_STARRED, limit),
    setMessagePinned: (id: string, pinned: boolean): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.MESSAGE_SET_PINNED, id, pinned),
    // 置顶列表独立查询（分页之外的老置顶也能读到）；失败信封写进返回类型，调用侧用 hasIpcFailed 判
    listPinnedMessages: (conversationId: string): Promise<MessageRecord[] | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.MESSAGE_LIST_PINNED, conversationId),
    reorderPinnedMessages: (conversationId: string, ids: string[]): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.MESSAGE_REORDER_PINNED, conversationId, ids),
    getUsageSummary: (days?: number): Promise<UsageSummary> =>
      ipcRenderer.invoke(IPC.USAGE_GET, days),
    getUsageConversations: (days?: number, limit?: number): Promise<UsageConversationItem[]> =>
      ipcRenderer.invoke(IPC.USAGE_CONVERSATIONS, days, limit),
    getUsageAssistants: (days?: number, limit?: number): Promise<UsageAssistantItem[]> =>
      ipcRenderer.invoke(IPC.USAGE_ASSISTANTS, days, limit),
    getUsagePricing: (): Promise<UsagePricing> =>
      ipcRenderer.invoke(IPC.USAGE_PRICING_GET),
    setUsagePricing: (pricing: UsagePricing): Promise<UsagePricing> =>
      ipcRenderer.invoke(IPC.USAGE_PRICING_SET, pricing),
    listUsageModels: (): Promise<UsageModelItem[]> =>
      ipcRenderer.invoke(IPC.USAGE_MODELS),
    getUsageBudget: (): Promise<import('../../shared/types').UsageBudgetStatus> =>
      ipcRenderer.invoke(IPC.USAGE_BUDGET_GET),
    setUsageBudget: (daily: number | null, monthly: number | null, hardBlock?: boolean, warn?: boolean, routeDivertEnabled?: boolean, routeDivertThreshold?: number, routeOfflineFallbackEnabled?: boolean, routePrivacyLocalEnabled?: boolean): Promise<import('../../shared/types').UsageBudgetStatus> =>
      ipcRenderer.invoke(IPC.USAGE_BUDGET_SET, daily, monthly, hardBlock, warn, routeDivertEnabled, routeDivertThreshold, routeOfflineFallbackEnabled, routePrivacyLocalEnabled),
    getUsageDetail: (days?: number, limit?: number, conversationId?: string, assistantId?: string | null): Promise<UsageDetailResult> =>
      ipcRenderer.invoke(IPC.USAGE_DETAIL_GET, days, limit, conversationId, assistantId),
    exportUsageCsv: (
      payload: { days: number; content: string }
    ): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.USAGE_EXPORT_CSV, payload),
    // refresh=true：连浏览器缓存那一格也重算（面板那颗「刷新」按钮；平时走进程内缓存，V4-Iter-177）
    getDataHealth: (refresh = false): Promise<DataHealthReport> =>
      ipcRenderer.invoke(IPC.DATA_HEALTH_GET, refresh),
    openDataFolder: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.DATA_HEALTH_OPEN_DIR),
    clearBrowserCache: (): Promise<{ ok: boolean; beforeBytes: number; afterBytes: number; error?: string }> =>
      ipcRenderer.invoke(IPC.DATA_HEALTH_CLEAR_CACHE),
    // 清空审批审计账本（P0-2c-1）：显式动作、无入参；返回实际删除行数，失败走 safeHandle 的 {ok:false}
    clearApprovalRecords: (): Promise<{ ok: true; cleared: number } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.DATA_HEALTH_CLEAR_APPROVALS),
    // 审批明细屏（P0-2c-3）：只读分页 + 组合筛选；limit 由主进程 zod 封顶，失败返回 {ok:false}
    listApprovalEvents: (query: ApprovalAuditQuery): Promise<ApprovalAuditPage | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.APPROVALS_LIST, query),
    // 审批明细导出（P0-2c-3）：按当前筛选落 JSON/CSV；取消返回 {ok:true,canceled:true}，失败 {ok:false}
    exportApprovalEvents: (
      query: ApprovalExportQuery
    ): Promise<ApprovalExportResult | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.APPROVALS_EXPORT, query),
    // 本机判据屏（V4-Iter-146）：只读汇总，一次进来会现采一次显存（异步，不占事件循环）
    getLocalJudgement: (): Promise<LocalJudgementReport> =>
      ipcRenderer.invoke(IPC.LOCAL_JUDGEMENT_GET),
    // KB 数据健康修复动作（探测只读随 getDataHealth 返回）
    cleanKbOrphans: (): Promise<{ removedVectors: number; removedChunks: number }> =>
      ipcRenderer.invoke(IPC.DATA_HEALTH_KB_CLEAN),
    deduplicateKbDocs: (keepDocId: string): Promise<{ removed: number }> =>
      ipcRenderer.invoke(IPC.DATA_HEALTH_KB_DEDUP, keepDocId),
    reindexKbDocs: (docIds: string[]): Promise<{ enqueued: number }> =>
      ipcRenderer.invoke(IPC.DATA_HEALTH_KB_REINDEX, docIds),
    // 运行期性能事件上报（fire-and-forget；入慢操作环形缓冲，数据健康面板可见）
    reportPerf: (label: string, ms: number): Promise<void> =>
      ipcRenderer.invoke(IPC.PERF_EVENT, { label, ms }),

    // ---------- 聊天 ----------
    // 成功侧确实没有值（`chatService.send()` 是 `Promise<void>`），但 safeHandle 会把抛错转成
    // `{ok:false,error}` **返回值**：类型只写 `Promise<void>` 就是在教调用方"这个值不用看"
    // ——`ChatModule` 那句 `.then((r) => { void r })` 就是这么写出来的（V4-Iter-196 的漏点，204 才抓到）。
    sendMessage: (payload: SendMessagePayload): Promise<void | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CHAT_SEND, payload),
    regenerateMessage: (payload: RegeneratePayload): Promise<void | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CHAT_REGENERATE, payload),
    resendMessage: (payload: ResendPayload): Promise<void | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CHAT_RESEND, payload),
    /** P1-3a：续跑候选（只读 DB；null=这一轮没有可续的断点）。blocked 时带原因回码 */
    getChatResumeCandidate: (
      conversationId: string
    ): Promise<ChatResumeCandidate | null | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CHAT_GET_RESUME_CANDIDATE, conversationId),
    /** P1-3a：从检查点续跑（新 requestId；事件走同一套 AGENT_STEP/CHAT_* 通道） */
    resumeChat: (payload: ResumeChatPayload): Promise<void | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CHAT_RESUME, payload),
    // §265：类型诚实化（照 §258 那三发的写法）——`safeHandle` 会把失败以**已 resolve 的 `{ok:false,error}`** 送回来，
    // 原来标成 `Promise<{ ok: boolean }>` 就是在告诉调用方"不会失败"，于是没人判它，而界面下一句已经改成"已停"。
    abortChat: (requestId: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.CHAT_ABORT, requestId),
    /** 上下文管理 P2：手动压缩上下文（较早对话合并为摘要，原始消息保留） */
    compactConversation: (
      conversationId: string,
      target?: { providerId: string; model: string }
    ): Promise<{ ok: true; compressed: boolean; covered: number; total: number } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CHAT_COMPACT_CONTEXT, { conversationId, ...(target ?? {}) }),
    /** 上下文管理 P2：取消手动压缩，恢复完整历史进上下文 */
    uncompactConversation: (conversationId: string): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CHAT_UNCOMPACT_CONTEXT, conversationId),
    /** 上下文管理 P2：清空会话全部消息（保留会话本身） */
    clearConversationMessages: (
      conversationId: string
    ): Promise<{ ok: true; deleted: number } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CHAT_CLEAR_CONVERSATION, conversationId),
    /** 上下文管理 P2：清除旧工具结果正文（保留最近几条原文，其余替换为占位落库） */
    clearOldToolResults: (
      conversationId: string
    ): Promise<{ ok: true; cleared: number; total: number } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CHAT_CLEAR_TOOL_RESULTS, conversationId),
    /** B-2：运行态快照（挂载/聚焦对齐；增量走 onChatRuntimeState）。
     *  B-4：快照同时带未读投影（`kind='unread'`），与运行态共用这一发。 */
    getChatRuntimeStates: (): Promise<ChatConversationStateEvent[] | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CHAT_GET_RUNTIME_STATES),
    /** B-2：用户打开会话时清除「失败/已中断」角标 */
    clearChatRuntimeFailure: (conversationId: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.CHAT_CLEAR_RUNTIME_FAILURE, conversationId),
    /** B-4：读态上报（主进程按「聚焦+可见+未锁屏」决定清不清未读） */
    reportConversationReadState: (
      report: ChatReadStateReport
    ): Promise<ChatReadStateResult | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CHAT_REPORT_READ_STATE, report),

    onChatChunk: (handler: (e: ChatChunkEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: ChatChunkEvent) => handler(data)
      ipcRenderer.on(IPC.CHAT_CHUNK_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.CHAT_CHUNK_EVENT, listener)
    },
    onChatDone: (handler: (e: ChatDoneEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: ChatDoneEvent) => handler(data)
      ipcRenderer.on(IPC.CHAT_DONE_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.CHAT_DONE_EVENT, listener)
    },
    onChatError: (handler: (e: ChatErrorEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: ChatErrorEvent) => handler(data)
      ipcRenderer.on(IPC.CHAT_ERROR_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.CHAT_ERROR_EVENT, listener)
    },
    onChatRuntimeState: (handler: (e: ChatConversationStateEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: ChatConversationStateEvent) => handler(data)
      ipcRenderer.on(IPC.CHAT_RUNTIME_STATE_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.CHAT_RUNTIME_STATE_EVENT, listener)
    },
    onConversationTitle: (handler: (e: ConversationTitleEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: ConversationTitleEvent) => handler(data)
      ipcRenderer.on(IPC.CONVERSATION_TITLE_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.CONVERSATION_TITLE_EVENT, listener)
    },

    // ---------- KB 问答模式 ----------
    // §318：这一条与下面 createLocalBackup／syncSkills 原本只写成功形状（如 `{ requestId; sources }`），
    // 把 safeHandle 一定会产出的 `{ ok:false }` 从类型里抹掉了 ⇒ 消费侧「解构即数据」编译器不响，
    // 那五面静默闸门也看不见这几根通道。类型诚实之后，判不判信封由 TS 兜着。
    kbAsk: (args: {
      kbIds: string[]
      providerId: string
      model: string
      question: string
      history: { role: 'user' | 'assistant'; content: string }[]
    }): Promise<{ requestId: string; sources: MessageSource[] } | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
      ipcRenderer.invoke(IPC.KB_ASK, args),
    kbAskAbort: (requestId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.KB_ASK_ABORT, requestId),
    onKbAskChunk: (handler: (e: KbAskChunkEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: KbAskChunkEvent) => handler(data)
      ipcRenderer.on(IPC.KB_ASK_CHUNK_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.KB_ASK_CHUNK_EVENT, listener)
    },
    onKbAskDone: (handler: (e: KbAskDoneEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: KbAskDoneEvent) => handler(data)
      ipcRenderer.on(IPC.KB_ASK_DONE_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.KB_ASK_DONE_EVENT, listener)
    },
    onKbAskError: (handler: (e: KbAskErrorEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: KbAskErrorEvent) => handler(data)
      ipcRenderer.on(IPC.KB_ASK_ERROR_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.KB_ASK_ERROR_EVENT, listener)
    },
    saveKbAskSession: (record: KbAskSessionRecord): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.KB_ASK_SESSION_SAVE, record),
    listKbAskSessions: (kbId: string): Promise<KbAskSessionMeta[]> =>
      ipcRenderer.invoke(IPC.KB_ASK_SESSION_LIST, kbId),
    getKbAskSession: (
      id: string
    ): Promise<
      | KbAskSessionRecord
      | null
      | { ok: false; error: string; ipcCode?: string; ipcArgs?: unknown[] }
    > => ipcRenderer.invoke(IPC.KB_ASK_SESSION_GET, id),
    deleteKbAskSession: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.KB_ASK_SESSION_DELETE, id),
    renameKbAskSession: (id: string, title: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.KB_ASK_SESSION_RENAME, id, title),
    exportKbAskSessionMd: (id: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.KB_ASK_SESSION_EXPORT_MD, id),
    exportKbAskSessionHtml: (id: string, html: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.KB_ASK_SESSION_EXPORT_HTML, id, html),
    searchKbAskSessions: (kbId: string, keyword: string): Promise<KbAskSessionMeta[]> =>
      ipcRenderer.invoke(IPC.KB_ASK_SESSION_SEARCH, kbId, keyword),
    listAllKbAskSessions: (limit = 200): Promise<KbAskRoamItem[]> =>
      ipcRenderer.invoke(IPC.KB_ASK_SESSION_LIST_ALL, limit),
    searchAllKbAskSessions: (keyword: string, limit = 200): Promise<KbAskRoamItem[]> =>
      ipcRenderer.invoke(IPC.KB_ASK_SESSION_SEARCH_ALL, keyword, limit),
    getKbAskRetention: (): Promise<KbAskRetention> =>
      ipcRenderer.invoke(IPC.KB_ASK_RETENTION_GET),
    setKbAskRetention: (policy: KbAskRetention): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.KB_ASK_RETENTION_SET, policy),
  }
}

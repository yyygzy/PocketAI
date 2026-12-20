import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ProviderRecord, MessageRecord, ChatTarget, ChatAttachment, AssistantRecord, ReminderRepeatRule, UsagePricing, AgentRunIndexEntry, AgentSessionStats, ChatResumeBlockCode, ChatResumeCandidate, ChatRouteMeta, RunToolGrant, ConversationRecord } from '../../../../shared/types'
import type { RunbookRef } from '../../../../shared/runbook'
import { useI18n } from '../../i18n'
import { HomeStatusPanel } from '../../components/HomeStatusPanel'
import { ModelSelector } from './ModelSelector'
import { MessageBubble } from './MessageBubble'
import { ComparisonColumns, type CompareColumn } from './ComparisonColumns'
import { BranchNav } from './BranchNav'
import { BranchCompare } from './BranchCompare'
import { Composer } from './Composer'
import { ChatSessionStats } from './ChatSessionStats'
import { RunbookPanel } from './RunbookPanel'
import type { AgentModelExtras } from './useAgentModelExtras'
import { ZeroToolCallNotice } from '../../components/agent/ZeroToolCallNotice'
import { useToolCapabilityAutoProbe } from './useToolCapabilityAutoProbe'
import type { AgentQueueItem } from './queue-settlement'
import { LoadFailNotice } from '../../components/LoadFailNotice'
import { MessagesSkeleton } from '../../components/Skeleton'
import { useToast } from '../../components/ToastProvider'
import { writeClipboard } from '../../utils/clipboard'
import { useVirtualizer } from '@tanstack/react-virtual'
import { isNearBottom, shouldStickToBottom } from '../../components/agent/virtual-list-utils'
import { AgentMessageCard } from '../../components/agent/AgentMessageCard'
import { FileChangesPanel } from '../../components/agent/FileChangesPanel'
import { AgentLiveStepStrip } from '../../components/agent/AgentLiveStepStrip'
import { AgentRunSummary } from '../../components/agent/AgentRunSummary'
import { toAgentMessages, type AgentMessage, type LiveStep } from '../../components/agent/agent-shared'
import { useDeepSearchRunning } from './useDeepSearchRunning'
import { cumulativeTokensByMessage } from '../../utils/usage-summary'
import { hasUsableModel } from '../../utils/provider-pick'
import { daySeparatorLabel, isDifferentDay, fileTimestamp } from '../../utils/time'
import { exportConversationAsPng, readExportImageWidth } from '../../utils/export-image'
import { rangeBetween, mergeRange } from '../../utils/message-select'
import { movePinnedId } from '../../utils/pinned-order'
import { hasIpcFailed, ipcFailText, reportIpcError } from '../../utils/ipc'
import { errText } from '../../utils/error'

/**
 * P1-3a：续跑被拦下的原因 → 静态四语键。
 * 用字面量映射（不是拼 key）：文案键必须可被 i18n 门禁静态扫到。
 */
const RESUME_BLOCK_TEXT_KEYS: Record<ChatResumeBlockCode, string> = {
  RESUME_ANCHOR_MISSING: 'chat.resume.anchorMissing',
  RESUME_ARTIFACTS_MISMATCH: 'chat.resume.artifactsMismatch',
  RESUME_TOOLS_EXECUTED: 'chat.resume.toolsExecuted',
  RESUME_WORKSPACE_CHANGED: 'chat.resume.workspaceChanged',
  RESUME_WORKSPACE_FILES_CHANGED: 'chat.resume.filesChanged',
  RESUME_WORKSPACE_FINGERPRINT_UNAVAILABLE: 'chat.resume.fingerprintUnavailable',
  RESUME_TOOL_PERMISSIONS_CHANGED: 'chat.resume.permissionsChanged',
  RESUME_TOOL_GRANT_CHANGED: 'chat.resume.grantChanged',
  RESUME_TOOL_PERMISSIONS_REVOKED: 'chat.resume.permissionsRevoked',
  RESUME_TOOL_UNAVAILABLE: 'chat.resume.toolUnavailable',
  RESUME_TARGET_MISSING: 'chat.resume.targetMissing'
}

interface Turn {
  user: MessageRecord | null
  replies: MessageRecord[]
  /** 按 batch 分组后的回复（每组 = 一次生成；多组即多分支） */
  batches: MessageRecord[][]
  /** 该轮全部消息（按原顺序，含 tool 记录）：Agent 轮次按此序列复原卡片 */
  items: MessageRecord[]
  /** 该轮里的工具记录；role=tool 只由 Agent 引擎写入，出现即说明这轮是 Agent 运行 */
  tools: MessageRecord[]
}

/** 一轮回复按批次分组：有 batchId 按 batchId 归组；旧数据按"连续 5 秒内"归为同批 */
function groupBatches(replies: MessageRecord[]): MessageRecord[][] {
  const batches: MessageRecord[][] = []
  let current: MessageRecord[] = []
  let currentBatchId: string | null | undefined = undefined
  for (const r of replies) {
    if (r.batchId) {
      if (r.batchId !== currentBatchId) {
        current = [r]
        batches.push(current)
        currentBatchId = r.batchId
      } else {
        current.push(r)
      }
    } else {
      const prev = current[current.length - 1]
      if (prev && !prev.batchId && r.createdAt - prev.createdAt <= 5000) {
        current.push(r)
      } else {
        current = [r]
        batches.push(current)
        currentBatchId = undefined
      }
    }
  }
  return batches
}

/**
 * 持久化的 Agent 轮次（P0-4 v1）：Agent 引擎会把多步 assistant 与 tool 记录按顺序落库，
 * 若仍按普通「连续回复分 batch」渲染，多步会被误画成并行分支。
 * 这里把「用户之后的全部记录」交给既有 toAgentMessages 还原成卡片；
 * 过滤掉空的 assistant 占位（带 tool 调用的 LLM 步正文可能为空），只把最后一条非错误助手卡标成最终回答。
 */
function agentCardsOf(items: MessageRecord[]): AgentMessage[] {
  const cards = toAgentMessages(items.filter((m) => m.role !== 'user')).filter(
    (c) => c.role !== 'assistant' || c.text.trim() || c.todos?.length || c.isError || c.sources?.length
  )
  let lastFinal = -1
  cards.forEach((c, i) => {
    if (c.role === 'assistant' && !c.isError && !c.todos?.length) lastFinal = i
  })
  return cards.map((c, i) => (c.role === 'assistant' ? { ...c, isFinal: !c.isError && i === lastFinal } : c))
}

/**
 * 会话内搜索：返回 content 或附件文件名包含关键词（不区分大小写）的消息 id 列表，按消息原顺序。
 * 关键词 trim 后为空 → 空数组；纯前端实现，messages 已在内存。
 */
export function findMatchIds(messages: MessageRecord[], keyword: string): string[] {
  const kw = keyword.trim().toLowerCase()
  if (!kw) return []
  const out: string[] = []
  for (const m of messages) {
    if (m.content && m.content.toLowerCase().includes(kw)) { out.push(m.id); continue }
    // 附件（图片/文本/知识库引用）按文件名参与检索，纯图片消息也可被搜到
    if (m.attachments?.some((a) => a.name.toLowerCase().includes(kw))) out.push(m.id)
  }
  return out
}

/**
 * P2：子会话返回锚点 → 轮次下标。轮次 key 与 `run-turn-map` 同源（首条消息 id）；
 * key 未命中时再用 requestId 兜底。纯函数，便于单测，不依赖 DOM/滚动位置。
 */
export function findTurnIndexByAnchor(
  turns: Array<{ items: Array<{ id: string }> }>,
  anchor: { turnKey: string; requestId?: string | null },
  runsByTurn?: ReadonlyMap<string, { requestId: string }> | null
): number {
  const keyOf = (turn: { items: Array<{ id: string }> }, i: number): string => turn.items[0]?.id ?? `turn-${i}`
  let idx = turns.findIndex((turn, i) => keyOf(turn, i) === anchor.turnKey)
  if (idx < 0 && anchor.requestId && runsByTurn) {
    idx = turns.findIndex((turn, i) => runsByTurn.get(keyOf(turn, i))?.requestId === anchor.requestId)
  }
  return idx
}

/**
 * 拖拽槽（V4-Iter-319）：一个可拖按钮一格，格子里带着「关联号」。
 *
 * 为什么要有代次（§309／§311 同族，形状是「迟到响应写进共享槽」）：pointerdown 发起预写之后、
 * 那个 promise 落地之前是一段 await 窗口，其间用户可以再按一次、也可以按另一个按钮。旧那轮的响应
 * 晚到时只会看见一个格子，于是把**旧内容**的路径写进当前那一格，dragstart 照旧同步取用——
 * 长图按钮拖出去的是多选导出的 Markdown（或反之），而界面看不出任何异常。
 * `beginDrag` 记一代，`commitDrag` 只认还成立的那一代；两格各管一个按钮，格子之间也不串。
 */
export interface DragSlot {
  gen: number
  path: string | null
}

/** pointerdown：清掉上一轮的成品路径并抢占这一代，返回关联号留给稍后的 commit 对账 */
export function beginDrag(slot: DragSlot): number {
  slot.path = null
  return ++slot.gen
}

/** 预写落地：关联号已不是最新一代（期间又按过一次）就丢弃这一份迟到的结果 */
export function commitDrag(slot: DragSlot, gen: number, path: string | null): void {
  if (slot.gen === gen) slot.path = path
}

export interface FocusBranch {
  turnKey: string
  batchId: string
  nonce: number
}

interface Props {
  providers: ProviderRecord[]
  targets: ChatTarget[]
  onTargetsChange: (t: ChatTarget[]) => void
  messages: MessageRecord[]
  /** A-1：消息区正在加载（切会话后、数据到达前），用骨架替代空态/欢迎语 */
  messagesLoading?: boolean
  /** PERF-04：还有更早的消息可加载（首屏满一页或上一页 hasMore） */
  hasOlder?: boolean
  /** PERF-04：正在加载更早消息（防重复触发） */
  loadingOlder?: boolean
  /** PERF-04：滚到顶部时请求更早一页（由 ChatModule 走游标分页 IPC） */
  onLoadOlder?: () => void
  liveColumns: CompareColumn[] | null
  /** 忙碌态（普通流式由 liveColumns 推出；Agent 模式没有虚拟列，由父级显式传入） */
  streaming?: boolean
  /** Agent 模式开关（默认关；按会话存在渲染层，不写库） */
  agentMode?: boolean
  /** 切换 Agent 模式（运行时禁用） */
  onToggleAgentMode?: () => void
  /** Agent 模式的实时卡片；非 null 时作为末条虚拟项追加在当前消息流之后 */
  agentLive?: AgentMessage[] | null
  /** P2：运行中实时步骤条（与 Agent 调试台同一份 chip 流）；挂在实时卡片上方的轮次内 */
  liveSteps?: LiveStep[]
  /** P4 批次 0：主目标的模型级配置；不传则不挂顶栏徽标 */
  modelExtras?: AgentModelExtras
  /**
   * P4 批次 0：会话级累计统计（总 token / 耗时 / 步数）。
   * 数据由 ChatModule 经 `useAgentRunInsights` 读 `agent:get-session-stats`（与 Agent 壳同一份聚合）；
   * 不传 `onRetrySessionStats` 则不挂这颗入口（普通对话页/测试不受影响）。
   */
  sessionStats?: AgentSessionStats | null
  sessionStatsUnread?: string | null
  onRetrySessionStats?: () => void
  /** P4 批次 0：零调用提示（本轮有工具可用却没调用、且会话从未出现过工具卡） */
  noToolCallNotice?: boolean
  /** 本轮被 `'*'` 挡下的 MCP 工具数（附在零调用提示里） */
  noToolMcpHeldBack?: number
  /** 当前主目标是否已点名走文本协议（决定提示里是否再给「改用文本协议」） */
  textProtocolForced?: boolean
  onCloseNoToolCallNotice?: () => void
  onEnableTextProtocol?: () => void
  /** P4 批次 0：运行中排队条（本会话），仅「允许调用工具」时出现 */
  queue?: AgentQueueItem[]
  /** 排队条是否已满（满时入队按钮禁用，并给出上限文案） */
  queueFull?: boolean
  onQueue?: (text: string) => void
  onInterject?: (text: string) => void
  onDropQueued?: (clientRef: string) => void
  onSendQueuedNow?: (clientRef: string) => void
  /**
   * P2：轮次 key（该轮首条消息 id）→ 本轮 run 摘要。
   * 由 ChatModule 用 `useAgentRunInsights` 算好；`undefined` 表示当前会话没有启用 run 索引。
   */
  runsByTurn?: Map<string, AgentRunIndexEntry>
  /** run 索引读取失败的原因（读不到 ≠ 没有运行，需要屏上有一句） */
  runsUnread?: string | null
  /** 子代理会话只读：隐藏输入区（P2 的 `subSessionReadonly` 在 ChatModule 侧的落点） */
  readonly?: boolean
  /** 子会话只读态的返回入口（只在聊天壳里给；旧 Agent 模块的返回不经过这里） */
  onBackToParent?: () => void
  /**
   * 子会话返回锚点。**只由返回入口设置**（侧栏/命令面板/搜索跳转都不传）：
   * 按轮次 key（与 `run-turn-map` 同源）定位，`requestId` 只在 key 未命中时兜底，
   * 不依赖 `scrollTop` 数值（内容会变）。
   */
  restoreTurnAnchor?: { token: number; turnKey: string; requestId?: string | null } | null
  /** 锚点应用后通知父级清空，避免后续导航复用同一锚点 */
  onRestoreTurnAnchorApplied?: () => void
  welcomeMessage?: string
  assistantName?: string
  assistant: AssistantRecord | null
  onAssistantUpdated: (a: AssistantRecord) => void
  onSend: (text: string, attachments?: ChatAttachment[]) => void
  onStop: () => void
  onRegenerate: (messageId: string) => void
  /**
   * P1-3a：续跑入口（顶部 banner）。
   * 候选来自主进程只读 DB 查询，不来自 runtime 镜像（打开会话时镜像会被清掉）。
   * `state='blocked'` 仍显示 banner，但按钮禁用并给出原因——比悄悄消失更诚实。
   */
  resumeCandidate?: ChatResumeCandidate | null
  resumeBusy?: boolean
  onResume?: () => void
  onDeleteMessage: (id: string) => void
  onDeleteMessages: (ids: string[]) => void
  /** 分支聚焦信号：生成完成后把指定轮次切到新分支 */
  focusBranch?: FocusBranch | null
  /** 搜索跳转定位：加载会话后滚动到匹配消息并临时高亮 */
  focusMessageId?: string | null
  /** 同一条消息被再次点击时递增，确保 effect 重新执行 */
  focusMessageNonce?: number
  /**
   * P2：刚跑完的那一轮 requestId。ChatModule 在 `onStreamsSettled` 里传下来，
   * 本视图找到对应轮次后滚动到它并临时高亮本轮摘要（要求「done 之后聚焦到该轮摘要」）。
   */
  focusRunRequestId?: string | null
  /** P2：从轮次里的子 run 进入对应子会话（由 ChatModule 切会话；带上该轮 key 供返回定位） */
  onOpenSubSession?: (
    conversationId: string,
    anchor: { turnKey: string; requestId?: string | null }
  ) => void
  /**
   * U-04③：当前会话的直接子会话（ChatModule 经 `listChildConversations` 拉取）。
   * 委派返回卡按返回值里的 8 位前缀在这里唯一命中后给入口；不传/为空 = 不渲染入口。
   */
  childConversations?: ConversationRecord[]
  /** P1-5：套用流程模板（把模板的提示词摘要与本轮勾选交给 ChatModule 落进草稿/待发授权） */
  onApplyRunbook?: (text: string, grant?: RunToolGrant) => void
  /** P1-5：把一轮成功结束的 run 存成流程模板（失败提示由 ChatModule 负责） */
  onSaveRunAsRunbook?: (requestId: string) => void
  /** P1-5：从当前会话最近一次可成模板的成功 run 沉淀（返回是否成功） */
  onSaveConversationAsRunbook?: () => Promise<boolean>
  /** 当前待回复的引用消息（Composer 显示引用条） */
  replyToMessage?: MessageRecord | null
  /** 设置/清除引用消息 */
  onReply?: (msg: MessageRecord | null) => void
  /** 切换消息收藏星标（IPC 落库由父级负责） */
  onToggleStar?: (id: string, starred: boolean) => void
  /** 批量收藏/取消收藏选中消息（starred=选中含任一未收藏时传 true，全已收藏时 false） */
  onBatchToggleStar?: (ids: string[], starred: boolean) => void
  /** 导出选中消息为 Markdown 单文件（另存对话框由主进程弹出） */
  onExportMessages?: (ids: string[]) => void
  /** 导出拖拽准备：pointerdown 预构建 Markdown 并写临时文件，返回拖拽用路径（失败/未就绪为 null） */
  onPrepareMessagesDrag?: (ids: string[]) => Promise<string | null>
  /** 草稿归属会话 id（切换时 Composer 提交旧会话+回填新会话） */
  draftKey?: string
  /** 当前会话已保存草稿 */
  draft?: string
  /** 草稿文本变化（防抖落库；空串立即清除） */
  onDraftChange?: (text: string) => void
  /** 切会话时同步提交旧会话草稿 */
  onDraftCommit?: (convId: string, text: string) => void
  /** 本会话的系统提示词覆盖（NULL=使用助手默认） */
  systemPromptOverride?: string | null
  /** 设置/清除会话级系统提示词覆盖 */
  onSetSystemPromptOverride?: (text: string | null) => void
  /** 消息右键「提醒我」：父级按 id 取正文并调 IPC 建提醒 */
  onRemind?: (messageId: string, fireAt: number, repeatRule?: ReminderRepeatRule) => void
  /** 切换消息置顶（IPC 落库由父级负责） */
  onTogglePin?: (id: string, pinned: boolean) => void
  /** 置顶列表（独立查询通道；缺省回退 messages.filter，兼容未接线的旧调用） */
  pinnedMessages?: MessageRecord[]
  /** 置顶列表读取失败提示（独立通道失败时在横幅内显示一句 + 重试） */
  pinnedReadErr?: string | null
  /** 重试读取置顶列表 */
  onRetryPinned?: () => void
  /** 拖拽重排置顶消息（传完整 id 顺序） */
  onReorderPinned?: (ids: string[]) => void
  /** 模式 4 降级提示：这些 messageId 是 Ollama 明确失败后自动切云端的，要在气泡上显示灰色提示 */
  fromFallbackIds?: Set<string>
  /** 路线②阶段 4：messageId → 本轮模板能力引用（仅套用轮次有，气泡上显示灰色核验） */
  capabilityRefsById?: Record<string, RunbookRef[]>
  /** 路线④阶段4：messageId → 本轮路由快照（气泡上按 reasonCode 显示路由原因） */
  routeMetaById?: Record<string, ChatRouteMeta>
  /** 上下文管理 P2：手动压缩上下文（较早对话合并为摘要，原始消息保留） */
  onCompactContext?: () => void
  /** 上下文管理 P2：取消手动压缩，恢复完整历史进上下文 */
  onUncompactContext?: () => void
  /** 上下文管理 P2：清空当前会话全部消息 */
  onClearConversation?: () => void
  /** 上下文管理 P2：清除旧工具结果正文（保留最近几条原文） */
  onClearToolResults?: () => void
  /** 压缩进行中（禁用按钮并显示转圈） */
  compacting?: boolean
  /** 清空进行中 */
  clearing?: boolean
  /** 清除旧工具结果进行中 */
  clearingToolResults?: boolean
  /** 已被手动压缩覆盖的消息条数；0/缺省=未压缩 */
  compactedCount?: number
}

export const ChatView: React.FC<Props> = ({
  providers,
  targets,
  onTargetsChange,
  messages,
  messagesLoading = false,
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  liveColumns,
  streaming: streamingProp,
  agentMode = false,
  onToggleAgentMode,
  agentLive,
  liveSteps,
  /** P4 批次 0：主目标的模型级配置（由 ChatModule 统一调一次 `useAgentModelExtras`） */
  modelExtras,
  sessionStats = null,
  sessionStatsUnread = null,
  onRetrySessionStats,
  /** P4 批次 0：零调用提示（判定/展示与 Agent 壳共用同一份实现） */
  noToolCallNotice = false,
  noToolMcpHeldBack = 0,
  textProtocolForced = false,
  onCloseNoToolCallNotice,
  onEnableTextProtocol,
  queue,
  queueFull = false,
  onQueue,
  onInterject,
  onDropQueued,
  onSendQueuedNow,
  runsByTurn,
  runsUnread,
  readonly = false,
  onBackToParent,
  restoreTurnAnchor,
  onRestoreTurnAnchorApplied,
  welcomeMessage,
  assistantName,
  assistant,
  onAssistantUpdated,
  onSend,
  onStop,
  onRegenerate,
  resumeCandidate,
  resumeBusy,
  onResume,
  onDeleteMessage,
  onDeleteMessages,
  focusBranch,
  focusMessageId,
  focusMessageNonce,
  focusRunRequestId,
  onOpenSubSession,
  childConversations,
  onApplyRunbook,
  onSaveRunAsRunbook,
  onSaveConversationAsRunbook,
  replyToMessage,
  onReply,
  onToggleStar,
  onBatchToggleStar,
  onExportMessages,
  onPrepareMessagesDrag,
  draftKey,
  draft,
  onDraftChange,
  onDraftCommit,
  systemPromptOverride,
  onSetSystemPromptOverride,
  onRemind,
  onTogglePin,
  pinnedMessages,
  pinnedReadErr,
  onRetryPinned,
  onReorderPinned,
  fromFallbackIds,
  capabilityRefsById,
  routeMetaById,
  onCompactContext,
  onUncompactContext,
  onClearConversation,
  onClearToolResults,
  compacting = false,
  clearing = false,
  clearingToolResults = false,
  compactedCount = 0
}) => {
  const { t } = useI18n()
  const toast = useToast()
  // 被引用消息快速查找表（用于气泡顶部显示引用条）
  const msgById = useMemo(() => {
    const m = new Map<string, MessageRecord>()
    for (const mm of messages) m.set(mm.id, mm)
    return m
  }, [messages])
  const replyPreview = (id: string | null | undefined): MessageRecord | null =>
    id ? msgById.get(id) ?? null : null
  // MessageBubble 传 messageId，这里查找完整消息后交父级设置引用状态
  const handleReply = useCallback((id: string) => {
    const m = msgById.get(id)
    if (m) onReply?.(m)
  }, [msgById, onReply])
  // U-04③：委派返回卡上的子会话解析——8 位前缀在直接子会话里**唯一命中**才给入口
  // （0 个或 ≥2 个都不给，宁可不给也不赌是哪一趟；与 AgentTraceList 同一口径）
  const resolveDelegateSubSessions = useCallback(
    (prefixes: string[]): ConversationRecord[] => {
      if (!childConversations || childConversations.length === 0) return []
      const hits: ConversationRecord[] = []
      for (const p of prefixes) {
        const matched = childConversations.filter((c) => c.id.startsWith(p))
        if (matched.length === 1) hits.push(matched[0]!)
      }
      return hits
    },
    [childConversations]
  )
  const scrollBoxRef = useRef<HTMLDivElement>(null)
  const streaming = streamingProp ?? liveColumns !== null
  // 「深度检索中…」：单一判定在 `useDeepSearchRunning`（Agent 模式 + 运行中 + 末步 web_search 才读配置）
  const deepSearchRunning = useDeepSearchRunning({ agentMode, running: streaming, steps: liveSteps })
  // 用户是否处于底部锚定区（历史状态，scroll 事件更新，避免竞态抖动）
  const isAtBottomRef = useRef(true)
  // 切会话后待滚底标记：messages 异步加载，length 变化 effect 里消费
  const pendingScrollBottomRef = useRef(true)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  /** Shift 范围连选的锚点（最后一次普通点击的消息 id）；切会话清空 */
  const lastAnchorRef = useRef<string | null>(null)
  /** 各轮次手动选中的分支（turnKey → batchKey）；无条目时显示最新分支 */
  const [activeBranchMap, setActiveBranchMap] = useState<Record<string, string>>({})
  /** 处于并排对比模式的轮次（turnKey 集合） */
  const [compareTurns, setCompareTurns] = useState<Set<string>>(new Set())
  const [highlightMsgId, setHighlightMsgId] = useState<string | null>(null)
  /** P2：刚跑完、正被聚焦的那一轮 requestId（只高亮本轮摘要，2.5s 后褪掉） */
  const [highlightRunId, setHighlightRunId] = useState<string | null>(null)
  const focusedRunIdRef = useRef<string | null>(null)
  /**
   * 回调里点按触发的临时高亮/聚焦定时器：不在 effect 里，没有自动 cleanup。
   * 统一登记，卸载时一次清掉，避免组件没了还 setState / 摸已卸载的 ref。
   */
  const transientTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const trackTimer = useCallback((fn: () => void, ms: number): void => {
    const timer = setTimeout(() => {
      transientTimersRef.current.delete(timer)
      fn()
    }, ms)
    transientTimersRef.current.add(timer)
  }, [])
  useEffect(() => () => {
    for (const timer of transientTimersRef.current) clearTimeout(timer)
    transientTimersRef.current.clear()
  }, [])
  /** 长会话滚动超过阈值时显示「回到顶部」按钮 */
  const [showJumpTop, setShowJumpTop] = useState(false)
  /** 当前是否在底部（state 驱动回底按钮显隐，与 isAtBottomRef 同步） */
  const [atBottom, setAtBottom] = useState(true)
  /** 导出长图进行中（防重复点击） */
  const [exportingImage, setExportingImage] = useState(false)
  /** 长图拖拽缓存：上次导出的 dataUrl + 文件名（messages 引用变化即失效） */
  const pngCacheRef = useRef<{
    dataUrl: string
    fileName: string
    messagesRef: MessageRecord[]
    width: number
  } | null>(null)
  /** 长图按钮那一格：pointerdown 预写、dragstart 同步取用（null=未就绪，本次不可拖） */
  const pngDragRef = useRef<DragSlot>({ gen: 0, path: null })
  /** 多选导出那一格：与长图各一格（共用同一格时长图的迟到响应会覆盖多选刚写好的路径） */
  const mdDragRef = useRef<DragSlot>({ gen: 0, path: null })
  /** 系统提示词覆盖弹层开关 */
  const [sysOverrideOpen, setSysOverrideOpen] = useState(false)
  const [sysOverrideText, setSysOverrideText] = useState('')
  // 会话内搜索：开关/关键词/当前命中下标
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchKeyword, setSearchKeyword] = useState('')
  const [curMatchIdx, setCurMatchIdx] = useState(0)
  const searchInputRef = useRef<HTMLInputElement>(null)
  /** 本机单价配置：气泡 token 微展示命中单价时附带估算费用；拉取失败静默只显示 token */
  const [pricing, setPricing] = useState<UsagePricing | null>(null)
  // 单价那一读失败的原因（§276）：pricing 停在 null，费用估算功能不可用
  const [pricingUnread, setPricingUnread] = useState<{ error: string } | null>(null)

  /** 跟进推荐 chip：messageId → 建议问题列表；主进程 generateSuggestions 完成后通过 IPC 推入 */
  const [suggestionsByMsgId, setSuggestionsByMsgId] = useState<Map<string, string[]>>(new Map())
  useEffect(() => {
    const off = window.pocketai.onAgentSuggestions((e) => {
      // 切会话 / 多窗口时防串：只接当前会话的
      const myConvId = messages[0]?.conversationId
      if (myConvId && e.conversationId !== myConvId) return
      // 只接收 done 之后的（status 校验在渲染层做，这里只存）
      setSuggestionsByMsgId((prev) => {
        const next = new Map(prev)
        next.set(e.finalMessageId, e.suggestions)
        return next
      })
    })
    return off
  }, [messages[0]?.conversationId])

  useEffect(() => {
    window.pocketai.getUsagePricing().then((v) => {
      if (hasIpcFailed(v)) {
        setPricingUnread({ error: ipcFailText(v, t('common.unknownError')) })
        return
      }
      setPricingUnread(null)
      setPricing(v)
    }).catch((e) => {
      setPricingUnread({ error: errText(e, t('common.unknownError')) })
      reportIpcError('chat.getUsagePricing')(e)
    })
  }, [t])

  // 分支聚焦：重新生成/编辑重发完成后自动切到新分支
  // 父组件每次 setFocusBranch 都自增 nonce，引用变即 nonce 变；直接依赖 focusBranch
  // 消除 lint 警告，避免读 turnKey/batchId 时的 stale closure 风险
  useEffect(() => {
    if (focusBranch) {
      setActiveBranchMap((prev) => ({ ...prev, [focusBranch.turnKey]: focusBranch.batchId }))
    }
  }, [focusBranch])

  // 切换会话（首条消息 id 变化）时清空选择并设待滚底标记
  const firstMsgId = messages[0]?.id ?? null
  useEffect(() => {
    setSelectedIds(new Set())
    lastAnchorRef.current = null
    pendingScrollBottomRef.current = true
    isAtBottomRef.current = true
    setSuggestionsByMsgId(new Map())
  }, [firstMsgId])

  /** 可选择消息的有序 id（仅 user/assistant，与全选/范围选择同口径） */
  const selectableIds = useMemo(
    () => messages.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => m.id),
    [messages]
  )

  const toggleSelect = useCallback((id: string, range = false) => {
    if (range && lastAnchorRef.current) {
      // Shift+点击：锚点到目标整段并入（区间外既有选择保留，锚点不变可连续扩展）
      const span = rangeBetween(selectableIds, lastAnchorRef.current, id)
      setSelectedIds((prev) => mergeRange(prev, span))
      return
    }
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    lastAnchorRef.current = id
  }, [selectableIds])

  const selectAll = useCallback(() => {
    setSelectedIds(new Set(selectableIds))
    lastAnchorRef.current = selectableIds[0] ?? null
  }, [selectableIds])

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set())
    lastAnchorRef.current = null
  }, [])

  const handleCopySelected = useCallback(() => {
    const selected = messages.filter((m) => selectedIds.has(m.id))
    const text = selected
      .map((m) => `${m.role === 'user' ? t('chatview.roleUser') : t('chatview.roleAssistant')}: ${m.content}`)
      .join('\n\n')
    // 含 textarea 降级；无反馈 UI，失败静默
    void writeClipboard(text)
  }, [messages, selectedIds, t])

  const handleDeleteSelected = useCallback(() => {
    if (selectedIds.size === 0) return
    onDeleteMessages(Array.from(selectedIds))
    setSelectedIds(new Set())
  }, [selectedIds, onDeleteMessages])

  /**
   * 批量星标：选中中存在任一条未收藏 → 全部收藏；全部已收藏 → 全部取消。
   * 完成后清空选择。
   */
  // 流式每帧都会重渲染，选中为空时短路、非空时缓存，避免每帧全量遍历消息
  const selectedList = useMemo(
    () => (selectedIds.size === 0 ? [] : messages.filter((m) => selectedIds.has(m.id))),
    [messages, selectedIds]
  )
  const allSelectedStarred = selectedList.length > 0 && selectedList.every((m) => m.starred)
  const handleBatchStar = useCallback(() => {
    if (selectedIds.size === 0) return
    onBatchToggleStar?.(Array.from(selectedIds), !allSelectedStarred)
    setSelectedIds(new Set())
  }, [selectedIds, allSelectedStarred, onBatchToggleStar])

  const handleDeleteOne = useCallback((id: string) => {
    onDeleteMessage(id)
    setSelectedIds((prev) => {
      const next = new Set(prev)
      next.delete(id)
      return next
    })
  }, [onDeleteMessage])

  // 扁平消息 → 轮次分组（回复按 batch 分组为分支）
  const turns = useMemo<Turn[]>(() => {
    const result: Turn[] = []
    for (const m of messages) {
      if (m.role === 'user') {
        result.push({ user: m, replies: [], batches: [], items: [m], tools: [] })
      } else if (m.role === 'assistant') {
        const last = result[result.length - 1]
        if (last) {
          last.replies.push(m)
          last.items.push(m)
        } else {
          result.push({ user: null, replies: [m], batches: [], items: [m], tools: [] })
        }
      } else if (m.role === 'tool') {
        // Agent 引擎写入的工具记录：留在同一轮，供持久化后按 Agent 卡片复原
        const last = result[result.length - 1]
        if (last) {
          last.tools.push(m)
          last.items.push(m)
        } else {
          result.push({ user: null, replies: [], batches: [], items: [m], tools: [m] })
        }
      }
    }
    for (const t of result) t.batches = groupBatches(t.replies)
    return result
  }, [messages])

  // 实时流作为虚拟批次挂到最后一轮（新发送：唯一批次；分支重跑：追加为最新批次）
  const renderedTurns: Turn[] = useMemo(() => {
    if (!liveColumns) return turns
    const virtualReplies: MessageRecord[] = liveColumns.map((c, i) => ({
      id: `live-${i}`,
      conversationId: '',
      role: 'assistant',
      content: c.content,
      provider: c.providerId,
      model: c.model,
      status: c.status,
      parentId: null,
      createdAt: Date.now()
    }))
    // 只替换末轮，其余轮次复用引用，避免流式每帧把所有轮次和 batches 数组都复制一遍
    const copy = turns.slice()
    const last = copy[copy.length - 1]
    if (last && last.user && last.replies.length === 0) {
      copy[copy.length - 1] = { ...last, batches: [virtualReplies] }
    } else if (last) {
      copy[copy.length - 1] = { ...last, batches: [...last.batches, virtualReplies] }
    } else {
      copy.push({ user: null, replies: virtualReplies, batches: [virtualReplies], items: virtualReplies, tools: [] })
    }
    return copy
  }, [turns, liveColumns])

  // Agent 实时卡片作为末条虚拟项（与轮次共用同一个滚动/虚拟化容器，保证是同一条消息流）
  const liveAgentCards = agentLive && agentLive.length > 0 ? agentLive : null
  const listCount = renderedTurns.length + (liveAgentCards ? 1 : 0)

  // 虚拟化：每轮一个虚拟项，只渲染可视区 + overscan，避免长对话 DOM 线性增长
  // 复用 V3-Eng-2 模式：measureElement 动态高度 + isNearBottom/shouldStickToBottom 滚底决策
  const virtualizer = useVirtualizer({
    count: listCount,
    getScrollElement: () => scrollBoxRef.current,
    // P2：塞进摘要/检查器之前先补稳定 key——旧实现只靠索引，轮次一插入或重载（临时消息换真 id、
    // 实时卡片出现/消失）measureElement 的尺寸缓存就会串到别的轮次上，虚拟列表会跳高度。
    // key 与 `buildTurnBoundaries` 的 key 同源：该轮首条消息 id；实时 Agent 卡片固定一档。
    getItemKey: (index) => {
      if (index >= renderedTurns.length) return 'agent-live'
      return renderedTurns[index]?.items[0]?.id ?? `turn-${index}`
    },
    estimateSize: () => 200,
    overscan: 4,
    measureElement: (el) => {
      return el instanceof HTMLElement ? el.getBoundingClientRect().height : 200
    }
  })

  // 搜索跳转定位：messages 加载后找到匹配消息所在 turn，滚到居中 + 临时高亮 2s
  useEffect(() => {
    if (!focusMessageId || messages.length === 0) return
    const idx = renderedTurns.findIndex(
      (t) => t.user?.id === focusMessageId || t.replies.some((r) => r.id === focusMessageId)
    )
    if (idx < 0) return
    virtualizer.scrollToIndex(idx, { align: 'center' })
    setHighlightMsgId(focusMessageId)
    const timer = setTimeout(() => setHighlightMsgId(null), 2000)
    return () => clearTimeout(timer)
  }, [focusMessageId, focusMessageNonce, messages, renderedTurns, virtualizer])

  /**
   * P2：done 之后聚焦到本轮摘要。
   * 轮次映射（`runsByTurn`）可能比 settle 信号晚一拍（刚读库），所以没命中就等下一次渲染再试；
   * 命中一次后按 requestId 记忆，避免轮次重排时反复抢滚动位置。
   */
  useEffect(() => {
    if (!focusRunRequestId || !runsByTurn) return
    if (focusedRunIdRef.current === focusRunRequestId) return
    const idx = renderedTurns.findIndex((turn, i) => {
      const key = turn.items[0]?.id ?? `turn-${i}`
      return runsByTurn.get(key)?.requestId === focusRunRequestId
    })
    if (idx < 0) return
    focusedRunIdRef.current = focusRunRequestId
    virtualizer.scrollToIndex(idx, { align: 'end' })
    setHighlightRunId(focusRunRequestId)
    const timer = setTimeout(() => setHighlightRunId(null), 2500)
    return () => clearTimeout(timer)
  }, [focusRunRequestId, runsByTurn, renderedTurns, virtualizer])

  /** 置顶横幅展开态（默认最多展示 3 条，超出折叠） */
  const [pinsExpanded, setPinsExpanded] = useState(false)
  /** 置顶列表：优先独立查询通道（分页外老置顶也能进横幅），缺省回退已加载消息派生 */
  const pinnedList = useMemo(
    () => pinnedMessages ?? messages.filter((m) => m.pinned),
    [pinnedMessages, messages]
  )
  /** 置顶横幅点击定位：与搜索跳转同口径（滚动居中 + 高亮 2s） */
  const jumpToPinned = useCallback(
    (id: string) => {
      const idx = renderedTurns.findIndex(
        (t) => t.user?.id === id || t.replies.some((r) => r.id === id)
      )
      if (idx < 0) return
      virtualizer.scrollToIndex(idx, { align: 'center' })
      setHighlightMsgId(id)
      trackTimer(() => setHighlightMsgId(null), 2000)
    },
    [renderedTurns, virtualizer, trackTimer]
  )
  /** 置顶横幅拖拽排序：仅非只读且父级提供回调时启用 */
  const canReorderPins = !readonly && !!onReorderPinned
  const [pinDragId, setPinDragId] = useState<string | null>(null)
  const [pinOverId, setPinOverId] = useState<string | null>(null)
  const dropPinnedOn = (targetId: string) => {
    const dragId = pinDragId
    setPinDragId(null)
    setPinOverId(null)
    if (!dragId || !onReorderPinned) return
    const ids = pinnedList.map((m) => m.id)
    const next = movePinnedId(ids, dragId, targetId)
    if (next === ids) return
    onReorderPinned(next)
  }

  /** 批次标识：有 batchId 用 batchId，旧数据退化为下标 */
  const batchKeyOf = (batch: MessageRecord[], idx: number): string => batch[0]?.batchId ?? `legacy:${idx}`

  /** 某轮当前显示的批次下标：优先手动选择，否则最新批次 */
  const activeBatchIndexOf = (turn: Turn, turnKey: string): number => {
    if (turn.batches.length <= 1) return 0
    const want = activeBranchMap[turnKey]
    if (want) {
      const idx = turn.batches.findIndex((b, i) => batchKeyOf(b, i) === want)
      if (idx >= 0) return idx
    }
    return turn.batches.length - 1
  }

  const switchBranch = (turn: Turn, turnKey: string, dir: -1 | 1): void => {
    const cur = activeBatchIndexOf(turn, turnKey)
    const next = cur + dir
    if (next < 0 || next >= turn.batches.length) return
    const key = batchKeyOf(turn.batches[next]!, next)
    setActiveBranchMap((prev) => ({ ...prev, [turnKey]: key }))
  }

  const toggleCompare = (turnKey: string): void => {
    setCompareTurns((prev) => {
      const next = new Set(prev)
      if (next.has(turnKey)) next.delete(turnKey)
      else next.add(turnKey)
      return next
    })
  }

  /** 对比模式点「设为当前」：切激活分支并退出该轮对比 */
  const activateBranch = (turnKey: string, batchKey: string): void => {
    setActiveBranchMap((prev) => ({ ...prev, [turnKey]: batchKey }))
    setCompareTurns((prev) => {
      const next = new Set(prev)
      next.delete(turnKey)
      return next
    })
  }

  // 滚底决策：切会话待滚底标记优先；否则流式追加时按 isAtBottomRef 跟滚
  useEffect(() => {
    const count = listCount
    if (count === 0) return
    const lastIndex = count - 1
    if (pendingScrollBottomRef.current) {
      virtualizer.scrollToIndex(lastIndex, { align: 'end' })
      pendingScrollBottomRef.current = false
      isAtBottomRef.current = true
      return
    }
    if (shouldStickToBottom(false, isAtBottomRef.current, streaming)) {
      virtualizer.scrollToIndex(lastIndex, { align: 'end' })
    }
  }, [listCount, liveColumns, agentLive, streaming, virtualizer])

  /**
   * 子会话返回定位：只认 `restoreTurnAnchor`（其它跳转不传这一项）。
   * 放在滚底 effect 之后——先让「切会话滚底」跑完，再把位置拉回进入子会话前的那一轮。
   * 锚点是轮次 key（与 `run-turn-map.buildTurnBoundaries` 同源），`requestId` 仅兜底；
   * 命中后按 token 记忆，避免父会话消息流变化时反复抢滚动位置。
   */
  const appliedRestoreAnchorRef = useRef<number | null>(null)
  useEffect(() => {
    if (!restoreTurnAnchor || messages.length === 0) return
    if (appliedRestoreAnchorRef.current === restoreTurnAnchor.token) return
    const idx = findTurnIndexByAnchor(renderedTurns, restoreTurnAnchor, runsByTurn)
    if (idx < 0) return
    appliedRestoreAnchorRef.current = restoreTurnAnchor.token
    pendingScrollBottomRef.current = false
    isAtBottomRef.current = false
    setAtBottom(false)
    virtualizer.scrollToIndex(idx, { align: 'center' })
    onRestoreTurnAnchorApplied?.()
  }, [restoreTurnAnchor, messages, renderedTurns, runsByTurn, virtualizer, onRestoreTurnAnchorApplied])

  /** PERF-04：加载更早前记住滚动高度，prepend 后把视口钉回原来的消息（虚拟列表靠 scrollTop 补偿） */
  const olderLoadAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
  const handleScroll = useCallback(() => {
    const el = scrollBoxRef.current
    if (!el) return
    const near = isNearBottom(el.scrollTop, el.scrollHeight, el.clientHeight, 48)
    isAtBottomRef.current = near
    setAtBottom(near)
    setShowJumpTop(el.scrollTop > 300)
    // 靠近顶部且确认还有更早一页 → 触发一次。loadingOlder 是异步 state，同一帧连续 scroll
    // 可能来不及更新，故再用 anchor ref 做同步防重入（prepend 后的 layout effect 里清空）。
    if (el.scrollTop < 48 && hasOlder && !loadingOlder && !olderLoadAnchorRef.current && onLoadOlder) {
      olderLoadAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
      onLoadOlder()
    }
  }, [hasOlder, loadingOlder, onLoadOlder])
  useLayoutEffect(() => {
    const anchor = olderLoadAnchorRef.current
    if (!anchor) return
    olderLoadAnchorRef.current = null
    const el = scrollBoxRef.current
    if (el) el.scrollTop = el.scrollTop + (el.scrollHeight - anchor.scrollHeight)
  }, [messages.length])

  const canSend = targets.length > 0 && targets.every((t) => t.providerId && t.model)
  // P0-4b：首次选中某台模型时自动探一次工具调用能力（3 次请求，计入用户额度）；
  // 已有结论（含「跳过」）只读台账不发请求。四档都只提示，不挡发送。
  const toolCapability = useToolCapabilityAutoProbe(targets[0]?.providerId ?? '', targets[0]?.model ?? '')
  // 空态三分（方案 §5.4）：「没配置」「没拉取」「没启用」必须各说各话，不能都推给「未配置服务商」
  const hasEnabledProvider = providers.some((p) => p.enabled)
  /** 服务商是有的、只是一家都没有模型列表：提示语必须说「去拉取模型」，不能说「去配置服务商」 */
  const noModelsAtAll = hasEnabledProvider && !providers.some((p) => p.enabled && (p.models?.length ?? 0) > 0)
  /** 有缓存模型但一个都没启用：合法意图，但要给出去设置启用的明确指引 */
  const noEnabledModels =
    !noModelsAtAll && hasEnabledProvider && !providers.some((p) => hasUsableModel(p))

  /** 回到底部：滚到最后一轮并标记在底部（恢复流式跟滚） */
  const jumpToBottom = useCallback(() => {
    if (listCount === 0) return
    virtualizer.scrollToIndex(listCount - 1, { align: 'end' })
    isAtBottomRef.current = true
    setAtBottom(true)
  }, [listCount, virtualizer])

  /** 回到首条消息 */
  const jumpToTop = useCallback(() => {
    virtualizer.scrollToIndex(0, { align: 'start' })
  }, [virtualizer])

  /**
   * 导出当前会话为 PNG 长图：
   * 把完整 messages 临时渲染到离屏容器（绕过虚拟化，保证 DOM 完整），
   * 用 html-to-image 截图后触发下载，完成即卸载离屏容器。
   * 超过 500 条仅导出最近 500 条（防 OOM）。
   */
  const handleExportImage = useCallback(async () => {
    if (exportingImage || messages.length === 0) return
    const LIMIT = 500
    const slice = messages.length > LIMIT ? messages.slice(-LIMIT) : messages
    setExportingImage(true)
    try {
      const fileName = `pocketai-${fileTimestamp(Date.now())}.png`
      const width = await readExportImageWidth()
      const dataUrl = await exportConversationAsPng({
        messages: slice,
        truncated: messages.length > LIMIT,
        assistantName: assistantName ?? null,
        fileName,
        t,
        width
      })
      // 缓存供导出拖拽复用（messages 引用变化或导出宽度变化即失效）
      pngCacheRef.current = { dataUrl, fileName, messagesRef: messages, width }
    } catch (e) {
      // §329：改前只 console.error ⇒ 那颗按钮的 spinner 收回、屏上什么都没变，
      // 用户只会当成「点了没反应」（这一路不走 IPC，失败不会变成 {ok:false}，只能自己说话）
      console.error('export image failed', e)
      toast.error(t('chat.exportFail', { e: errText(e, t('common.unknownError')) }))
    } finally {
      setExportingImage(false)
    }
  }, [exportingImage, messages, assistantName, t, toast])

  /** 多选导出长图：复用同一渲染管线，按 selectedIds 顺序过滤 */
  const handleExportSelectedImage = useCallback(async () => {
    if (exportingImage || selectedIds.size === 0) return
    const orderedIds = Array.from(selectedIds)
    const slice: MessageRecord[] = []
    for (const m of messages) {
      if (orderedIds.includes(m.id)) slice.push(m)
    }
    const LIMIT = 500
    const truncated = slice.length > LIMIT
    // §329：取法与整会话那路对齐（`slice(-LIMIT)`）。图里那一行写的是「仅导出最近 500 条」
    // （`chat.exportImageTooLong`，渲染在图上：`utils/export-image.tsx:90`），
    // 改前取的是**前** 500 条 ⇒ 图上那句话与图的内容正好相反。
    const finalSlice = truncated ? slice.slice(-LIMIT) : slice
    setExportingImage(true)
    try {
      const fileName = `pocketai-selected-${fileTimestamp(Date.now())}.png`
      const width = await readExportImageWidth()
      await exportConversationAsPng({
        messages: finalSlice,
        truncated,
        assistantName: assistantName ?? null,
        fileName,
        t,
        width
      })
    } catch (e) {
      console.error('export selected image failed', e)
      toast.error(t('chat.exportFail', { e: errText(e, t('common.unknownError')) }))
    } finally {
      setExportingImage(false)
    }
  }, [exportingImage, selectedIds, messages, assistantName, t, toast])

  /** 长图按钮 pointerdown：有 PNG 缓存时预写拖拽临时文件（无缓存则本次不可拖，退化为点击导出） */
  const handleImageDragPointerDown = useCallback(() => {
    const slot = pngDragRef.current
    const gen = beginDrag(slot)
    const cache = pngCacheRef.current
    if (!cache || cache.messagesRef !== messages) return
    void readExportImageWidth().then((width) => {
      // 宽度已改但还没重新导出：旧图不能拖出去冒充新设置的结果
      if (cache.width !== width) return
      const base64 = cache.dataUrl.split(',')[1] ?? ''
      if (!base64) return
      void window.pocketai.prepareExportDrag({ defaultName: cache.fileName, ext: 'png', content: base64 })
        .then((r) => {
          // 失败/没路径时不 commit：beginDrag 已把这一格清空，未就绪就是「本次不可拖」
          if (r.ok && r.path) commitDrag(slot, gen, r.path)
        })
        .catch(reportIpcError('chat.prepareExportDrag'))
    }).catch(reportIpcError('chat.getUiPrefs'))
  }, [messages])

  /** 长图按钮 dragstart：同步取用本格路径；未就绪（预写未完成/失败）则取消本次拖拽，不影响点击导出 */
  const handleImageDragStart = useCallback((e: React.DragEvent) => {
    const p = pngDragRef.current.path
    if (!p) {
      e.preventDefault()
      return
    }
    window.pocketai.startExportDrag(p)
  }, [])

  /** 多选导出按钮 pointerdown：预构建 Markdown 写临时文件（内容轻量，pointerdown→dragstart 间隙足够） */
  const handleMessagesDragPointerDown = useCallback(() => {
    const slot = mdDragRef.current
    const gen = beginDrag(slot)
    if (!onPrepareMessagesDrag) return
    void onPrepareMessagesDrag(Array.from(selectedIds))
      .then((p) => { commitDrag(slot, gen, p) })
      .catch(reportIpcError('chat.prepareMessagesDrag'))
  }, [onPrepareMessagesDrag, selectedIds])

  /** 多选导出按钮 dragstart：只读自己那一格 */
  const handleMessagesDragStart = useCallback((e: React.DragEvent) => {
    const p = mdDragRef.current.path
    if (!p) {
      e.preventDefault()
      return
    }
    window.pocketai.startExportDrag(p)
  }, [])

  // 会话内搜索命中列表（按消息顺序）
  const matchIds = useMemo(() => findMatchIds(messages, searchKeyword), [messages, searchKeyword])

  // 关键词变化时重置到第一个命中
  useEffect(() => {
    setCurMatchIdx(0)
  }, [searchKeyword])

  // 跳转到第 dir 个命中（dir=1 下一个，-1 上一个，循环）
  const gotoMatch = useCallback(
    (dir: 1 | -1) => {
      if (matchIds.length === 0) return
      setCurMatchIdx((prev) => {
        const next = (prev + dir + matchIds.length) % matchIds.length
        const mid = matchIds[next]
        if (!mid) return prev
        const idx = renderedTurns.findIndex(
          (t) => t.user?.id === mid || t.replies.some((r) => r.id === mid)
        )
        if (idx >= 0) {
          virtualizer.scrollToIndex(idx, { align: 'center' })
          setHighlightMsgId(mid)
          trackTimer(() => setHighlightMsgId(null), 2000)
        }
        return next
      })
    },
    [matchIds, renderedTurns, virtualizer, trackTimer]
  )

  // 点击引用条：跳转到被引用消息并临时高亮
  const onJumpToReply = useCallback((targetId: string) => {
    const idx = renderedTurns.findIndex(
      (t) => t.user?.id === targetId || t.replies.some((r) => r.id === targetId)
    )
    if (idx >= 0) {
      virtualizer.scrollToIndex(idx, { align: 'center' })
      setHighlightMsgId(targetId)
      trackTimer(() => setHighlightMsgId(null), 2000)
    }
  }, [renderedTurns, virtualizer, trackTimer])

  // 打开搜索并聚焦输入框
  const openSearch = useCallback(() => {
    setSearchOpen(true)
    trackTimer(() => searchInputRef.current?.focus(), 0)
  }, [trackTimer])

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    setSearchKeyword('')
    setCurMatchIdx(0)
  }, [])

  // 搜索快捷键：Ctrl/Cmd+F 打开；打开后 Enter 下一个 / Shift+Enter 上一个 / Esc 关闭
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey
      if (mod && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        openSearch()
        return
      }
      if (!searchOpen) return
      if (e.key === 'Escape') {
        e.preventDefault()
        closeSearch()
      } else if (e.key === 'Enter') {
        e.preventDefault()
        gotoMatch(e.shiftKey ? -1 : 1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [searchOpen, openSearch, closeSearch, gotoMatch])

  // 每条回答「到本条为止的会话累计 token」（账单口径与 sumMessagesUsage 一致，含分支重跑全部批次）
  const sessionUpTo = useMemo(() => cumulativeTokensByMessage(messages), [messages])
  // 气泡的本地/云端标签必须看服务商类型，不能看 provider id（Ollama 的 id 是 UUID）
  const providerTypeById = useMemo(
    () => new Map(providers.map((p) => [p.id, p.type] as const)),
    [providers]
  )

  // 只读子会话（B133）：消息区所有「改对话历史/状态」的入口一律不挂——
  // 消息卡的删除/重跑/回复/星标/置顶/提醒/勾选、分支对比删除、跟进 chip 发消息、存为 runbook。
  // 各子组件都按 props 是否提供来渲染按钮与右键项，故传 undefined 即整条入口消失（含右键菜单），
  // 不必在 handler 层逐个补 if(readonly)。导航类（跳转引用/切分支/打开子会话/返回父级）与复制导出保留。
  const rwToggleSelect = readonly ? undefined : toggleSelect
  const rwDeleteOne = readonly ? undefined : handleDeleteOne
  const rwReply = readonly ? undefined : handleReply
  const rwToggleStar = readonly ? undefined : onToggleStar
  const rwTogglePin = readonly ? undefined : onTogglePin
  const rwRegenerate = readonly ? undefined : onRegenerate
  const rwRemind = readonly ? undefined : onRemind
  const rwSaveRunbook = readonly ? undefined : onSaveRunAsRunbook

  return (
    <div className="flex-1 flex flex-col min-w-0">
      {/* 顶部模型选择栏 */}
      <div className="shrink-0 min-h-14 flex items-center px-4 border-b border-[var(--color-border)] py-1.5">
        <ModelSelector
          providers={providers}
          targets={targets}
          onChange={onTargetsChange}
          disabled={streaming}
        />
        {onRetrySessionStats && (
          <ChatSessionStats
            stats={sessionStats}
            unread={sessionStatsUnread}
            onRetry={onRetrySessionStats}
          />
        )}
        {onApplyRunbook && (
          <RunbookPanel
            onApply={onApplyRunbook}
            assistantId={assistant?.id}
            onSaveCurrentConversation={onSaveConversationAsRunbook}
          />
        )}
        <button
          onClick={openSearch}
          className="ml-auto p-1.5 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)] transition-colors"
          title={t('chatview.searchInConversation')}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
        </button>
        {/* 系统提示词覆盖：会话级临时覆盖助手全局提示词 */}
        {onSetSystemPromptOverride && (
          <button
            onClick={() => { setSysOverrideText(systemPromptOverride ?? ''); setSysOverrideOpen(true) }}
            className="ml-1 p-1.5 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)] transition-colors"
            title={t('chat.sysOverride.button')}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            </svg>
          </button>
        )}
        <button
          onClick={() => void handleExportImage()}
          draggable
          onPointerDown={handleImageDragPointerDown}
          onDragStart={handleImageDragStart}
          disabled={exportingImage || messages.length === 0}
          className="ml-1 p-1.5 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)] transition-colors disabled:opacity-40"
          title={exportingImage ? t('chat.exportingImage') : t('chat.exportImageDrag')}
        >
          {exportingImage ? (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="animate-spin">
              <path d="M21 12a9 9 0 1 1-6.219-8.56" />
            </svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <circle cx="9" cy="9" r="2" />
              <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
            </svg>
          )}
        </button>
        {/* 上下文管理 P2：手动压缩 / 清空对话（只读子会话不挂） */}
        {!readonly && (onCompactContext || onClearConversation) && (
          <>
            {compactedCount > 0 && onUncompactContext && (
              <button
                data-testid="chat-uncompact"
                onClick={onUncompactContext}
                disabled={streaming || compacting || clearing}
                className="ml-1 px-1.5 py-0.5 rounded-full text-[10px] leading-none border border-[var(--color-border)] text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)] transition-colors disabled:opacity-40"
                title={t('chat.compactedHint')}
              >
                {t('chat.compactedBadge', { n: compactedCount })}
              </button>
            )}
            {onCompactContext && (
              <button
                data-testid="chat-compact-context"
                onClick={onCompactContext}
                disabled={streaming || compacting || clearing || messages.length === 0}
                className="ml-1 p-1.5 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)] transition-colors disabled:opacity-40"
                title={compacting ? t('chat.compacting') : t('chat.compactHint')}
                aria-label={t('chat.compactContext')}
              >
                {compacting ? (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="animate-spin">
                    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                  </svg>
                ) : (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="4 14 10 14 10 20" />
                    <polyline points="20 10 14 10 14 4" />
                    <line x1="14" y1="10" x2="21" y2="3" />
                    <line x1="3" y1="21" x2="10" y2="14" />
                  </svg>
                )}
              </button>
            )}
            {onClearToolResults && (
              <button
                data-testid="chat-clear-tool-results"
                onClick={onClearToolResults}
                disabled={streaming || compacting || clearing || clearingToolResults || messages.length === 0}
                className="ml-1 p-1.5 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text)] transition-colors disabled:opacity-40"
                title={clearingToolResults ? t('chat.clearingToolResults') : t('chat.clearToolResults')}
                aria-label={t('chat.clearToolResults')}
              >
                {clearingToolResults ? (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="animate-spin">
                    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                  </svg>
                ) : (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m7 21-4-4 11-11 4 4-11 11z" />
                    <path d="M22 21H7" />
                    <path d="m5 17 5-5" />
                  </svg>
                )}
              </button>
            )}
            {onClearConversation && (
              <button
                data-testid="chat-clear-conversation"
                onClick={onClearConversation}
                disabled={streaming || compacting || clearing || messages.length === 0}
                className="ml-1 p-1.5 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-danger)] transition-colors disabled:opacity-40"
                title={clearing ? t('chat.clearing') : t('chat.clearConversation')}
                aria-label={t('chat.clearConversation')}
              >
                {clearing ? (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="animate-spin">
                    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                  </svg>
                ) : (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 6h18" />
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                  </svg>
                )}
              </button>
            )}
          </>
        )}
      </div>

      {/* P1-3a 续跑入口：只认主进程的只读候选（打开会话时 runtime 镜像会被清掉，不能当事实源） */}
      {resumeCandidate && (
        <div
          data-testid="chat-resume-banner"
          className="shrink-0 flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 border-b border-[var(--color-border)] bg-[var(--color-hover-overlay)]"
        >
          <div className="min-w-0 flex-1">
            <div className="text-[12px] text-[var(--color-text)]">
              {/* kind 是闭合二值联合：逐分支字面量取词，不把键名当实参（i18n 门禁口径） */}
              {resumeCandidate.kind === 'failed'
                ? t('chat.resume.failedTitle', { step: resumeCandidate.nextStep })
                : t('chat.resume.title', { step: resumeCandidate.nextStep })}
            </div>
            <div className="text-[11px] text-[var(--color-text-muted)] mt-0.5">
              {resumeCandidate.state === 'blocked' && resumeCandidate.code
                ? t(RESUME_BLOCK_TEXT_KEYS[resumeCandidate.code])
                : resumeCandidate.kind === 'failed'
                  ? t('chat.resume.failedHint')
                  : t('chat.resume.hint')}
            </div>
          </div>
          <button
            data-testid="chat-resume-action"
            className="btn-primary text-[11px] py-1 px-2.5 shrink-0 disabled:opacity-50"
            disabled={resumeCandidate.state !== 'ready' || !!resumeBusy || !!streaming}
            onClick={onResume}
          >
            {resumeBusy
              ? t('chat.resume.resuming')
              : resumeCandidate.kind === 'failed'
                ? t('chat.resume.failedAction')
                : t('chat.resume.action')}
          </button>
        </div>
      )}

      {/* 单价读取失败提示 */}
      {pricingUnread && (
        <div className="px-3 py-2 border-b border-[var(--color-border)]">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <LoadFailNotice what={t('chat.pricing')} msg={pricingUnread.error} />
            <button
              data-testid="pricing-retry"
              className="btn-ghost text-[11px] py-0.5 px-2 shrink-0"
              onClick={() => window.pocketai.getUsagePricing().then((v) => {
                if (hasIpcFailed(v)) {
                  setPricingUnread({ error: ipcFailText(v, t('common.unknownError')) })
                  return
                }
                setPricingUnread(null)
                setPricing(v)
              }).catch((e) => {
                setPricingUnread({ error: errText(e, t('common.unknownError')) })
                reportIpcError('chat.getUsagePricing')(e)
              })}
            >
              {t('agent.retryRead')}
            </button>
          </div>
        </div>
      )}

      {/* 会话内搜索条 */}
      {searchOpen && (
        <div className="shrink-0 flex items-center gap-2 px-4 py-2 border-b border-[var(--color-border)] bg-[var(--color-hover-overlay)]">
          <input
            ref={searchInputRef}
            value={searchKeyword}
            onChange={(e) => setSearchKeyword(e.target.value)}
            placeholder={t('chatview.searchPlaceholder')}
            className="flex-1 min-w-0 px-2 py-1 text-sm rounded border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text)] outline-none focus:border-[var(--color-text-weak)]"
          />
          <span className="text-xs text-[var(--color-text-muted)] whitespace-nowrap tabular-nums">
            {matchIds.length === 0 ? '0/0' : `${curMatchIdx + 1}/${matchIds.length}`}
          </span>
          <button
            onClick={() => gotoMatch(-1)}
            disabled={matchIds.length === 0}
            className="p-1 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-sidebar)] disabled:opacity-30"
            title={t('chatview.searchPrev')}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m18 15-6-6-6 6" />
            </svg>
          </button>
          <button
            onClick={() => gotoMatch(1)}
            disabled={matchIds.length === 0}
            className="p-1 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-sidebar)] disabled:opacity-30"
            title={t('chatview.searchNext')}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          <button
            onClick={closeSearch}
            className="p-1 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-sidebar)]"
            title={t('common.close')}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}

      {/* 置顶横幅：会话内钉住的关键消息（固定不随滚动，最多 3 条超出折叠；非只读可拖拽排序） */}
      {(pinnedList.length > 0 || pinnedReadErr) && (
        <div className="shrink-0 border-b border-[var(--color-border)] bg-[var(--color-sidebar)] px-4 py-1.5">
          <div className="max-w-5xl mx-auto flex flex-col gap-1">
            {pinnedReadErr && (
              <div role="alert" className="flex items-center gap-2 text-[11px] text-[var(--color-danger)]">
                <span className="min-w-0 break-words">{t('chat.pinnedLoadFail', { msg: pinnedReadErr })}</span>
                {onRetryPinned && (
                  <button
                    onClick={onRetryPinned}
                    className="shrink-0 underline text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                  >
                    {t('chat.pinRetry')}
                  </button>
                )}
              </div>
            )}
            {(pinsExpanded ? pinnedList : pinnedList.slice(0, 3)).map((m) => (
              <div
                key={m.id}
                data-pin-id={m.id}
                className={`flex items-center gap-2 text-[11px] group/pin rounded ${
                  canReorderPins ? 'cursor-grab active:cursor-grabbing' : ''
                } ${pinDragId === m.id ? 'opacity-50' : ''} ${
                  pinOverId === m.id && pinDragId && pinDragId !== m.id
                    ? 'ring-1 ring-[var(--color-accent)]'
                    : ''
                }`}
                draggable={canReorderPins}
                onDragStart={
                  canReorderPins
                    ? (e) => {
                        e.dataTransfer.effectAllowed = 'move'
                        e.dataTransfer.setData('text/plain', m.id)
                        setPinDragId(m.id)
                      }
                    : undefined
                }
                onDragOver={
                  canReorderPins
                    ? (e) => {
                        e.preventDefault()
                        e.dataTransfer.dropEffect = 'move'
                        setPinOverId((prev) => (prev === m.id ? prev : m.id))
                      }
                    : undefined
                }
                onDragLeave={
                  canReorderPins
                    ? () => setPinOverId((prev) => (prev === m.id ? null : prev))
                    : undefined
                }
                onDrop={
                  canReorderPins
                    ? (e) => {
                        e.preventDefault()
                        dropPinnedOn(m.id)
                      }
                    : undefined
                }
                onDragEnd={
                  canReorderPins
                    ? () => {
                        setPinDragId(null)
                        setPinOverId(null)
                      }
                    : undefined
                }
              >
                {canReorderPins && (
                  <span
                    aria-hidden
                    title={t('chat.pinDragHint')}
                    className="shrink-0 text-[var(--color-text-muted)] select-none"
                  >
                    ⋮⋮
                  </span>
                )}
                <button
                  onClick={() => jumpToPinned(m.id)}
                  className="flex-1 min-w-0 text-left flex items-center gap-1.5 text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
                  title={m.content}
                >
                  <span className="shrink-0">📌</span>
                  <span className="shrink-0">{m.role === 'user' ? t('chat.you') : t('chat.assistant')}:</span>
                  <span className="truncate">{m.content.replace(/\s+/g, ' ').slice(0, 80)}</span>
                </button>
                {!readonly && (
                  <button
                    onClick={() => rwTogglePin?.(m.id, false)}
                    title={t('chat.unpin')}
                    aria-label={t('chat.unpin')}
                    className="shrink-0 opacity-0 group-hover/pin:opacity-100 text-[var(--color-text-muted)] hover:text-[var(--color-danger)] transition-opacity"
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
            {!pinsExpanded && pinnedList.length > 3 && (
              <button
                onClick={() => setPinsExpanded(true)}
                className="self-start text-[11px] text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
              >
                {t('chat.morePinned', { n: pinnedList.length - 3 })}
              </button>
            )}
          </div>
        </div>
      )}

      {/* 批量操作栏（选中消息时显示；只读子会话不出现） */}
      {!readonly && selectedIds.size > 0 && (
        <div className="shrink-0 flex items-center gap-3 px-4 py-2 border-b border-[var(--color-border)] bg-[var(--color-hover-overlay)]">
          <span className="text-xs text-[var(--color-text-muted)]">
            {t('chatview.selectedCount', { n: selectedIds.size })}
          </span>
          <button
            onClick={selectAll}
            className="text-xs px-2 py-1 rounded text-[var(--color-text)] hover:bg-[var(--color-sidebar)] transition-colors"
          >
            {t('common.selectAll')}
          </button>
          <button
            onClick={handleCopySelected}
            className="text-xs px-2 py-1 rounded text-[var(--color-text)] hover:bg-[var(--color-sidebar)] transition-colors"
          >
            {t('common.copySelected')}
          </button>
          {onExportMessages && (
            <button
              onClick={() => onExportMessages(Array.from(selectedIds))}
              draggable={!!onPrepareMessagesDrag}
              onPointerDown={handleMessagesDragPointerDown}
              onDragStart={handleMessagesDragStart}
              title={t('chatview.exportSelectedDrag')}
              className="text-xs px-2 py-1 rounded text-[var(--color-text)] hover:bg-[var(--color-sidebar)] transition-colors"
            >
              {t('chatview.exportSelected')}
            </button>
          )}
          <button
            onClick={() => void handleExportSelectedImage()}
            disabled={exportingImage}
            title={t('chat.exportImageDrag')}
            className="text-xs px-2 py-1 rounded text-[var(--color-text)] hover:bg-[var(--color-sidebar)] transition-colors disabled:opacity-50"
          >
            {t('chatview.exportSelectedImage')}
          </button>
          {onBatchToggleStar && (
            <button
              onClick={handleBatchStar}
              className="text-xs px-2 py-1 rounded text-[var(--color-text)] hover:bg-[var(--color-sidebar)] transition-colors"
            >
              {allSelectedStarred ? t('common.unstarSelected') : t('common.starSelected')}
            </button>
          )}
          <button
            onClick={handleDeleteSelected}
            className="text-xs px-2 py-1 rounded text-[var(--color-danger)] hover:bg-[var(--color-danger-bg)] transition-colors"
          >
            {t('common.deleteSelected')}
          </button>
          <button
            onClick={clearSelection}
            className="text-xs px-2 py-1 rounded text-[var(--color-text-muted)] hover:bg-[var(--color-sidebar)] transition-colors ml-auto"
          >
            {t('common.cancel')}
          </button>
        </div>
      )}

      {/* 消息流（虚拟化：每轮一个虚拟项，只渲染可视区 + overscan） */}
      <div ref={scrollBoxRef} onScroll={handleScroll} className="flex-1 overflow-y-auto relative">
        <div className="max-w-5xl mx-auto px-4 py-5">
          {/* run 索引读失败：读不到 ≠ 没有运行，屏上要留一句（细则见 P2 台账） */}
          {runsUnread && (
            <div className="mb-2 text-[11px] text-[var(--color-danger)]" data-testid="chat-run-index-unread">
              {t('agent.runSummaryUnread', { reason: runsUnread })}
            </div>
          )}
          {/* §437：本轮文件变更（fs.write / fs.apply_patch 尚未还原的快照），单一实例放在虚拟列表之外；
              shell / MCP 无快照不可回滚，由面板内文案说明。消息数变化时重新拉清单。 */}
          {!readonly && !messagesLoading && (
            <FileChangesPanel reloadKey={`${messages[0]?.conversationId ?? 'none'}:${listCount}`} />
          )}
          {messagesLoading ? (
            <MessagesSkeleton />
          ) : listCount === 0 ? (
            <div className="flex flex-col items-center justify-center min-h-72 text-center px-6 py-6">
              <div className="text-4xl mb-3">🎒</div>
              {assistantName && <p className="font-serif text-base text-[var(--color-text)] font-semibold">{assistantName}</p>}
              {welcomeMessage ? (
                <p className="text-sm text-[var(--color-text-muted)] mt-2 max-w-md leading-relaxed whitespace-pre-wrap">
                  {welcomeMessage}
                </p>
              ) : (
                <p className="text-sm text-[var(--color-text-muted)] mt-2">{t('chatview.start')}</p>
              )}
              <p className="text-[11px] text-[var(--color-text-muted)] mt-3">
                {t('chatview.hint')}
              </p>
              {/* P2-1：起始屏挂备份状态与便携版更新提示（子会话只读面不摆这些入口） */}
              {!readonly && <HomeStatusPanel />}
            </div>
          ) : (
            <div style={{ position: 'relative', height: virtualizer.getTotalSize(), width: '100%' }}>
              {virtualizer.getVirtualItems().map((vi) => {
                // Agent 实时卡片：作为末条虚拟项，与已持久化轮次共用同一容器
                if (vi.index >= renderedTurns.length) {
                  return (
                    <div
                      key="agent-live"
                      data-testid="chat-agent-live"
                      data-index={vi.index}
                      ref={virtualizer.measureElement}
                      className="space-y-3"
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        transform: `translateY(${vi.start}px)`,
                        width: '100%',
                        paddingBottom: 24
                      }}
                    >
                      <AgentLiveStepStrip
                        steps={liveSteps ?? []}
                        deepSearchRunning={deepSearchRunning}
                        className="mb-2"
                      />
                      {liveAgentCards!.map((m) => (
                        <AgentMessageCard key={m.id} m={m} />
                      ))}
                    </div>
                  )
                }
                const turn = renderedTurns[vi.index]
                if (!turn) return null
                const ti = vi.index
                // 与 `run-turn-map.buildTurnBoundaries` 同源：轮次 key = 该轮首条消息 id
                const turnKey = turn.items[0]?.id ?? `turn-${ti}`
                const activeIdx = activeBatchIndexOf(turn, turnKey)
                const activeBatch = turn.batches[activeIdx] ?? []
                const msg = activeBatch[0]! // length === 1 分支内必非空
                const label = activeBatch
                  .map((r) => r.model)
                  .filter(Boolean)
                  .join(' · ')
                // Agent 轮次：tool 记录只由 Agent 引擎写入，出现即按 Agent 卡片复原（避免多步被误画成并行分支）
                const agentCards = turn.tools.length > 0 ? agentCardsOf(turn.items) : null
                const runSummary = runsByTurn?.get(turnKey)
                const comparing = !agentCards && compareTurns.has(turnKey) && turn.batches.length > 1
                // 该轮时间戳：用户消息优先，否则取该轮首条回复
                const turnTs = turn.user?.createdAt ?? turn.replies[0]?.createdAt
                // 日期分隔线：与上一轮不同自然日时在轮顶插入
                const prev = ti > 0 ? renderedTurns[ti - 1] : null
                const prevTs = prev ? (prev.user?.createdAt ?? prev.replies[0]?.createdAt) : null
                const showDateSep = !!turnTs && (!prevTs || isDifferentDay(turnTs, prevTs))
                return (
                  <div
                    key={turnKey}
                    data-index={vi.index}
                    ref={virtualizer.measureElement}
                    className="space-y-4"
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      transform: `translateY(${vi.start}px)`,
                      width: '100%',
                      // pb-6 模拟原 space-y-6 轮次间距（absolute 元素 margin 不生效，用 padding 计入测量高度）
                      paddingBottom: 24
                    }}
                  >
                    {showDateSep && turnTs && (
                      <div className="flex items-center gap-2 my-1">
                        <div className="flex-1 h-px bg-[var(--color-border)]" />
                        <span className="text-[11px] text-[var(--color-text-muted)] whitespace-nowrap">
                          {daySeparatorLabel(turnTs, t)}
                        </span>
                        <div className="flex-1 h-px bg-[var(--color-border)]" />
                      </div>
                    )}
                    {turn.user && (
                      <MessageBubble
                        role="user"
                        content={turn.user.content}
                        messageId={turn.user.id}
                        createdAt={turn.user.createdAt}
                        attachments={turn.user.attachments}
                        replyTo={replyPreview(turn.user.replyToId)}
                        onJumpToReply={onJumpToReply}
                        selected={selectedIds.has(turn.user.id)}
                        highlight={highlightMsgId === turn.user.id}
                        onToggleSelect={rwToggleSelect}
                        onDelete={rwDeleteOne}
                        onReply={rwReply}
                        starred={turn.user.starred}
                        onToggleStar={rwToggleStar}
                        pinned={turn.user.pinned}
                        onTogglePin={rwTogglePin}
                        fromFallback={false}
                        selectMode={selectedIds.size > 0}
                        onRemind={rwRemind}
                      />
                    )}
                    {agentCards ? (
                      <div className="space-y-3" data-testid="chat-agent-turn">
                        {agentCards.map((c) => (
                          <AgentMessageCard
                            key={c.id}
                            m={c}
                            onOpenSubSession={
                              onOpenSubSession
                                ? (id) =>
                                    onOpenSubSession(id, {
                                      turnKey,
                                      requestId: runSummary?.requestId ?? null
                                    })
                                : undefined
                            }
                            resolveSubSessions={resolveDelegateSubSessions}
                          />
                        ))}
                      </div>
                    ) : comparing ? (
                      <BranchCompare
                        batches={turn.batches}
                        activeIndex={activeIdx}
                        onActivate={(bi) => activateBranch(turnKey, batchKeyOf(turn.batches[bi]!, bi))}
                        selectedIds={selectedIds}
                        onToggleSelect={rwToggleSelect}
                        onDelete={rwDeleteOne}
                        pricing={pricing}
                        providers={providers}
                      />
                    ) : activeBatch.length === 1 ? (
                      <MessageBubble
                        role="assistant"
                        content={msg.content}
                        model={msg.model}
                        streaming={msg.status === 'streaming'}
                        messageId={msg.id}
                        createdAt={msg.createdAt}
                        sources={msg.sources ?? undefined}
                        retrieval={msg.retrieval ?? undefined}
                        usage={msg.usage ?? null}
                        contextSnapshot={msg.contextSnapshot ?? undefined}
                        sessionTokensUpTo={sessionUpTo.get(msg.id) ?? null}
                        provider={msg.provider ?? null}
                        providerType={msg.provider ? providerTypeById.get(msg.provider) ?? null : null}
                        pricing={pricing}
                        replyTo={replyPreview(msg.replyToId)}
                        onJumpToReply={onJumpToReply}
                        selected={selectedIds.has(msg.id)}
                        highlight={highlightMsgId === msg.id}
                        onToggleSelect={rwToggleSelect}
                        onDelete={rwDeleteOne}
                        onRegenerate={rwRegenerate}
                        onReply={rwReply}
                        starred={msg.starred}
                        onToggleStar={rwToggleStar}
                        pinned={msg.pinned}
                        onTogglePin={rwTogglePin}
                        fromFallback={fromFallbackIds?.has(msg.id) ?? false}
                        capabilityRefs={capabilityRefsById?.[msg.id]}
                        routeMeta={routeMetaById?.[msg.id]}
                        selectMode={selectedIds.size > 0}
                        onRemind={rwRemind}
                      />
                    ) : activeBatch.length > 1 ? (
                      <ComparisonColumns
                        providers={providers}
                        columns={activeBatch.map((r) => ({
                          providerId: r.provider ?? '',
                          model: r.model ?? '',
                          content: r.content,
                          status: r.status === 'streaming' ? 'streaming' : r.status === 'error' ? 'error' : r.status === 'aborted' ? 'aborted' : 'done'
                        }))}
                        messageIds={activeBatch.map((r) => r.id)}
                        selectedIds={selectedIds}
                        onToggleSelect={rwToggleSelect}
                        onDelete={rwDeleteOne}
                      />
                    ) : null}
                    {/* 跟进推荐 chip：finalMessageId 由主进程 generateSuggestions 定位，此处按 turn.items 最后一条 assistant id 匹配 */}
                    {(() => {
                      const lastAsst = [...turn.items].reverse().find((m) => m.role === 'assistant')
                      const chipList = lastAsst ? suggestionsByMsgId.get(lastAsst.id) : undefined
                      if (!chipList || chipList.length === 0) return null
                      // 只读子会话不挂跟进 chip（点了会发新消息，破坏只读语义）
                      if (readonly) return null
                      // streaming/error/aborted 状态不挂 chip（主进程 generateSuggestions 也跳过了非 done 的 run）
                      if (lastAsst && lastAsst.status !== 'done') return null
                      return (
                        <div className="flex flex-wrap gap-2 mt-2 ml-10">
                          {chipList.map((s, i) => (
                            <button
                              key={i}
                              type="button"
                              className="text-xs px-3 py-1.5 rounded-full border border-[var(--color-border)] hover:bg-[var(--color-surface-hover)] text-[var(--color-text-muted)] transition-colors"
                              onClick={() => onSend(s)}
                            >
                              💡 {s}
                            </button>
                          ))}
                        </div>
                      )
                    })()}
                    {/* P2：本轮记录摘要常驻（检查器后续按需展开，先只挂这一行数字） */}
                    {runSummary && (
                      <AgentRunSummary
                        run={runSummary}
                        highlight={highlightRunId === runSummary.requestId}
                        onOpenSubSession={
                          onOpenSubSession
                            ? (id) => onOpenSubSession(id, { turnKey, requestId: runSummary.requestId })
                            : undefined
                        }
                        onSaveAsRunbook={
                          rwSaveRunbook
                            ? () => rwSaveRunbook(runSummary.requestId)
                            : undefined
                        }
                      />
                    )}
                    {!agentCards && turn.batches.length > 1 && (
                      <BranchNav
                        index={activeIdx}
                        total={turn.batches.length}
                        label={label}
                        comparing={comparing}
                        onToggleCompare={() => toggleCompare(turnKey)}
                        onPrev={() => switchBranch(turn, turnKey, -1)}
                        onNext={() => switchBranch(turn, turnKey, 1)}
                      />
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
        {/* 浮动跳转按钮：回到底部（非底部时）/ 回到顶部（滚动超 300px 时） */}
        {(showJumpTop || !atBottom) && listCount > 0 && (
          <div className="absolute right-4 bottom-4 flex flex-col gap-2 z-20">
            {showJumpTop && (
              <button
                onClick={jumpToTop}
                title={t('chat.jumpToTop')}
                className="w-9 h-9 rounded-full bg-[var(--color-sidebar)] border border-[var(--color-border)] shadow-md flex items-center justify-center text-[var(--color-text-muted)] hover:text-[var(--color-text)] hover:border-[var(--rule-strong)] transition-colors"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m18 15-6-6-6 6"/></svg>
              </button>
            )}
            {!isAtBottomRef.current && (
              <button
                onClick={jumpToBottom}
                title={t('chat.jumpToBottom')}
                className="w-9 h-9 rounded-full bg-[var(--color-text)] text-[var(--color-surface)] shadow-md flex items-center justify-center hover:opacity-90 transition-opacity"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6"/></svg>
              </button>
            )}
          </div>
        )}
      </div>

      {readonly ? (
        <div
          className="shrink-0 px-4 py-3 text-xs text-[var(--color-text-muted)] border-t border-[var(--color-border)] flex items-center gap-3"
          data-testid="chat-sub-session-readonly"
        >
          {onBackToParent && (
            <button
              type="button"
              onClick={onBackToParent}
              data-testid="chat-sub-session-back"
              className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded border border-[var(--color-border)] text-[var(--color-text)] hover:bg-[var(--color-bg-secondary)] transition-colors"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6"/></svg>
              {t('agent.backToParent')}
            </button>
          )}
          <span>{t('agent.subSessionNote')}</span>
        </div>
      ) : (
        <>
          {/* P4 批次 0：零调用提示（迁移自 Agent 壳；判定与展示均为唯一实现）。
              只在落定后出现，且与 Agent 壳同一条口径：MCP 被挡时只说被挡，否则可建议开文本协议 */}
          {noToolCallNotice && !streaming && (
            <div className="shrink-0 px-4">
              <ZeroToolCallNotice
                mcpHeldBack={noToolMcpHeldBack}
                providerId={targets[0]?.providerId ?? ''}
                model={targets[0]?.model ?? ''}
                textProtocolForced={textProtocolForced}
                onClose={() => onCloseNoToolCallNotice?.()}
                onEnableTextProtocol={() => onEnableTextProtocol?.()}
                capability={toolCapability.capability}
                probing={toolCapability.probing}
                probeFailure={toolCapability.failure}
                probeIpcError={toolCapability.ipcError}
                onProbe={toolCapability.probe}
                onStopProbe={toolCapability.stop}
                onSkipProbe={toolCapability.skip}
              />
            </div>
          )}
          <Composer
            streaming={streaming}
            canSend={canSend}
            noModels={noModelsAtAll}
            noEnabledModels={noEnabledModels}
            onSend={onSend}
            onStop={onStop}
            agentMode={agentMode}
            onToggleAgentMode={onToggleAgentMode}
            assistantId={assistant?.id}
            assistant={assistant}
            onAssistantUpdated={onAssistantUpdated}
            providers={providers}
            targets={targets}
            modelExtras={modelExtras}
            queue={queue}
            queueFull={queueFull}
            onQueue={onQueue}
            onInterject={onInterject}
            onDropQueued={onDropQueued}
            onSendQueuedNow={onSendQueuedNow}
            replyTo={replyToMessage ?? null}
            onCancelReply={() => onReply?.(null)}
            draftKey={draftKey ?? ''}
            draft={draft}
            onDraftChange={onDraftChange}
            onDraftCommit={onDraftCommit}
            messages={messages}
          />
        </>
      )}

      {/* 系统提示词覆盖弹层：textarea 预填当前 override，无 override 时灰色显示助手默认预览 */}
      {sysOverrideOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-overlay)]" onClick={() => setSysOverrideOpen(false)}>
          <div className="bg-[var(--color-bg-elevated)] border border-[var(--color-border)] rounded-[var(--radius-lg)] shadow-[var(--shadow-soft)] w-[520px] max-h-[70vh] flex flex-col p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-semibold mb-1">{t('chat.sysOverride.title')}</h3>
            <p className="text-xs text-[var(--color-text-muted)] mb-3">
              {assistant?.systemPrompt ? t('chat.sysOverride.ph') : t('chat.sysOverride.phNoAssistant')}
            </p>
            {!systemPromptOverride && assistant?.systemPrompt && (
              <div className="mb-3 p-2.5 rounded bg-[var(--color-hover-overlay)] text-[11px] text-[var(--color-text-muted)] max-h-24 overflow-y-auto whitespace-pre-wrap">
                {assistant.systemPrompt.slice(0, 500)}{assistant.systemPrompt.length > 500 ? '…' : ''}
              </div>
            )}
            <textarea
              autoFocus
              value={sysOverrideText}
              onChange={(e) => setSysOverrideText(e.target.value)}
              placeholder={t('chat.sysOverride.ph')}
              rows={6}
              className="w-full px-3 py-2 border border-[var(--color-border)] rounded bg-[var(--color-input-bg)] text-sm outline-none focus:border-[var(--color-text-weak)] resize-y"
            />
            <div className="flex gap-2 mt-4 justify-end">
              <button
                onClick={() => { setSysOverrideOpen(false); onSetSystemPromptOverride?.(null) }}
                className="px-3 py-1.5 text-xs border border-[var(--color-border)] rounded hover:bg-[var(--color-hover-overlay)] text-[var(--color-text-muted)]"
              >
                {t('chat.sysOverride.clear')}
              </button>
              <button
                onClick={() => setSysOverrideOpen(false)}
                className="px-3 py-1.5 text-xs border border-[var(--color-border)] rounded hover:bg-[var(--color-hover-overlay)]"
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={() => {
                  const v = sysOverrideText.trim() || null
                  onSetSystemPromptOverride?.(v)
                  setSysOverrideOpen(false)
                }}
                className="px-3 py-1.5 text-xs bg-[var(--color-text)] text-[var(--color-surface)] rounded hover:opacity-90"
              >
                {t('chat.sysOverride.save')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

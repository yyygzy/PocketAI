import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ProviderRecord,
  AssistantRecord,
  ConversationRecord,
  MessageRecord,
  ChatTarget,
  ChatAttachment,
  ChatResumeCandidate,
  ReminderRepeatRule,
  RunToolGrant,
  ChatRouteMeta
} from '../../../../shared/types'
import { MAX_PINNED_MESSAGES_PER_CONVERSATION } from '../../../../shared/types'
import type { RunbookRef } from '../../../../shared/runbook'
import { AssistantRail } from './AssistantRail'
import { AssistantMarket } from './AssistantMarket'
import { ConversationList } from './ConversationList'
import { ChatView } from './ChatView'
import { assistantDisplayName, assistantDisplayWelcome } from '../../utils/assistant-display'
import { LoadFailNotice } from '../../components/LoadFailNotice'
import { Select } from '../../components/Select'
import { useStreamSession } from './useStreamSession'
import { useAgentQueue, MAX_QUEUE_ITEMS } from './useAgentQueue'
import { useZeroToolCallNotice } from './useZeroToolCallNotice'
import { useAgentModelExtras } from './useAgentModelExtras'
import { useAgentRunInsights } from './useAgentRunInsights'
import { isReadonlyConversation } from './sub-session'
import { useConversationLists } from './useConversationLists'
import { useConversationRuntimeStore, useConversationRuntimeSync } from '../../store/conversation-runtime-store'
import { useConversationReadReporter } from './useConversationReadReporter'
import { useAppStore } from '../../store/app-store'
import { APP_SHORTCUT_EVENT, isActiveModuleInstance, type AppShortcutEventDetail } from '../../hooks/useGlobalShortcuts'
import { useI18n } from '../../i18n'
import { useToast } from '../../components/ToastProvider'
import { chatSendFailureText, hasIpcFailed, ipcFailText, logIpcError, reportIpcError, type IpcFailureInput } from '../../utils/ipc'
import { errText } from '../../utils/error'
import { REMINDERS_CHANGED_EVENT } from '../../utils/app-events'
import { useConfirm } from '../../components/ConfirmDialog'
import { buildConversationHtml } from '../../utils/export-html'
import { buildChatSendPayload } from './send-payload'
import { PENDING_AGENT_MODE_KEY, resolveAgentMode } from './agent-mode'
import { buildMessagesMarkdown, safeFileName } from '../../../../shared/export-markdown'
import { enabledModelsOf } from '../../../../shared/provider-models'
import { capSelection, buildBatchExportFiles, finishBatchExport, reportBatchOutcome, BATCH_EXPORT_MAX, BATCH_PDF_MAX } from '../../utils/batch-export'
import { consumePendingUsageJump, USAGE_JUMP_EVENT } from '../settings/usage-jump'
import { consumePendingOpenConversation, OPEN_CONVERSATION_EVENT, type OpenConversationDetail } from '../../utils/palette-nav'
import { buildReminderText, reminderCreatedToastKey } from '../../utils/reminder-presets'
import { importDroppedText, importWarningText } from '../../utils/import-summary'
import { pickDefaultProvider, hasUsableModel, isTargetStillValid } from '../../utils/provider-pick'
import { formatDateTime } from '../../utils/time'

function tempMessage(role: 'user' | 'assistant', content: string, model?: string): MessageRecord {
  return {
    id: `temp-${crypto.randomUUID()}`,
    conversationId: '',
    role,
    content,
    provider: null,
    model: model ?? null,
    status: role === 'assistant' ? 'streaming' : 'done',
    parentId: null,
    createdAt: Date.now()
  }
}

/** §332：多选消息导出的那一份文件名走唯一那把尺子（`safeFileName` 内部裁到 `EXPORT_FILE_NAME_MAX`
 *  并映射 Windows 保留名）。改前两个调用点都是把整条会话标题原样拼进去，而两条通道的入参闸都是
 *  `defaultName: z.string().max(200)` ⇒ 标题一长（rename 那条通道没有长度上限，200 字以上合法）
 *  就整发被 zod 挡：点「导出选中」只剩一句「失败」，拖出那一路直接退化（返回 null、屏上零句）。
 *  与 §330 那批"导出口径只留一处出处"同一个口径——§330 收了批量那一路（`utils/batch-export.ts:86`），这两处是同族余下。 */
const messagesExportName = (title: string, count: number): string => safeFileName(`${title}-${count}`)

export const ChatModule: React.FC = () => {
  const { t } = useI18n()
  const toast = useToast()
  const { confirm, dialog } = useConfirm()
  const [providers, setProviders] = useState<ProviderRecord[]>([])
  const providersRef = useRef<ProviderRecord[]>([])
  providersRef.current = providers
  // §357：服务商清单那一读失败的原因（同 §263 的绘图／翻译页两处）——不判就是"把失败对象当数组写进 state"，
  // 渲染期 `providers.some(...)` 抛 TypeError 把整个应用送进根 error boundary
  const [providersUnread, setProvidersUnread] = useState<{ error?: string } | null>(null)
  const [assistants, setAssistants] = useState<AssistantRecord[]>([])
  // 助手清单那一读失败的原因（§276）：列表停在空值，把"读不到"演成"你一个助手都没建"
  const [assistantsUnread, setAssistantsUnread] = useState<{ error: string } | null>(null)
  const [currentAssistantId, setCurrentAssistantId] = useState<string>('asst-default')
  const [currentConvId, setCurrentConvId] = useState<string | null>(null)
  // 模式 4 降级提示：记录哪些 assistant 消息是 Ollama 明确失败后自动切云端的
  const [fromFallbackIds, setFromFallbackIds] = useState<Set<string>>(new Set())
  // 路线②阶段 4：本轮模板能力引用，按 finalMessageId 记下来供气泡显示（重开/重载后自然清空）
  const [capabilityRefsById, setCapabilityRefsById] = useState<Record<string, RunbookRef[]>>({})
  // 路线④阶段4：本轮路由快照，按消息 id 记下来供气泡上屏路由原因（重开/重载后自然清空）
  const [routeMetaById, setRouteMetaById] = useState<Record<string, ChatRouteMeta>>({})
  /** U-04③：当前会话的直接子会话（委派返回卡按 8 位前缀在这里唯一命中后给入口）。会话切换即重拉，读失败按空处理。 */
  const [childConversations, setChildConversations] = useState<ConversationRecord[]>([])
  useEffect(() => {
    if (!currentConvId) {
      setChildConversations([])
      return
    }
    let alive = true
    void window.pocketai
      .listChildConversations(currentConvId)
      .then((rows) => {
        if (!alive) return
        // 信封失败按"没有子会话"处理：入口只是消失，不弹错误（这不是用户要做成事的路径）
        setChildConversations(hasIpcFailed(rows) || !Array.isArray(rows) ? [] : rows)
      })
      .catch(() => {
        if (alive) setChildConversations([])
      })
    return () => {
      alive = false
    }
  }, [currentConvId])
  /**
   * Agent 模式开关（P0-4b-1）：**按会话落库**（`conversations.agent_mode`，迁移 v57）。
   * 取值以会话记录为准（切会话/重启各自恢复各自的）；`agentModeByConv` 只剩两件事：
   * 尚未建会话的空串键，以及本次点击的乐观值（写库失败回滚）。
   * `agentModeRecord`：当前会话不在列表里（跨助手搜索跳转）时单条读回的那份，避免演成关闭。
   */
  const [agentModeByConv, setAgentModeByConv] = useState<Record<string, boolean>>({})
  const [agentModeRecord, setAgentModeRecord] = useState<{
    id: string
    agentMode?: boolean
    modelLabel?: string | null
    /** P2：子代理会话判定要用的那一格（跨助手跳转时只单条读回这几个字段） */
    parentConversationId?: string | null
    /** 上下文管理 P2：手动压缩覆盖条数（已压缩徽标用） */
    contextSummaryCoveredIds?: string[] | null
  } | null>(null)
  const [messages, setMessages] = useState<MessageRecord[]>([])
  /** 当前 `messages` 属于哪个会话；与 currentConvId 不一致时一律不渲染（A-1） */
  const [messagesConvId, setMessagesConvId] = useState<string | null>(null)
  const messagesConvIdRef = useRef<string | null>(null)
  const [messagesState, setMessagesState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  /**
   * Iter-64：置顶消息独立查询通道（不依赖已加载分页）。
   * 状态带 convId：切换/新建会话后旧会话的置顶列表立刻失效，不靠各条清空路径记得清。
   */
  const [pinnedState, setPinnedState] = useState<{ convId: string; list: MessageRecord[] } | null>(null)
  const [pinnedErrState, setPinnedErrState] = useState<{ convId: string; msg: string } | null>(null)
  const pinnedSeqRef = useRef(0)
  /**
   * PERF-04：首屏仍走 MESSAGE_LIST（保持 §309 闸门与全部挂载用例的桩不变），
   * 「加载更早」才走游标分页。hasOlder 由首屏条数是否触顶决定，loadOlder 返回是否还有更早。
   */
  const [hasOlder, setHasOlder] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const PAGE_SIZE = 200
  /** P2：run 索引刷新令牌——`onStreamsSettled` 主动 +1，跑完一轮数字才不会停在上一轮 */
  const [runsRefresh, setRunsRefresh] = useState(0)
  /** P2：刚跑完的那一轮 requestId（done 时下传 ChatView，聚焦该轮摘要） */
  const [focusRunRequestId, setFocusRunRequestId] = useState<string | null>(null)
  /**
   * P2：子会话返回锚点（只由聊天壳的返回入口设置）。
   * 其它导航路径（侧栏/命令面板/搜索跳转/用量跳转）都不设置，保持原行为。
   */
  const [subReturnAnchor, setSubReturnAnchor] = useState<{
    token: number
    parentId: string
    turnKey: string
    requestId?: string | null
  } | null>(null)
  /** 进入子会话时记下的来源（child + parent + 轮次 key），返回时先校验是不是同一条来源 */
  const subReturnFromRef = useRef<{
    childId: string
    parentId: string
    turnKey: string
    requestId?: string | null
  } | null>(null)
  const subReturnTokenRef = useRef(0)
  // 消息那一读失败的原因（V4-Iter-250）：不写这句，屏上留着的是上一条会话或空列表，两种都像「这里没消息」
  const [msgsReadErr, setMsgsReadErr] = useState<string | null>(null)
  const [replyToMessage, setReplyToMessage] = useState<MessageRecord | null>(null)
  const [targets, setTargets] = useState<ChatTarget[]>([])
  const [marketOpen, setMarketOpen] = useState(false)
  const [marketDetailId, setMarketDetailId] = useState<string | undefined>(undefined)
  /** 搜索跳转定位的消息 id（传给 ChatView）；nonce 让同一条消息第二次点击也能重新滚动/高亮 */
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null)
  const [focusMessageNonce, setFocusMessageNonce] = useState(0)
  /** 上下文管理 P2：手动压缩/清空对话/清除旧工具结果的在飞标记（禁用按钮 + 转圈） */
  const [compactingContext, setCompactingContext] = useState(false)
  const [clearingConversation, setClearingConversation] = useState(false)
  const [clearingToolResults, setClearingToolResults] = useState(false)
  /** 当前会话已加载的草稿文本（切会话同步清空，异步加载后回填） */
  const [activeDraft, setActiveDraft] = useState('')
  /**
   * P1-5：套用模板时带过来的**本轮**工具授权草稿。
   * 只跟随紧随其后的那一次 Agent 发送；换会话/清空输入/开非 Agent 发送都会丢弃。
   * 这里存的只是用户勾选意图，run 启动前主进程还会按助手基线逐条复核（不可信输入）。
   */
  const [runbookGrant, setRunbookGrant] = useState<RunToolGrant | null>(null)
  /** 草稿那一读失败的原因（§264 第五面）：读不到时输入框是空的，但那不是"这条没存过草稿" */
  const [draftUnread, setDraftUnread] = useState<{ error?: string } | null>(null)

  const assistantIdRef = useRef('asst-default')
  const currentConvRef = useRef<string | null>(null)
  currentConvRef.current = currentConvId
  /** P4 批次 0：运行中排队/插队迁到对话壳，host 需要的「此刻」取值全部走 ref */
  const agentModeRef = useRef(false)
  const queueSendRef = useRef<(text: string, attachments: ChatAttachment[], clientRef: string) => void>(() => {})
  /** 最近一次队列自动发送是否被主进程拒绝（由 onChatSendFailed 置位） */
  const queueSendFailedRef = useRef(false)
  const queueAckRef = useRef<(clientRef: string) => void>(() => {})
  const queueSettleRef = useRef<(convId: string, requestId: string, autoSend: boolean) => void>(() => {})
  // useConversationLists 在 loadMessages 定义之前就要拿到自动选中回调：
  // 用 ref 转发，避免把 hook 调用顺序整个重排。
  const loadMessagesRef = useRef<(convId: string) => void>(() => {})
  const handleAutoSelect = useCallback((id: string) => {
    // 异步回调发生在下一次 render 之前，ref 必须同步更新，否则 loadMessages 的归属守卫会误判。
    currentConvRef.current = id
    setCurrentConvId(id)
    loadMessagesRef.current(id)
  }, [])
  // §260：会话／归档／分组这三发读连同「失败对象绝不进 state」的收口一起抽到 hook 里
  const {
    conversations,
    setConversations,
    archivedConversations,
    setArchivedConversations,
    groups,
    setGroups,
    conversationsUnread,
    archivedUnread,
    groupsUnread,
    listState,
    reloadConversations
  } = useConversationLists({ assistantIdRef, currentConvRef, onAutoSelect: handleAutoSelect })
  const activeModule = useAppStore((s) => s.activeModule)
  // B-2：运行态镜像（快照 + 增量），侧栏与对话页都从这里读；不再看 conversations.status（D7）
  useConversationRuntimeSync()
  // B-4：读态上报（聚焦 + 可见才清未读；锁屏由主进程再判一次），每个窗口各报自己的。
  // 模块是保活隐藏而不是卸载（Workspace display:none），所以「切到别的模块」必须显式报 null，
  // 否则主进程会一直当这个会话「可见」。
  useConversationReadReporter(activeModule === 'chat' ? currentConvId : null)
  // 用户打开会话即视为「看到过这次失败/中断」：主进程清角标成功后同步移除本地镜像
  useEffect(() => {
    if (!currentConvId) return
    const rt = useConversationRuntimeStore.getState().byConversation[currentConvId]
    if (!rt || (rt.state !== 'failed' && rt.state !== 'interrupted')) return
    window.pocketai
      .clearChatRuntimeFailure(currentConvId)
      .then((r) => {
        if (hasIpcFailed(r)) {
          logIpcError('chat.clearRuntimeFailure', r.error)
          return
        }
        useConversationRuntimeStore.getState().apply({ ...rt, state: 'idle', at: Date.now() })
      })
      .catch(reportIpcError('chat.clearRuntimeFailure'))
  }, [currentConvId])
  /** Agent 模式取值：记录优先，`agentModeByConv` 只做空串键与乐观覆盖（见上方说明） */
  const agentMode = resolveAgentMode(
    currentConvId,
    agentModeRecord ? [...conversations, ...archivedConversations, agentModeRecord] : [...conversations, ...archivedConversations],
    agentModeByConv
  )
  agentModeRef.current = agentMode
  /**
   * P2：每轮运行摘要。只在工具有效会话读库（普通会话打开时一次 `agent:list-runs` 都不发）；
   * 映射是纯函数，消息流式变化不会反复打 IPC，`runsRefresh` 由 settle 主动推。
   */
  const {
    runsByTurn,
    unread: runsUnread,
    sessionStats,
    sessionUnread: sessionStatsUnread,
    retrySessionStats
  } = useAgentRunInsights({
    conversationId: currentConvId,
    enabled: agentMode,
    messages,
    refreshToken: runsRefresh
  })
  /**
   * P2：子代理会话只读。判据已搬到 `modules/chat/sub-session.ts`（P4 删除 `useAgentChat` 后的归处），
   * 这里用列表行或跨助手单条读回的那份判定，不依赖 Agent 壳的 hook。
   */
  const currentConvRecord = currentConvId
    ? conversations.find((c) => c.id === currentConvId) ??
      archivedConversations.find((c) => c.id === currentConvId) ??
      (agentModeRecord?.id === currentConvId ? agentModeRecord : null)
    : null
  const subSessionReadonly = isReadonlyConversation(currentConvRecord)
  // A-1：消息只有「属于当前会话且已就绪」才交给 ChatView；加载中交给骨架，避免旧会话消息闪一下
  const visibleMessages =
    messagesConvId === currentConvId && messagesState === 'ready' ? messages : []
  const messagesLoading =
    currentConvId !== null && messagesConvId === currentConvId && messagesState === 'loading'
  // 置顶列表只认当前会话的独立查询结果；未到/失败时交给 ChatView 回退到已加载消息派生
  const pinnedMessagesForView =
    pinnedState && pinnedState.convId === currentConvId ? pinnedState.list : undefined
  const pinnedReadErrForView =
    pinnedErrState && pinnedErrState.convId === currentConvId ? pinnedErrState.msg : null
  // 标记用户是否在切换会话后手动改了模型；若改过则回填不再覆盖
  const userEditedTargetsRef = useRef(false)
  // 草稿防抖句柄 + 最新文本镜像（卸载/关闭时尽力落库）
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const draftTextRef = useRef('')
  // 空会话清理所需镜像：供切换入口的稳定回调读取最新消息/列表（避免 useCallback 闭包陈旧）
  const messagesRef = useRef<MessageRecord[]>([])
  useEffect(() => { messagesRef.current = messages }, [messages])
  const convIndexRef = useRef<Map<string, ConversationRecord>>(new Map())
  useEffect(() => {
    // 这句展开就是 §260 的立项判据：失败对象写进那两份列表时它是 `is not iterable`（hook 保证只写数组）
    const idx = new Map<string, ConversationRecord>()
    for (const c of [...conversations, ...archivedConversations]) idx.set(c.id, c)
    convIndexRef.current = idx
  }, [conversations, archivedConversations])

  /**
   * P4 批次 0：主目标的模型级配置与零调用提示。
   * `useAgentModelExtras` 是唯一读写实现（顶栏徽标与这里的提示都吃同一份读数，不再各读一遍）；
   * 零调用提示的判定/展示同样是唯一实现，Agent 壳也调用同一个 hook。
   */
  const zeroToolNote = useZeroToolCallNotice()
  const primaryTarget = targets[0]
  const modelExtras = useAgentModelExtras(
    primaryTarget?.providerId ?? '',
    primaryTarget?.model ?? '',
    providers
  )
  // 切会话：那句「这一轮没用工具」是上一轮的事实，不该跟着切过去
  useEffect(() => {
    zeroToolNote.clear()
  }, [currentConvId, zeroToolNote.clear])

  // 切会话：列表里没有这一条（跨助手搜索跳转等）就单条读回，
  // 否则"有记录但不在本列表"会被演成关闭，与"记住各会话自己的模式"相悖
  useEffect(() => {
    setAgentModeRecord(null)
    const id = currentConvId
    if (!id || convIndexRef.current.has(id)) return
    let alive = true
    window.pocketai
      .getConversation(id)
      .then((v) => {
        if (!alive || currentConvRef.current !== id) return
        if (hasIpcFailed(v) || !v) return
        setAgentModeRecord({
          id,
          agentMode: v.agentMode,
          modelLabel: v.modelLabel,
          parentConversationId: v.parentConversationId,
          contextSummaryCoveredIds: v.contextSummaryCoveredIds
        })
      })
      .catch(reportIpcError('chat.getConversation'))
    return () => { alive = false }
  }, [currentConvId])

  // 一旦选中了真实会话，就把"未建会话"那格的暂存值清掉：
  // 否则上次空白态里开过 Agent，下次再进空白态会被继承——与"新会话默认关闭"相悖
  useEffect(() => {
    if (!currentConvId) return
    setAgentModeByConv((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, PENDING_AGENT_MODE_KEY)) return prev
      const next = { ...prev }
      delete next[PENDING_AGENT_MODE_KEY]
      return next
    })
  }, [currentConvId])

  const loadSeqRef = useRef(0)
  /** 置顶列表独立读取（同会话身份守卫 + 代次守卫，口径同 loadMessages）；失败只影响横幅，不挡消息渲染 */
  const loadPinnedMessages = useCallback(
    (convId: string) => {
      const seq = ++pinnedSeqRef.current
      return window.pocketai
        .listPinnedMessages(convId)
        .then((v) => {
          if (currentConvRef.current !== convId || seq !== pinnedSeqRef.current) return
          if (hasIpcFailed(v)) {
            setPinnedErrState({ convId, msg: ipcFailText(v, t('common.unknownError')) })
            return
          }
          setPinnedErrState(null)
          setPinnedState({ convId, list: v })
        })
        .catch((e) => {
          if (currentConvRef.current !== convId || seq !== pinnedSeqRef.current) return
          setPinnedErrState({ convId, msg: errText(e) })
          reportIpcError('chat.listPinnedMessages')(e)
        })
    },
    [t, currentConvRef]
  )
  const loadMessages = useCallback(
    (convId: string) => {
      const seq = ++loadSeqRef.current
      // 切到另一个会话：先清空可见消息并进入 loading，避免新响应到达前把旧会话消息画在新会话上
      const switched = messagesConvIdRef.current !== convId
      if (switched) {
        messagesConvIdRef.current = convId
        setMessagesConvId(convId)
        setMessages([])
        setMsgsReadErr(null)
        setPinnedErrState(null)
        setMessagesState('loading')
      }
      // 置顶横幅独立通道随消息加载一起刷新（分页之外的老置顶也能读到）
      void loadPinnedMessages(convId)
      return window.pocketai
        .listMessages(convId)
        .then((v) => {
          // §309：判据抄本文件 loadDraft（:378 成功支／:383 失败支）与 §264 注释（:398）——
          // 「这一发是不是还给当前会话」。不挡就是：点大会话 A 再点 B，A 的迟到响应把 **A 的消息**
          // 画进 B 的屏（侧栏还高亮着 B），或把 A 的"读不到"留在 B 上——两种都是屏上说谎。
          // §309 的身份守卫保持独立一句，源码级闸门按这句的形状扫描；
          // 同会话的代次守卫紧跟其后，拦住"上一轮 finalize 的迟到消息覆盖新一轮"那一发。
          if (currentConvRef.current !== convId) return
          if (seq !== loadSeqRef.current) return
          if (hasIpcFailed(v)) {
            setMsgsReadErr(ipcFailText(v, t('common.unknownError')))
            if (switched) setMessagesState('error')
            return
          }
          setMsgsReadErr(null)
          setMessages(v)
          // PERF-04：首屏正好满一页时认为可能还有更早的（多一发的代价换来不漏历史）
          setHasOlder(v.length >= PAGE_SIZE)
          setMessagesState('ready')
        })
        .catch((e) => {
          if (currentConvRef.current !== convId) return
          if (seq !== loadSeqRef.current) return
          if (switched && currentConvRef.current === convId && messagesConvIdRef.current === convId) {
            setMessagesState('error')
          }
          reportIpcError('chat.listMessages')(e)
        })
    },
    [t, currentConvRef, loadPinnedMessages]
  )
  loadMessagesRef.current = loadMessages

  /**
   * PERF-04：向更早翻页。beforeTs 取当前最早一条的 created_at，返回按 created_at ASC 的
   * 早一页消息；prepend 后去重（同 created_at 的边界消息可能两页都命中），并带身份守卫
   * （§309 同口径：迟到响应不能画进切换后的会话）。
   */
  const loadOlder = useCallback(() => {
    const convId = currentConvRef.current
    if (!convId || !hasOlder || loadingOlder) return
    const oldestTs = messagesRef.current[0]?.createdAt
    if (oldestTs === undefined) return
    setLoadingOlder(true)
    return window.pocketai
      .listMessagePage(convId, oldestTs, PAGE_SIZE)
      .then((v) => {
        if (currentConvRef.current !== convId) return
        if (hasIpcFailed(v)) {
          reportIpcError('chat.listMessagePage')(v)
          setHasOlder(false)
          return
        }
        setMessages((prev) => {
          if (currentConvRef.current !== convId) return prev
          const seen = new Set(prev.map((m) => m.id))
          const older = v.messages.filter((m) => !seen.has(m.id))
          return [...older, ...prev]
        })
        setHasOlder(v.hasMore)
      })
      .catch(reportIpcError('chat.listMessagePage'))
      .finally(() => setLoadingOlder(false))
  }, [currentConvRef, hasOlder, loadingOlder])

  const reloadAssistants = useCallback(() => {
    return window.pocketai.listAssistants('mine').then((v) => {
      if (hasIpcFailed(v)) {
        setAssistantsUnread({ error: ipcFailText(v, t('common.unknownError')) })
        return
      }
      setAssistantsUnread(null)
      setAssistants(v)
    }).catch((e) => {
      setAssistantsUnread({ error: errText(e, t('common.unknownError')) })
      reportIpcError('chat.listAssistants')(e)
    })
  }, [t])

  // 流式会话收口：6 个流式 ref + liveColumns + focusBranch + 事件订阅全部内聚于 hook
  // 解构取稳定回调（useCallback []），避免以对象形式入 useCallback 依赖致其每渲染重建
  const {
    liveColumns, agentStream, agentRunning, liveSteps, focusBranch, isStreaming, getRequestId,
    beginStream, beginAgentStream, failStream, focusNewBranch, abort, stopUnread, getActiveConvs
  } = useStreamSession({
    loadMessages,
    reloadConversations,
    getCurrentConvId: () => currentConvRef.current,
    unknownErrorText: t('agent.unknownError'),
    // P4 批次 0：引擎已收下插队（同一个 clientRef）→ 从排队条划掉；复用同一份事件订阅
    onAgentInterject: (clientRef) => queueAckRef.current(clientRef),
    // P4 批次 0：零调用提示（本轮 usedTools + 会话是否出现过工具卡；判定见 useZeroToolCallNotice）
    onAgentDoneMeta: (e) => {
      if (e.conversationId !== currentConvRef.current) return
      zeroToolNote.applyDone(
        e.usedTools,
        e.mcpHeldBack,
        messagesRef.current.some((m) => m.role === 'tool')
      )
      // 路线②阶段 4：本轮模板能力引用记到 finalMessageId 那条气泡（普通问答不带，自然不显示）
      if (e.capabilityRefs && e.capabilityRefs.length > 0 && e.finalMessageId) {
        setCapabilityRefsById(prev => ({ ...prev, [e.finalMessageId as string]: e.capabilityRefs as RunbookRef[] }))
      }
      // 路线④阶段4：记录本轮路由快照（预算分流/离线回落/本地升云等），气泡按 reasonCode 上屏
      if (e.routeMeta && e.finalMessageId) {
        setRouteMetaById(prev => ({ ...prev, [e.finalMessageId as string]: e.routeMeta as ChatRouteMeta }))
      }
      // 模式 4 降级提示：routeMeta.fromFallback = true → finalMessageId 那条消息要显示提示
      if (e.routeMeta?.fromFallback && e.finalMessageId) {
        setFromFallbackIds(prev => {
          if (prev.has(e.finalMessageId as string)) return prev
          const next = new Set(prev)
          next.add(e.finalMessageId as string)
          return next
        })
      }
    },
    // 路线④阶段4：普通对话 DONE 的路由快照也记到对应气泡（仅当前会话）
    onChatDoneMeta: (meta) => {
      if (meta.conversationId !== currentConvRef.current) return
      if (meta.routeMeta) {
        setRouteMetaById(prev => ({ ...prev, [meta.messageId]: meta.routeMeta as ChatRouteMeta }))
      }
    },
    // 回复完成通知：仅窗口不可见或失焦时弹（前台不打扰）；开关关闭/异常一律静默
    onStreamsSettled: (convId, outcome, requestId) => {
      // P4 批次 0：排队条结算。延后一拍——finalize 在本回调返回后才清 requestId，
      // 立即自动发送会被 handleSend 的 isStreaming() 挡回。后台会话不自动发。
      if (requestId) {
        const autoSend = outcome === 'done' && convId === currentConvRef.current
        setTimeout(() => queueSettleRef.current(convId, requestId, autoSend), 0)
      }
      // P2：跑完一轮主动刷新 run 索引（done/error 都刷；不刷的话屏上数字停在上一轮，直到切会话）
      if (convId === currentConvRef.current) {
        setRunsRefresh((v) => v + 1)
        // 只有正常跑完才把视线带回本轮摘要；中止/出错时用户要看的是错误本身
        if (outcome === 'done' && requestId) setFocusRunRequestId(requestId)
      }
      if (!document.hidden && document.hasFocus()) return
      void (async () => {
        try {
          // §223：`!(await getReplyNotifyEnabled())` 挡不住失败——失败对象 `{ok:false}` 是**真值**，
          // 于是"读不到开关"反倒去发通知，正好违反上面那句"开关关闭/异常一律静默"。先判失败再判值
          const enabled = await window.pocketai.getReplyNotifyEnabled()
          if (hasIpcFailed(enabled) || !enabled) return
          const conv = conversations.find((c) => c.id === convId)
          const asst = assistants.find((a) => a.id === (conv?.assistantId ?? currentAssistantId))
          const title = asst?.name || 'PocketAI'
          const body = outcome === 'done'
            ? t('notify.replyDoneBody', { title: conv?.title ?? '' })
            : t('notify.replyErrorBody')
          await window.pocketai.showReplyNotification({ title, body })
        } catch {
          /* 通知失败不影响主流程 */
        }
      })()
    }
  })

  /**
   * P4 批次 0：运行中排队 / 插队（V4-Iter-238 迁入对话壳）。
   * 唯一实现是 `useAgentQueue`，本组件是唯一宿主。
   * 队列项按会话归属，切会话不丢；只有「允许调用工具」的会话会产出排队项。
   */
  const {
    queue: agentQueue,
    enqueueText,
    interjectText,
    dropQueued,
    sendQueuedNow,
    ackInterject,
    settleAfterRun: settleQueueAfterRun,
    restoreSent: restoreQueuedSent
  } = useAgentQueue({
    getConversationId: () => currentConvRef.current,
    getRequestId: () => getRequestId(currentConvRef.current),
    isRunning: () => getRequestId(currentConvRef.current) !== null,
    canStartRun: () =>
      agentModeRef.current &&
      targetsRef.current.some((target) => target.providerId && target.model) &&
      !isStreaming(currentConvRef.current),
    send: (text, attachments, clientRef) => queueSendRef.current(text, attachments, clientRef)
  })
  queueAckRef.current = ackInterject
  queueSettleRef.current = settleQueueAfterRun
  const visibleQueue = useMemo(
    () => agentQueue.filter((item) => item.conversationId === currentConvId),
    [agentQueue, currentConvId]
  )

  // busy 上报：流式生成中豁免休眠，防止切走标签后被 LRU 卸载导致输出中断；
  // 重挂时 liveColumns 归 null，effect 自动重新上报 false
  useEffect(() => {
    useAppStore.getState().setModuleBusy('chat', liveColumns !== null || agentRunning)
  }, [liveColumns, agentRunning])

  /**
   * P1-3a：续跑候选。
   * 只读 DB（`chat:get-resume-candidate`），**不看 runtime 镜像**：打开会话时那边会被清掉，
   * 恰好是最需要这个入口的时刻（见 ChatModule 的 clearChatRuntimeFailure 分支）。
   * 依赖 agentRunning：一轮跑完后最新 run 已变终态，候选要跟着消失/刷新。
   */
  const [resumeCandidate, setResumeCandidate] = useState<ChatResumeCandidate | null>(null)
  const [resumeBusy, setResumeBusy] = useState(false)
  useEffect(() => {
    const convId = currentConvId
    setResumeCandidate(null)
    if (!convId) return
    let cancelled = false
    void window.pocketai
      .getChatResumeCandidate(convId)
      .then((r) => {
        if (cancelled) return
        if (hasIpcFailed(r)) {
          logIpcError('chat.getChatResumeCandidate', r.error)
          return
        }
        setResumeCandidate(r)
      })
      .catch(reportIpcError('chat.getChatResumeCandidate'))
    return () => {
      cancelled = true
    }
  }, [currentConvId, agentRunning])

  /**
   * 拉服务商列表并回填默认目标。
   * `'mount'` 无条件回填；`'reactivate'`（从设置等模块切回来）只在**当前选择已失效**时才重挑，
   * 否则用户手动选的模型会被每次切回来打回去。
   *
   * 为什么必须重拉：模块是保活的（切走只 display:none），服务商列表以前只在挂载时拉一次 ⇒
   * 去设置里「拉取模型」再回对话页，模型栏仍停在旧的（可能还是空的）列表上。
   */
  const targetsRef = useRef(targets)
  targetsRef.current = targets
  const loadProviders = useCallback((mode: 'mount' | 'reactivate') => {
    void Promise.all([window.pocketai.listProviders(), window.pocketai.getLastProvider()])
      .then(([list, lastRes]) => {
        // §357：这一支过去**完全不判信封**——`safeHandle` 把主进程抛错转成 resolve 的 `{ok:false}`，
        // 于是那份失败对象被当数组写进 `providers`，渲染期 `providers.some(...)`（`ChatView` 里
        // 「一家模型都没有」那一判）抛 TypeError ⇒ 根 error boundary 把整个应用换成「界面出错了」（真机现测见台账 §357）。
        // 改法与 §263 同一条：判信封 ⇒ **不动**上一份清单（用户还能接着用已选的那台）＋把原因上屏。
        if (hasIpcFailed(list)) {
          setProvidersUnread({ error: list.error })
          return
        }
        setProvidersUnread(null)
        setProviders(list)
        // 切回来时：当前选择仍然有效就不动（别把用户手选的模型打回去）；
        // 空 model（上次那家没模型）算无效，拉完模型回来必须重挑
        if (mode === 'reactivate' && isTargetStillValid(targetsRef.current[0], list)) return
        const pick = pickDefaultProvider(list, lastRes.ok ? lastRes.data : undefined)
        if (!pick) {
          setTargets([])
          return
        }
        // 挑到但没有可用模型：仍建一条 target（model 为空），让下拉显示「无模型，去拉取」
        // 而不是整个下拉消失——空盒子比说实话的下拉更难懂
        // 启用集口径：可选列表 = enabledModelsOf（未配置 NULL＝全部 models；显式白名单与 models 求交）
        const chatModel = hasUsableModel(pick)
          ? enabledModelsOf(pick).find((m) => !/^(bge[-_]|embed|gte[-_]|e5[-_]|minilm|nomic-embed)/i.test(m)) ??
            enabledModelsOf(pick)[0] ??
            ''
          : ''
        setTargets([{ providerId: pick.id, model: chatModel }])
      })
      .catch(reportIpcError('chat.listProviders'))
  }, [])

  const firstProviderLoadRef = useRef(true)
  useEffect(() => {
    if (activeModule !== 'chat') return
    loadProviders(firstProviderLoadRef.current ? 'mount' : 'reactivate')
    firstProviderLoadRef.current = false
  }, [activeModule, loadProviders])

  // 初始加载（assistants/conversations）；流式事件订阅已移入 useStreamSession
  useEffect(() => {
    window.pocketai.listAssistants('mine').then((list) => {
      // §221：这里不能整条早退——尾巴那句「清扫空壳会话 → reloadConversations」是会话列表唯一的入口，
      // 助手清单读失败时它照样得跑，所以只把"当数据用"的那半圈进判据里
      if (hasIpcFailed(list)) toast.error(ipcFailText(list, t('common.unknownError')))
      else {
        setAssistants(list)
        const def = list.find((a) => a.id === 'asst-default') ?? list[0]
        if (def) {
          assistantIdRef.current = def.id
          setCurrentAssistantId(def.id)
        }
      }
      // 先清扫历史版本/崩溃前遗留的空壳会话，再拉列表自动选中（清扫失败不阻断加载）
      window.pocketai
        .cleanupEmptyConversations()
        .catch(reportIpcError('chat.cleanupEmptyConversations'))
        .finally(() => { void reloadConversations(true) })
    }).catch(reportIpcError('chat.listAssistantsInit'))
  }, [reloadConversations])

  // 列表之外按 id 兜底：内置助手被「停用」后仍可能被旧会话引用（配置条/欢迎语/导出署名不能因此空白）
  const extraAssistantsRef = useRef<Map<string, AssistantRecord>>(new Map())
  const [, setAssistantFallbackVersion] = useState(0)
  useEffect(() => {
    const id = currentAssistantId
    // asst-default 是自由聊天的隐式身份：它本来就不进「我的助手」，不该被当成"已停用"再兜底
    if (!id || id === 'asst-default' || assistants.some((a) => a.id === id) || extraAssistantsRef.current.has(id)) return
    let cancelled = false
    window.pocketai
      .getAssistant(id)
      .then((a) => {
        if (cancelled || hasIpcFailed(a) || !a) return
        extraAssistantsRef.current.set(a.id, a)
        setAssistantFallbackVersion((v) => v + 1)
      })
      .catch(reportIpcError('chat.getAssistantFallback'))
    return () => {
      cancelled = true
    }
  }, [assistants, currentAssistantId])

  const currentAssistant =
    assistants.find((a) => a.id === currentAssistantId) ??
    extraAssistantsRef.current.get(currentAssistantId) ??
    null
  /** 当前会话的助手不在「我的助手」里且是内置 ⇒ 它已被停用（旧会话仍可看，但要说出来） */
  const currentAssistantDisabled =
    !!currentAssistant?.isBuiltin && !assistants.some((a) => a.id === currentAssistantId)

  // §281：导出/显示时把内置助手的 name 走渲染层字典（DB 里存的是中文原始串，非内置原样透传）
  const nameOfAssistant = (assistantId: string | null | undefined): string | null => {
    if (!assistantId) return null
    const a = assistants.find((x) => x.id === assistantId) ?? extraAssistantsRef.current.get(assistantId)
    return a ? assistantDisplayName(a, t) : null
  }

  // 按 id 解析助手：列表优先，缓存其次，最后按 id 查一次（停用的内置也要能当标题/身份用）
  const resolveAssistantById = async (id: string): Promise<AssistantRecord | null> => {
    const found = assistants.find((a) => a.id === id) ?? extraAssistantsRef.current.get(id)
    if (found) return found
    if (id === 'asst-default') return null // 自由聊天的隐式身份：标题沿用旧的「新对话」口径
    try {
      const r = await window.pocketai.getAssistant(id)
      if (hasIpcFailed(r) || !r) return null
      extraAssistantsRef.current.set(r.id, r)
      return r
    } catch (e) {
      reportIpcError('chat.getAssistantById')(e)
      return null
    }
  }

  // 对话配置条更新助手（技能/知识库/工具权限）
  const handleAssistantUpdated = (updated: AssistantRecord) => {
    setAssistants((prev) => prev.map((a) => (a.id === updated.id ? updated : a)))
  }

  const handleSelectAssistant = (id: string) => {
    setSubReturnAnchor(null)
    discardCurrentIfEmpty()
    assistantIdRef.current = id
    // 同步镜像：市场「使用」会在本次渲染内紧接着调 handleNewConv，只改 state 会让它读到旧助手/旧会话
    currentConvRef.current = null
    messagesRef.current = []
    messagesConvIdRef.current = null
    setMessagesConvId(null)
    setMessagesState('idle')
    // A-1：切助手后旧助手的三份列表都不属于新视图，先清掉，由 loading 骨架接住
    setConversations(() => [])
    setArchivedConversations(() => [])
    setGroups(() => [])
    setCurrentAssistantId(id)
    setCurrentConvId(null)
    setMessages([])
    reloadConversations(true)

    // 应用助手默认模型（助手级参数）；未配置则保留当前全局选择。
    // 启用集口径（§5.3）：旧助手可能配置了已停用的模型——不自动重新启用，也不静默换模型，
    // 回退到当前全局选择并给一条可见提示。
    const asst = assistants.find((a) => a.id === id) ?? extraAssistantsRef.current.get(id)
    if (asst?.defaultProviderId && asst.defaultModel) {
      const prov = providersRef.current.find((x) => x.id === asst.defaultProviderId)
      if (prov && prov.enabled && enabledModelsOf(prov).includes(asst.defaultModel)) {
        setTargets([{ providerId: asst.defaultProviderId, model: asst.defaultModel }])
      } else {
        toast.info(t('chat.staleModelDisabled'))
      }
    }
  }

  // 根据会话记录回填最后使用的模型（含多模型对照整组恢复）
  // 修复：若用户在切换会话后手动改了模型，不再用异步回填覆盖
  const restoreLastModel = useCallback(
    (conv: ConversationRecord) => {
      const applyPairs = (pairs: { providerId: string; model: string }[]) => {
        if (userEditedTargetsRef.current) return // 用户已手动选择，尊重用户
        const valid = pairs.filter((p) => {
          const prov = providers.find((x) => x.id === p.providerId)
          // 启用集口径：历史模型必须仍在该服务商的启用集里（未配置＝全部启用）
          return prov && prov.enabled && enabledModelsOf(prov).includes(p.model)
        })
        if (valid.length) {
          setTargets(valid)
        } else if (pairs.length > 0) {
          // §5.3：历史模型已停用时不静默换模型——保留当前选择并明确说出来
          toast.info(t('chat.staleModelDisabled'))
        }
      }

      const parsePairs = (label: string | null | undefined) => {
        if (!label) return [] as Array<{ providerId: string; model: string }>
        return label
          .split('|')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => {
            const rest = s.startsWith('agent:') ? s.slice(6) : s
            const i = rest.indexOf(':')
            return i > 0 ? { providerId: rest.slice(0, i), model: rest.slice(i + 1) } : null
          })
          .filter((p): p is { providerId: string; model: string } => !!p)
      }

      // v93：先恢复用户手选目标。Agent 策略路由会改写 modelLabel（写实际使用的模型），
      // 下拉不该跟着漂移；老会话没有新列时再回退到 modelLabel / 最后一条 assistant 消息。
      if (conv.selectedModelLabel) {
        const pairs = parsePairs(conv.selectedModelLabel)
        if (pairs.length) {
          applyPairs(pairs)
          return
        }
      }

      // 旧会话回退：modelLabel："pid1:m1 | pid2:m2"，Agent 前缀 "agent:pid:model"
      if (conv.modelLabel) {
        const pairs = parsePairs(conv.modelLabel)
        if (pairs.length) {
          applyPairs(pairs)
          return
        }
      }

      // 回退：最后一条 assistant 消息的 provider/model（异步，需防覆盖）
      window.pocketai.listMessages(conv.id).then((msgs) => {
        if (hasIpcFailed(msgs)) return
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i]
          if (!m) continue
          if (m.role === 'assistant' && m.provider && m.model) {
            applyPairs([{ providerId: m.provider, model: m.model }])
            break
          }
        }
      }).catch(reportIpcError('chat.restoreLastModel'))
    },
    [providers, t, toast]
  )

  /** 落库草稿并同步列表 📝 标记（空文本=删除草稿行）；清待发防抖由调用方负责 */
  const saveDraft = useCallback((convId: string, text: string) => {
    const has = text.trim().length > 0
    window.pocketai
      .setConversationDraft(convId, has ? text : '')
      .then((r) => {
        // §221：草稿是后台自动落的，失败不弹提示（每敲一句就重试会刷屏），但**列表上的 📝 是"已存"的凭据**，
        // 没存成就不许点亮——所以本地补丁要判过才跑
        if (hasIpcFailed(r)) return
        // 本地同步列表标记，避免等下次 reload
        const patch = (list: ConversationRecord[]) =>
          list.some((c) => c.id === convId && !!c.hasDraft !== has)
            ? list.map((c) => (c.id === convId ? { ...c, hasDraft: has } : c))
            : list
        setConversations((prev) => patch(prev))
        setArchivedConversations((prev) => patch(prev))
      })
      .catch(reportIpcError('chat.setConversationDraft'))
  }, [])

  /** 每键回调：非空防抖 600ms 落库；空串立即删除（发送/手动清空场景） */
  const handleDraftChange = useCallback((text: string) => {
    const id = currentConvRef.current
    draftTextRef.current = text
    // P1-5：草稿被清空＝这一轮不发了，模板带来的勾选一并作废（避免下次随手输入误用）
    if (!text.trim()) setRunbookGrant(null)
    if (!id) return
    if (draftTimerRef.current) {
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = undefined
    }
    if (!text.trim()) {
      saveDraft(id, '')
      return
    }
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = undefined
      saveDraft(id, draftTextRef.current)
    }, 600)
  }, [saveDraft])

  /** 切会话时 Composer 同步提交旧会话未防抖文本 */
  const commitDraft = useCallback((convId: string, text: string) => {
    draftTextRef.current = text
    if (draftTimerRef.current) {
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = undefined
    }
    saveDraft(convId, text)
  }, [saveDraft])

  /**
   * P1-5：套用流程模板——把提示词摘要填进输入框，并记住本轮勾选的工具授权。
   * 开关关闭时面板不会带 grant（传 undefined），这里同步清掉旧值，行为与旧版一致。
   */
  const handleApplyRunbook = useCallback((text: string, grant?: RunToolGrant): void => {
    setActiveDraft(text)
    handleDraftChange(text)
    setRunbookGrant(grant ?? null)
  }, [handleDraftChange])

  /** P1-5：把一轮成功结束的 run 存成流程模板（名字沿用当前会话标题） */
  const handleSaveRunAsRunbook = useCallback(async (requestId: string): Promise<void> => {
    const title = conversations.find((c) => c.id === currentConvRef.current)?.title ?? ''
    try {
      const r = await window.pocketai.createRunbookFromRun({ requestId, name: title || undefined })
      if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('runbook.readFailed')))
        return
      }
      toast.success(t('runbook.saved'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('runbook.readFailed'))
    }
  }, [conversations, t, toast])

  /** P1-5：从当前会话最近一次可成模板的成功 run 沉淀；找不到合格 run 时如实报错 */
  const handleSaveConversationAsRunbook = useCallback(async (): Promise<boolean> => {
    const conversationId = currentConvRef.current
    if (!conversationId) {
      toast.error(t('runbook.noConversation'))
      return false
    }
    const title = conversations.find((c) => c.id === conversationId)?.title ?? ''
    try {
      const r = await window.pocketai.createRunbookFromConversation({
        conversationId,
        name: title || undefined
      })
      if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('runbook.readFailed')))
        return false
      }
      toast.success(t('runbook.saved'))
      return true
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('runbook.readFailed'))
      return false
    }
  }, [conversations, t, toast])

  // 会话切换统一加载草稿（手动切换/新对话/初始自动选中/搜索跳转全覆盖）；
  // 同步清空防旧会话文本闪现，异步加载完成后回填；迟到响应按 currentConvRef 判归属（§264）
  const loadDraft = useCallback((id: string): void => {
    setDraftUnread(null)
    window.pocketai
      .getConversationDraft(id)
      .then((d) => {
        // §264 第五面：过去这一支只有一句 `return`——输入框停在清空后的空值，
        // 于是"这次没读到"长成"这条会话没有草稿"（草稿是 📝 那行的凭据，看不见不等于没存）。
        if (hasIpcFailed(d)) {
          setDraftUnread({ error: d.error })
          return
        }
        if (currentConvRef.current !== id) return
        setActiveDraft(d)
        draftTextRef.current = d
      })
      .catch((e: unknown) => {
        if (currentConvRef.current !== id) return
        setDraftUnread({ error: errText(e, '') })
        logIpcError('chat.getConversationDraft', e)
      })
  }, [currentConvRef])

  useEffect(() => {
    // P1-5：授权草稿只属于"套用那一刻的那个会话"，换会话即失效
    setRunbookGrant(null)
    if (!currentConvId) {
      setActiveDraft('')
      draftTextRef.current = ''
      return
    }
    setActiveDraft('')
    draftTextRef.current = ''
    loadDraft(currentConvId)
    // §264：旧写法这里靠 `cancelled` 挡迟到响应；换成"这一发是不是还给当前会话"同一个判据（currentConvRef），
    // 失败支过去根本没挡——不挡就是把上一条会话的"读不到"留在新会话的屏上。
  }, [currentConvId, loadDraft])

  // 关闭/卸载：取消待发防抖，尽力把最后一次击键落库（invoke 不 await；崩溃窗口仅 600ms）
  useEffect(() => {
    const flush = () => {
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current)
        draftTimerRef.current = undefined
        const id = currentConvRef.current
        if (id && draftTextRef.current.trim()) {
          void window.pocketai.setConversationDraft(id, draftTextRef.current).catch(reportIpcError('chat.setConversationDraft'))
        }
      }
    }
    window.addEventListener('beforeunload', flush)
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('beforeunload', flush)
      window.removeEventListener('pagehide', flush)
      // 组件卸载（切走页面）同样要落库：cleanup 里只摘监听器会让防抖窗口内的最后一次击键丢失。
      // invoke 不 await；flush 内部已判 draftTimerRef 与空串，重复触发不会误写。
      flush()
    }
  }, [])

  /**
   * 切走前清理当前空壳会话：自动标题 + 未置顶 + 0 消息 + 0 草稿才删。
   * 草稿判断用渲染端同步镜像 draftTextRef（不查库），规避防抖窗口内 DB 尚无草稿的竞态；
   * SQL 端再叠四重守卫兜底。删除确认后本地同步列表，不 await、不阻塞跳转。
   */
  const discardCurrentIfEmpty = useCallback(() => {
    const id = currentConvRef.current
    if (!id) return
    if (messagesRef.current.length > 0) return
    if (draftTextRef.current.trim()) return
    const conv = convIndexRef.current.get(id)
    if (!conv || !conv.titleDefault || conv.pinned) return
    window.pocketai
      .deleteConversationIfEmpty(id)
      .then((r) => {
        // §223：`if (!r.deleted)` 只看成功字段，失败时它会掉进"没删"那一支什么都不说——这是切会话时的
        // 后台清理，按既有口径不弹提示，但失败要留痕（旁边那个 .catch 就是这个待遇）
        if (hasIpcFailed(r)) {
          logIpcError('chat.deleteConversationIfEmpty', new Error(ipcFailText(r, t('common.unknownError'))))
          return
        }
        if (!r.deleted) return
        setConversations((prev) => prev.filter((c) => c.id !== id))
        setArchivedConversations((prev) => prev.filter((c) => c.id !== id))
      })
      .catch(reportIpcError('chat.deleteConversationIfEmpty'))
  }, [])

  const handleSelectConv = (id: string) => {
    setSubReturnAnchor(null)
    discardCurrentIfEmpty()
    userEditedTargetsRef.current = false // 切换会话时重置，允许回填
    setActiveDraft('') // 同步清空，防新会话草稿异步到达前闪现旧文本
    draftTextRef.current = ''
    setCurrentConvId(id)
    loadMessages(id)
    const conv = conversations.find((c) => c.id === id)
    if (conv) restoreLastModel(conv)
  }

  // 搜索跳转：切到目标会话并设 focusMessageId 让 ChatView 滚动+高亮。
  // P1：跨助手口径与命令面板一致——先切助手再跳；解析不到时才提示（不静默失败）。
  // P2：`messageId` 省略时就是「按 id 打开会话」（子会话入口复用同一条跨助手口径）。
  const handleSelectMessage = useCallback(async (convId: string, messageId?: string) => {
    const openWithin = (conv?: ConversationRecord) => {
      setSubReturnAnchor(null)
      userEditedTargetsRef.current = false
      setActiveDraft('')
      draftTextRef.current = ''
      setCurrentConvId(convId)
      void loadMessages(convId)
      setFocusMessageId(messageId ?? null)
      setFocusMessageNonce((n) => n + 1)
      if (conv) restoreLastModel(conv)
    }

    // 先查本地活跃/归档列表（同一个 ref 索引，避免渲染闭包陈旧）
    const local = convIndexRef.current.get(convId)
    if (local) {
      discardCurrentIfEmpty()
      openWithin(local)
      return
    }

    // 不在本助手列表：读单条记录拿归属助手，属于其他助手则先切再跳
    let target: ConversationRecord | null = null
    try {
      const v = await window.pocketai.getConversation(convId)
      if (hasIpcFailed(v) || !v) {
        toast.error(t('chat.jumpNeedsAssistant'))
        return
      }
      target = v
    } catch (e) {
      reportIpcError('chat.getConversation')(e)
      toast.error(t('chat.jumpNeedsAssistant'))
      return
    }

    const targetAssistant = target.assistantId ?? 'asst-default'
    if (targetAssistant !== assistantIdRef.current) {
      discardCurrentIfEmpty()
      assistantIdRef.current = targetAssistant
      setCurrentAssistantId(targetAssistant)
      setCurrentConvId(null)
      setMessages([])
      const asst = assistants.find((a) => a.id === targetAssistant)
      if (asst?.defaultProviderId && asst.defaultModel) {
        setTargets([{ providerId: asst.defaultProviderId, model: asst.defaultModel }])
      }
      await reloadConversations(false)
    } else {
      discardCurrentIfEmpty()
    }
    openWithin(target)
  }, [assistants, loadMessages, reloadConversations, restoreLastModel, discardCurrentIfEmpty, t, toast])

  /**
   * P2：轮次检查器里的子会话入口 —— 记下来源（父会话 + 这一轮的 key/requestId），
   * 供聊天壳的返回入口把位置拉回原轮次；打开本身仍走搜索跳转同一条口径。
   */
  const handleOpenSubSession = useCallback(
    (conversationId: string, anchor: { turnKey: string; requestId?: string | null }) => {
      const parentId = currentConvRef.current
      subReturnFromRef.current = parentId
        ? { childId: conversationId, parentId, turnKey: anchor.turnKey, requestId: anchor.requestId ?? null }
        : null
      void handleSelectMessage(conversationId)
    },
    [handleSelectMessage]
  )

  /**
   * P2：聊天壳子会话只读态的返回入口。
   * 只有这条路径设置恢复锚点（轮次 key，requestId 兜底），其它导航不设置；
   * 来源对不上（例如不是从摘要入口进来的）就只回父会话，不拽位置。
   */
  const handleBackFromSubSession = useCallback(() => {
    const childId = currentConvId
    const parentId = currentConvRecord?.parentConversationId ?? null
    if (!childId || !parentId) return
    const from = subReturnFromRef.current
    const anchor = from && from.childId === childId && from.parentId === parentId ? from : null
    handleSelectConv(parentId)
    if (anchor) {
      setSubReturnAnchor({
        token: ++subReturnTokenRef.current,
        parentId,
        turnKey: anchor.turnKey,
        requestId: anchor.requestId ?? null
      })
    }
  }, [currentConvId, currentConvRecord, handleSelectConv])

  /** 锚点已应用：清空，避免后续导航复用同一锚点 */
  const handleRestoreAnchorApplied = useCallback(() => {
    setSubReturnAnchor(null)
  }, [])

  // 命令面板导航：跨助手先切助手+拉列表（不 autoSelect，防覆盖目标）再定位会话；
  // 仅助手项（无 conversationId）走标准助手切换自动选最近会话。
  // P1：不再按 isAgent 拒绝——两种 detail 都接受，一律在对话壳里打开。
  const handlePaletteOpen = useCallback((detail: OpenConversationDetail) => {
    // 仅助手项：切助手（discard + reload autoSelect 最近会话 + 默认模型回填）
    if (!detail.conversationId) {
      if (detail.assistantId && detail.assistantId !== assistantIdRef.current) {
        discardCurrentIfEmpty()
        const asst = assistants.find((a) => a.id === detail.assistantId)
        assistantIdRef.current = detail.assistantId
        setCurrentAssistantId(detail.assistantId)
        setCurrentConvId(null)
        setMessages([])
        void reloadConversations(true)
        if (asst?.defaultProviderId && asst.defaultModel) {
          setTargets([{ providerId: asst.defaultProviderId, model: asst.defaultModel }]
          )
        }
      }
      return
    }
    const targetId = detail.conversationId
    const openWithin = (conv?: ConversationRecord) => {
      setSubReturnAnchor(null)
      userEditedTargetsRef.current = false
      setActiveDraft('')
      draftTextRef.current = ''
      setCurrentConvId(targetId)
      void loadMessages(targetId)
      if (conv) restoreLastModel(conv)
    }
    if (detail.assistantId && detail.assistantId !== assistantIdRef.current) {
      discardCurrentIfEmpty()
      const asst = assistants.find((a) => a.id === detail.assistantId)
      assistantIdRef.current = detail.assistantId
      setCurrentAssistantId(detail.assistantId)
      setCurrentConvId(null)
      setMessages([])
      if (asst?.defaultProviderId && asst.defaultModel) {
        setTargets([{ providerId: asst.defaultProviderId, model: asst.defaultModel }])
      }
      void reloadConversations(false).then((list) => {
        // 事件路径与 pending 兜底竞态时清掉残留（助手此刻已匹配）
        consumePendingOpenConversation({ assistantId: detail.assistantId })
        openWithin(list.find((c) => c.id === targetId))
      })
    } else {
      discardCurrentIfEmpty()
      consumePendingOpenConversation({ assistantId: assistantIdRef.current })
      openWithin(conversations.find((c) => c.id === targetId))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assistants, conversations, reloadConversations, loadMessages, restoreLastModel, discardCurrentIfEmpty])

  // 命令面板：挂载时消费 pending（面板从其他模块跳来，chat 可能尚未挂载）+ 常驻事件
  useEffect(() => {
    const pending = consumePendingOpenConversation({ assistantId: assistantIdRef.current })
    if (pending) handlePaletteOpen(pending)
    // 仅挂载首帧消费一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    const handler = (e: Event) => {
      const d = (e as CustomEvent<OpenConversationDetail>).detail
      // P1：所有会话跳转都归对话壳，不再过滤 isAgent
      if (d) handlePaletteOpen(d)
    }
    window.addEventListener(OPEN_CONVERSATION_EVENT, handler)
    return () => window.removeEventListener(OPEN_CONVERSATION_EVENT, handler)
  }, [handlePaletteOpen])

  const handleNewConv = async () => {
    // 当前会话本身就是空壳（自动标题+未置顶+0消息；挂草稿的也一并复用，草稿随会话保留）
    // → 不新建行，避免点一次「新对话」堆一个空「新对话」
    // 用同步 ref 而非 state：市场「使用」会在切助手后同一拍调用这里，state 还是旧值
    const curId = currentConvRef.current
    const cur = curId ? convIndexRef.current.get(curId) : null
    if (cur && cur.titleDefault && !cur.pinned && messagesRef.current.length === 0) {
      userEditedTargetsRef.current = false // 与新建同口径，允许模型回填
      setReplyToMessage(null)
      return
    }
    // 点击「新对话」直接在数据库创建一条对话记录，标题用当前助手名
    try {
      const aid = assistantIdRef.current
      const asst = await resolveAssistantById(aid)
      const title = (asst ? assistantDisplayName(asst, t) : '') || t('chat.newConversation')
      const conv = await window.pocketai.createConversation(aid, title)
      // §219：失败不判就照常清草稿＋setCurrentConvId(undefined)＋setMessages([]) ⇒ 当前会话在界面上被抹掉，而库里其实一条都没建
      if (hasIpcFailed(conv)) {
        toast.error(ipcFailText(conv, t('common.unknownError')))
        return
      }
      userEditedTargetsRef.current = false // 新对话允许模型回填
      setActiveDraft('')
      draftTextRef.current = ''
      setCurrentConvId(conv.id)
      setMessages([])
      messagesConvIdRef.current = conv.id
      setMessagesConvId(conv.id)
      setMessagesState('ready')
      await reloadConversations()
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }

  // 应用内快捷键（中枢派发）：仅活动 chat 实例响应，防保活隐藏实例误触
  const shortcutConvRef = useRef({ newConv: () => {}, abort: () => {} })
  shortcutConvRef.current = { newConv: () => void handleNewConv(), abort: () => abort(currentConvRef.current) }
  useEffect(() => {
    const onShortcut = (ev: Event) => {
      if (!isActiveModuleInstance('chat')) return
      const { action } = (ev as CustomEvent<AppShortcutEventDetail>).detail
      if (action === 'newConv') {
        shortcutConvRef.current.newConv()
      } else if (action === 'focusSearch') {
        requestAnimationFrame(() => {
          document.querySelector<HTMLInputElement>('[data-chat-search-input]')?.focus()
        })
      } else if (action === 'focusComposer') {
        document.querySelector<HTMLTextAreaElement>('[data-chat-composer-input]')?.focus()
      } else if (action === 'abort') {
        shortcutConvRef.current.abort()
      }
    }
    window.addEventListener(APP_SHORTCUT_EVENT, onShortcut)
    return () => window.removeEventListener(APP_SHORTCUT_EVENT, onShortcut)
  }, [])

  // 用量排行点击跳转：消费 pending 参数，定位会话或切换助手
  useEffect(() => {
    const onUsageJump = () => {
      const d = consumePendingUsageJump()
      if (!d) return
      if (d.type === 'conversation') {
        // 明细行带 messageId：定位到会话内该条消息（滚动+高亮）
        if (d.messageId) handleSelectMessage(d.convId, d.messageId)
        else handleSelectConv(d.convId)
      } else if (d.type === 'assistant') {
        handleSelectAssistant(d.assistantId)
      }
    }
    window.addEventListener(USAGE_JUMP_EVENT, onUsageJump)
    return () => window.removeEventListener(USAGE_JUMP_EVENT, onUsageJump)
  }, [handleSelectConv, handleSelectAssistant, handleSelectMessage])

  // 用量预算启动提醒：今日/本月估算费用超预算时提示（进入聊天模块时检查一次）
  useEffect(() => {
    window.pocketai.getUsageBudget().then((b) => {
      // §223：失败对象上 b.daily 是 undefined ⇒ 两道比较自己为假 ⇒ 既不提醒也不说读不到；
      // 这里按"预算检查不打断聊天"的既有口径留痕即可
      if (hasIpcFailed(b)) {
        logIpcError('chat.getUsageBudget', new Error(ipcFailText(b, t('common.unknownError'))))
        return
      }
      if (b.daily !== null && b.daily > 0 && b.todayCost > b.daily) {
        toast.warning(t('usage.budgetExceeded', { scope: t('usage.budgetDaily') }))
      } else if (b.monthly !== null && b.monthly > 0 && b.monthCost > b.monthly) {
        toast.warning(t('usage.budgetExceeded', { scope: t('usage.budgetMonthly') }))
      }
    }).catch(reportIpcError('chat.getUsageBudget'))
  }, [toast, t])

  // 智能标题后台生成完成：就地更新活跃/归档两个列表（流式结束后的 reload 为兜底）
  useEffect(() => {
    return window.pocketai.onConversationTitle(({ conversationId, title }) => {
      const patch = (list: ConversationRecord[]) =>
        list.map((c) => (c.id === conversationId ? { ...c, title } : c))
      setConversations(patch)
      setArchivedConversations(patch)
    })
  }, [])

  const handleRenameConv = async (id: string, title: string) => {
    try {
      const r = await window.pocketai.renameConversation(id, title)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      await reloadConversations()
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }

  const handleEditAssistant = (id: string) => {
    setMarketDetailId(id)
    setMarketOpen(true)
  }

  const handleDeleteConv = async (id: string) => {
    try {
      const r = await window.pocketai.deleteConversation(id)
      // safeHandle 把失败转成已 resolve 的 {ok:false}：不判就会把库里没删的会话从界面上抹掉（§219 同型）
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      if (currentConvId === id) {
        setCurrentConvId(null)
        setMessages([])
      }
      await reloadConversations()
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }

  const handleBatchDeleteConv = async (ids: string[]) => {
    try {
      const r = await window.pocketai.deleteConversations(ids)
      // 失败不判就会 toast「已删除 undefined 条」（reloadConversations 之后列表其实没变）
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      if (currentConvId && ids.includes(currentConvId)) {
        setCurrentConvId(null)
        setMessages([])
      }
      await reloadConversations()
      toast.success(t('chat.batchDeleteDone', { n: r.deleted }))
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }

  const handleTogglePin = async (id: string, pinned: boolean) => {
    try {
      const r = await window.pocketai.setConversationPinned(id, pinned)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      await reloadConversations()
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }

  // 归档：仅列表层面隐藏，内容区与视图不切换；取消归档即时回主列表
  const handleSetArchived = async (id: string, archived: boolean) => {
    try {
      const r = await window.pocketai.setConversationArchived(id, archived)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      await reloadConversations()
      if (archived) toast.info(t('chat.archivedHint'))
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }

  const handleExportConv = async (id: string) => {
    try {
      const r = await window.pocketai.exportConversationMd(id)
      if (r.canceled) return
      if (!r.ok) {
        toast.error(t('chat.exportFail', { e: r.error ?? t('common.unknownError') }))
        return
      }
      if (r.path) {
        toast.success(t('chat.exportSuccess', { path: r.path }))
      }
    } catch (e) {
      toast.error(t('chat.exportFail', { e: errText(e) }))
    }
  }

  // HTML 导出：渲染端生成自包含 HTML（复用 Markdown 渲染管线），主进程存盘
  const handleExportHtml = async (id: string) => {
    try {
      const conv = conversations.find((c) => c.id === id)
      if (!conv) {
        toast.error(t('chat.exportFail', { e: t('common.unknownError') }))
        return
      }
      const msgs = await window.pocketai.listMessages(id)
      // §219：失败对象不是数组，buildConversationHtml 里的 .map 抛 TypeError，被下面那个 catch 接住后用户看到的是 msgs.map is not a function 这种看不懂的账
      if (hasIpcFailed(msgs)) {
        toast.error(t('chat.exportFail', { e: ipcFailText(msgs, t('common.unknownError')) }))
        return
      }
      const assistantName = nameOfAssistant(conv.assistantId)
      const html = await buildConversationHtml(conv, msgs, assistantName)
      const r = await window.pocketai.exportConversationHtml(id, html)
      if (r.canceled) return
      if (!r.ok) {
        toast.error(t('chat.exportFail', { e: r.error ?? t('common.unknownError') }))
        return
      }
      if (r.path) toast.success(t('chat.exportSuccess', { path: r.path }))
    } catch (e) {
      toast.error(t('chat.exportFail', { e: errText(e) }))
    }
  }

  // PDF 导出：同一自包含 HTML 交给主进程隐藏窗口 printToPDF（见 main/export/pdf.ts）
  const handleExportPdf = async (id: string) => {
    try {
      const conv = conversations.find((c) => c.id === id)
      if (!conv) {
        toast.error(t('chat.exportFail', { e: t('common.unknownError') }))
        return
      }
      const msgs = await window.pocketai.listMessages(id)
      // §219：失败对象不是数组，buildConversationHtml 里的 .map 抛 TypeError，被下面那个 catch 接住后用户看到的是 msgs.map is not a function 这种看不懂的账
      if (hasIpcFailed(msgs)) {
        toast.error(t('chat.exportFail', { e: ipcFailText(msgs, t('common.unknownError')) }))
        return
      }
      const assistantName = nameOfAssistant(conv.assistantId)
      const html = await buildConversationHtml(conv, msgs, assistantName)
      const r = await window.pocketai.exportConversationPdf(id, html)
      if (r.canceled) return
      if (!r.ok) {
        toast.error(t('chat.exportFail', { e: r.error ?? t('common.unknownError') }))
        return
      }
      if (r.path) toast.success(t('chat.exportSuccess', { path: r.path }))
    } catch (e) {
      toast.error(t('chat.exportFail', { e: errText(e) }))
    }
  }

  // 批量导出：convs 缺省 = 当前助手全部会话；传入 = 多选导出（重名由主进程加序号）
  // pdf 逐会话 printToPDF 耗时高，选中上限收紧为 BATCH_PDF_MAX
  const batchBusyRef = useRef(false)
  // 发送同步锁：isStreaming() 要等 createConversation/reload 等 await 之后才由 beginStream 置位，
  // 无会话时首条消息在这段窗口内双击会建两个空会话并丢消息；这里同步上锁覆盖整段 await。
  const sendBusyRef = useRef(false)
  // §330：逐会话构建那一步的进度（50 个 PDF 约 50 秒，这个读数此前无处可去）
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null)
  const handleBatchExport = async (format: 'md' | 'html' | 'pdf', convs?: ConversationRecord[]) => {
    if (batchBusyRef.current) return
    batchBusyRef.current = true
    try {
      const list = convs ?? (await window.pocketai.listConversations(assistantIdRef.current, false))
      // §223：没走多选分支时 list 就是这条通道的返回值；失败对象上 `list.length` 是 undefined ⇒
      // 不等于 0 ⇒ 继续往下拿 `.map` 当场 TypeError，被 catch 念成一句"…is not a function"而不是原因
      if (!convs && hasIpcFailed(list)) {
        toast.error(t('chat.exportFail', { e: ipcFailText(list, t('common.unknownError')) }))
        return
      }
      if (list.length === 0) {
        toast.info(t('chat.exportBatchEmpty'))
        return
      }
      const max = format === 'pdf' ? BATCH_PDF_MAX : BATCH_EXPORT_MAX
      let selected = list
      if (convs) {
        const capped = capSelection(convs, max)
        selected = capped.list
        if (capped.dropped > 0) {
          toast.info(t('chat.exportMultiCapped', { max, dropped: capped.dropped }))
        }
      }
      const built = await buildBatchExportFiles({
        convs: selected,
        format,
        listMessages: (id) => window.pocketai.listMessages(id),
        resolveAssistantName: nameOfAssistant,
        // §330：50 个 PDF 约 50 秒，这个参数此前从没被传过 ⇒ 长批屏上零进度
        onProgress: (done, total) => setBatchProgress({ done, total })
      })
      const outcome = await finishBatchExport(built.files, format)
      // 两屏共用一份收尾话术（§329：一个都没落地不许报绿；「读不到」与「写不进」分开报数）
      reportBatchOutcome(toast, t, outcome, built.unreadable, t('common.unknownError'))
    } catch (e) {
      toast.error(t('chat.exportFail', { e: errText(e) }))
    } finally {
      batchBusyRef.current = false
      setBatchProgress(null)
    }
  }

  const handleImportConv = async () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'application/json'
    input.onchange = async () => {
      const file = input.files?.[0]
      if (!file) return
      try {
        const text = await file.text()
        const payload = JSON.parse(text)
        const r = await window.pocketai.importConversation(payload)
        if (!r.ok) { toast.error(t('chat.importFail', { e: r.error ?? t('common.unknownError') })); return }
        toast.success(t('chat.importOk', { n: r.messageCount ?? 0 }))
        await reloadConversations()
      } catch (e) {
        toast.error(t('chat.importFail', { e: errText(e) }))
      }
    }
    input.click()
  }

  // 外部平台记录导入：多选 .json/.jsonl（ChatGPT conversations.json / Claude 导出），
  // 渲染端读文本后弹归属选择窗，确认时传主进程解析入库；格式不明/坏会话由主进程计数返回
  const [importExternal, setImportExternal] = useState<
    Array<{ name: string; text: string }> | null
  >(null)
  // 归属助手：'' = 自由会话；弹窗打开时默认当前助手
  const [importOwnerId, setImportOwnerId] = useState('')
  const [importBusy, setImportBusy] = useState(false)

  const handleImportExternal = () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json,.jsonl,application/json,application/x-ndjson'
    input.multiple = true
    input.onchange = async () => {
      const fileList = input.files
      if (!fileList || fileList.length === 0) return
      try {
        const files = await Promise.all(
          Array.from(fileList).slice(0, 10).map(async (f) => ({ name: f.name, text: await f.text() }))
        )
        setImportOwnerId(currentAssistantId === 'asst-default' ? '' : currentAssistantId)
        setImportExternal(files)
      } catch (e) {
        toast.error(t('chat.importFail', { e: errText(e) }))
      }
    }
    input.click()
  }

  const confirmImportExternal = async () => {
    const files = importExternal
    if (!files || importBusy) return
    setImportBusy(true)
    try {
      const r = await window.pocketai.importExternalConversations(files, importOwnerId || null)
      // §331 同一口径：safeHandle 的失败是 resolve 的 {ok:false,error}——不判就往下行读
      // r.warnings.length 会抛 TypeError，把真因（zod 拒／DB 关着）演成
      // 「Cannot read properties of undefined」，且 setImportExternal(null) 被跳过、文件清单残留在弹窗里
      if (hasIpcFailed(r)) {
        toast.error(t('chat.importFail', { e: ipcFailText(r, t('common.unknownError')) }))
        setImportExternal(null)
        return
      }
      if (r.conversationCount > 0) {
        toast.success(t('chat.importExternalOk', { c: r.conversationCount, m: r.messageCount }))
        await reloadConversations()
      }
      if (r.skippedConversationCount > 0) {
        toast.warning(t('chat.importExternalSkipped', { n: r.skippedConversationCount }))
      }
      // 会话级那句只数"整个文件/整个会话"，文件里逐行被跳过的数过去哪儿都不说 ⇒ 另补一句分类明细
      const droppedLine = importDroppedText(r.droppedMessages, t)
      if (droppedLine) toast.warning(droppedLine)
      // 告警是回码＋槽位，句子住在四语字典里（改前这里是把主进程发来的中文串原样拼一起上屏）
      if (r.warnings.length > 0) toast.error(r.warnings.map((w) => importWarningText(w, t)).join('\n'))
      if (r.conversationCount === 0 && r.skippedConversationCount === 0) {
        toast.error(t('chat.importFail', { e: t('chat.importExternalUnknown') }))
      }
      setImportExternal(null)
    } catch (e) {
      toast.error(t('chat.importFail', { e: errText(e) }))
    } finally {
      setImportBusy(false)
    }
  }

  // ---------- 加密导出/导入 ----------
  const [cryptoPrompt, setCryptoPrompt] = useState<null | { kind: 'export' | 'import'; id?: string }>(null)
  const [cryptoPwd, setCryptoPwd] = useState('')

  const handleExportEncrypted = (id: string) => {
    setCryptoPwd('')
    setCryptoPrompt({ kind: 'export', id })
  }
  const handleImportEncrypted = () => {
    setCryptoPwd('')
    setCryptoPrompt({ kind: 'import' })
  }
  const confirmCrypto = async () => {
    if (!cryptoPrompt) return
    const kind = cryptoPrompt.kind
    const pwd = cryptoPwd
    setCryptoPrompt(null); setCryptoPwd('')
    try {
      if (kind === 'export') {
        const r = await window.pocketai.exportConversationEncrypted(cryptoPrompt.id!, pwd)
        if (r.canceled) return
        if (!r.ok) { toast.error(t('chat.exportFail', { e: r.error ?? t('common.unknownError') })); return }
        toast.success(t('chat.exportSuccess', { path: r.path ?? '' }))
      } else {
        const r = await window.pocketai.importConversationEncrypted(pwd)
        if (r.canceled) return
        if (!r.ok) { toast.error(t('chat.importFail', { e: r.error ?? t('common.unknownError') })); return }
        toast.success(t('chat.importOk', { n: r.messageCount ?? 0 }))
        await reloadConversations()
      }
    } catch (e) {
      // IPC 层 reject（对话框打开失败/通道异常）：按导出/导入方向给出可见反馈
      toast.error(t(kind === 'export' ? 'chat.exportFail' : 'chat.importFail', { e: errText(e) }))
    }
  }

  const handleTargetsChange = (next: ChatTarget[]) => {
    userEditedTargetsRef.current = true
    setTargets(next)
    // v93：选了即存。还没建会话（currentConvId=null）时没有可写的行，发送时由 chat-service 补写。
    // 写失败只留日志：本次选择已生效在内存里，不该为一次配置落库失败弹 toast 打断用户。
    if (currentConvId) {
      const label = next.length
        ? next.map((t) => `${t.providerId}:${t.model}`).join(' | ')
        : null
      void window.pocketai.setConversationSelectedModel(currentConvId, label)
        .catch(reportIpcError('chat.setConversationSelectedModel'))
    }
  }

  /**
   * chat 三条通道（send／regenerate／resend）的失败收口（V4-Iter-196）。
   * safeHandle 把 handler 抛错转成 **{ok:false} 返回值**而不是 rejection ⇒ 只挂 .catch 等于没接失败：
   * 「未选择模型」与 BUDGET_EXCEEDED 预算硬阻断原先就是这么被咽掉的（转圈不消失、专门文案永不显示）。
   */
  const onChatSendFailed = (requestId: string, convId: string, msg: IpcFailureInput): void => {
    failStream(requestId, convId)
    // 自动发送的排队条已被 settleAfterRun 摘除；这里置位让 queueSendRef 包裹层把它放回队列，
    // 否则这条消息既不进对话也不回队列，用户只能重新输入。
    queueSendFailedRef.current = true
    const text = chatSendFailureText(msg, t) || t('common.unknownError')
    toast.error(text)
  }

  const handleSend = async (text: string, attachments?: ChatAttachment[], replyToId?: string | null, kbRefs?: string[]) => {
    if (isStreaming(currentConvId) || sendBusyRef.current) return
    sendBusyRef.current = true
    try {
    const useAgent = agentMode
    // P1-5：模板带来的勾选只对这一次 Agent 发送生效（渲染端只是转述用户意图，主进程会复核）
    const toolGrant = useAgent ? runbookGrant ?? undefined : undefined
    const validTargets = targets.filter((t) => t.providerId && t.model)
    if (validTargets.length === 0) return

    // 视觉模型校验：如果有图片附件但模型名不支持 vision，弹出警告
    if (attachments && attachments.some((a) => a.type === 'image')) {
      const VISION_MODEL_PATTERNS = /gpt-4o|gpt-4-vision|claude-3|claude-4|gemini.*vision|gemini.*pro|doubao-vision|qwen-vl|qwen2-vl|llava|vision/i
      const nonVisionTargets = validTargets.filter((t) => !VISION_MODEL_PATTERNS.test(t.model))
      if (nonVisionTargets.length > 0) {
        const modelList = nonVisionTargets.map((t) => t.model).join(', ')
        if (!(await confirm({ message: t('chatview.visionWarn', { models: modelList }) }))) {
          return
        }
      }
    }

    let convId = currentConvId
    if (!convId) {
      const c = await window.pocketai.createConversation(currentAssistantId)
      // §217：失败 ⇒ c.id 是 undefined，原来仍把 setCurrentConvId(undefined)＋往下 beginStream/sendMessage，会话列不出来、消息发给不存在的会话
      if (hasIpcFailed(c)) {
        toast.error(ipcFailText(c, t('common.unknownError')))
        return
      }
      convId = c.id
      const newConvId = c.id
      setCurrentConvId(convId)
      // A-1：新会话从空开始，消息归属立即记到它名下（否则首条流式消息会被「不属于当前会话」挡掉）
      messagesConvIdRef.current = convId
      setMessagesConvId(convId)
      setMessagesState('ready')
      // 新会话从空串键迁到真实 id；开了 Agent 就把这一格落库（重启后也记住）。
      // 失败不打断发送（这一发仍靠 payload 的 agentMode 走 Agent 链），但**必须说出来**：
      // 用户以为「Agent 模式开着」已经记住了，实际重启就丢 ⇒ 与同模块其它写失败一样走 toast。
      setAgentModeByConv((prev) => {
        const next = { ...prev }
        delete next[PENDING_AGENT_MODE_KEY]
        if (useAgent) next[newConvId] = true
        return next
      })
      if (useAgent) {
        void window.pocketai
          .setConversationAgentMode(newConvId, true)
          .then((r) => {
            if (hasIpcFailed(r)) {
              logIpcError('chat.setConversationAgentMode', r.error ?? '')
              toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
            }
          })
          .catch(reportIpcError('chat.setConversationAgentMode'))
      }
      await reloadConversations()
    }

    setMessages((prev) => [...prev, tempMessage('user', text)])

    // Agent 模式不建虚拟列：走既有 chat:send + agentMode，事件由 useStreamSession 归并成卡片
    const requestId = useAgent ? beginAgentStream(convId) : beginStream(convId, validTargets)
    if (!requestId) return
    // beginStream 已置 requestId，isStreaming() 现在能挡住重入，同步锁可以先放掉
    sendBusyRef.current = false

    window.pocketai
      .sendMessage(buildChatSendPayload({
        requestId,
        conversationId: convId,
        assistantId: currentAssistantId,
        content: text,
        targets: validTargets,
        agentMode: useAgent,
        attachments,
        replyToId,
        kbRefs,
        toolGrant
      }))
      .then((r) => {
        if (hasIpcFailed(r)) onChatSendFailed(requestId, convId, r)
      })
      .catch((e) => onChatSendFailed(requestId, convId, errText(e)))
    // 一次发送即消费掉这份授权草稿：下一轮不再自动继承模板勾选
    setRunbookGrant(null)
    setReplyToMessage(null)
    } finally {
      // 覆盖所有提前 return（vision 取消 / 建会话失败 / begin 失败）：同步锁必须释放，否则界面永久不能发送
      sendBusyRef.current = false
    }
  }
  // 队列的自动发送与排队条「发送」都走这里：始终指向当前渲染的 handleSend（含最新 agentMode/targets）。
  // 主进程可能在落库前拒绝（预算/无目标/正忙）：handleSend 走 onChatSendFailed 收口，
  // 这里据失败标记把已摘除的那条放回队列，避免静默丢消息。
  queueSendRef.current = async (text, attachments, clientRef) => {
    queueSendFailedRef.current = false
    await handleSend(text, attachments)
    if (queueSendFailedRef.current) {
      queueSendFailedRef.current = false
      restoreQueuedSent(clientRef, text)
    }
  }

  /**
   * P1-3a：从 banner 继续上次中断的 Agent 轮次。
   * 与 `handleSend` 的差别只有两处：**不插本地临时用户消息**（那条早就在库里）、**不发 chat:send**；
   * 流事件仍按新 requestId 走同一套 useStreamSession 归并。失败走 onChatSendFailed（toast + 卡片收尾）。
   */
  const handleResume = useCallback(() => {
    const cand = resumeCandidate
    const convId = currentConvId
    if (!cand || !convId || cand.state !== 'ready' || resumeBusy || isStreaming(convId)) return
    const requestId = beginAgentStream(convId)
    if (!requestId) return
    setResumeCandidate(null)
    setResumeBusy(true)
    window.pocketai
      .resumeChat({ requestId, conversationId: convId, resumeFromRequestId: cand.requestId })
      .then((r) => {
        if (hasIpcFailed(r)) onChatSendFailed(requestId, convId, r)
      })
      .catch((e) => onChatSendFailed(requestId, convId, errText(e)))
      .finally(() => setResumeBusy(false))
  }, [resumeCandidate, currentConvId, resumeBusy, isStreaming, beginAgentStream, onChatSendFailed])

  // 引用回复：ChatView 已查好完整消息，直接设置
  const handleSetReply = (msg: MessageRecord | null) => {
    setReplyToMessage(msg)
  }

  // 收藏星标：IPC 落库 + 本地 messages 同步（不 reload，零闪烁）；收藏列表内取消收藏也走这里
  const handleToggleStar = useCallback(async (id: string, starred: boolean) => {
    try {
      const r = await window.pocketai.setMessageStarred(id, starred)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, starred } : m)))
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }, [toast, t])

  /** 批量收藏/取消收藏：逐条落库后一次本地 map；部分失败仍同步已成功者 */
  const handleBatchToggleStar = useCallback(async (ids: string[], starred: boolean) => {
    const ok = new Set<string>()
    let firstFailure: { error?: string } | null = null
    await Promise.all(ids.map(async (id) => {
      try {
        const r = await window.pocketai.setMessageStarred(id, starred)
        if (hasIpcFailed(r)) {
          if (!firstFailure) firstFailure = r
          return
        }
        ok.add(id)
      } catch { /* 单条失败静默跳过 */ }
    }))
    setMessages((prev) => prev.map((m) => (ok.has(m.id) ? { ...m, starred } : m)))
    if (firstFailure) {
      toast.error(t('common.opFailed', { msg: ipcFailText(firstFailure, t('common.unknownError')) }))
    }
  }, [toast, t])

  // 消息置顶：上限前置检查（主进程 repo 兜底）→ IPC 落库 → 本地 messages 与置顶独立列表同步（不 reload，零闪烁）
  const handleToggleMessagePin = useCallback(async (id: string, pinned: boolean) => {
    const convId = currentConvRef.current
    if (
      pinned &&
      pinnedState &&
      pinnedState.convId === convId &&
      pinnedState.list.length >= MAX_PINNED_MESSAGES_PER_CONVERSATION
    ) {
      toast.error(t('chat.pinFull', { n: MAX_PINNED_MESSAGES_PER_CONVERSATION }))
      return
    }
    try {
      const r = await window.pocketai.setMessagePinned(id, pinned)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, pinned } : m)))
      // 独立列表同步：置顶追加到末尾（与主进程 pin_order = max+1 一致），取消则移除；先作废在途旧读数
      pinnedSeqRef.current++
      setPinnedErrState(null)
      setPinnedState((prev) => {
        if (!prev || prev.convId !== convId) return prev
        if (!pinned) return { convId: prev.convId, list: prev.list.filter((m) => m.id !== id) }
        if (prev.list.some((m) => m.id === id)) return prev
        const target = messagesRef.current.find((m) => m.id === id)
        if (!target) return prev
        return { convId: prev.convId, list: [...prev.list, { ...target, pinned: true }] }
      })
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }, [toast, t, pinnedState])

  /** 置顶拖拽排序：乐观改写本地顺序 → IPC 重写 pin_order；失败 toast 并重读（以主进程为准） */
  const handleReorderPinned = useCallback(async (ids: string[]) => {
    const convId = currentConvRef.current
    if (!convId) return
    const prevList = pinnedState && pinnedState.convId === convId ? pinnedState.list : null
    if (prevList) {
      const byId = new Map(prevList.map((m) => [m.id, m]))
      const nextList = ids.map((id) => byId.get(id)).filter((m): m is MessageRecord => !!m)
      if (nextList.length === prevList.length) setPinnedState({ convId, list: nextList })
    }
    try {
      const r = await window.pocketai.reorderPinnedMessages(convId, ids)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        void loadPinnedMessages(convId)
        return
      }
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
      void loadPinnedMessages(convId)
    }
  }, [toast, t, pinnedState, loadPinnedMessages])

  /** 多选消息导出 Markdown：按会话内顺序过滤 → 构建 → 主进程另存为单文件；不清选择 */
  const handleExportMessages = useCallback(async (ids: string[]) => {
    const idSet = new Set(ids)
    const picked = messages.filter((m) => idSet.has(m.id))
    if (picked.length === 0) return
    const conv = conversations.find((c) => c.id === currentConvId)
    const assistantName = nameOfAssistant(conv?.assistantId)
    const title = conv?.title || 'PocketAI'
    const md = buildMessagesMarkdown({ title, assistantName }, picked)
    try {
      const r = await window.pocketai.exportMessages({
        defaultName: messagesExportName(title, picked.length),
        content: md
      })
      if (r.canceled) return
      if (!r.ok) {
        toast.error(t('chat.exportFail', { e: r.error ?? t('common.unknownError') }))
        return
      }
      if (r.path) toast.success(t('chat.exportSuccess', { path: r.path }))
    } catch (e) {
      toast.error(t('chat.exportFail', { e: errText(e) }))
    }
  }, [messages, conversations, currentConvId, assistants, toast, t])

  /** 导出拖拽准备：与 handleExportMessages 同构构建 Markdown，写临时文件返回拖拽路径（不写则 null 退化） */
  const handlePrepareMessagesDrag = useCallback(async (ids: string[]): Promise<string | null> => {
    const idSet = new Set(ids)
    const picked = messages.filter((m) => idSet.has(m.id))
    if (picked.length === 0) return null
    const conv = conversations.find((c) => c.id === currentConvId)
    const assistantName = nameOfAssistant(conv?.assistantId)
    const title = conv?.title || 'PocketAI'
    const md = buildMessagesMarkdown({ title, assistantName }, picked)
    try {
      const r = await window.pocketai.prepareExportDrag({
        defaultName: messagesExportName(title, picked.length),
        ext: 'md',
        content: md
      })
      return r.ok && r.path ? r.path : null
    } catch {
      return null
    }
  }, [messages, conversations, currentConvId, assistants])

  // ---------- 会话分组文件夹 ----------
  /** 本地 patch 会话分组归属（活跃+归档两列表） */
  const patchConvGroup = useCallback((convId: string, groupId: string | null) => {
    const patch = (list: ConversationRecord[]) =>
      list.some((c) => c.id === convId && c.groupId !== groupId)
        ? list.map((c) => (c.id === convId ? { ...c, groupId } : c))
        : list
    setConversations((prev) => patch(prev))
    setArchivedConversations((prev) => patch(prev))
  }, [])

  const handleCreateGroup = useCallback(async (name: string): Promise<boolean> => {
    try {
      const g = await window.pocketai.createConversationGroup(currentAssistantId, name)
      // 不判就会把失败对象当分组记录塞进列表并 return true（调用方据此关弹窗）⇒ 幻影分组
      if (hasIpcFailed(g)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(g, t('common.unknownError')) }))
        return false
      }
      setGroups((prev) => [...prev, g])
      return true
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
      return false
    }
  }, [currentAssistantId, toast, t])

  const handleRenameGroup = useCallback(async (id: string, name: string) => {
    try {
      const r = await window.pocketai.renameConversationGroup(id, name)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      setGroups((prev) => prev.map((g) => (g.id === id ? { ...g, name } : g)))
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }, [toast, t])

  /** 解散组：IPC 事务内解绑会话；本地同步移除组并把组内会话置回未分组 */
  const handleDeleteGroup = useCallback(async (id: string) => {
    try {
      const r = await window.pocketai.deleteConversationGroup(id)
      // safeHandle 失败是已 resolve 的 {ok:false}：不判就会把库里还在的组从界面摘掉，重启后组复活
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      setGroups((prev) => prev.filter((g) => g.id !== id))
      setConversations((prev) => prev.map((c) => (c.groupId === id ? { ...c, groupId: null } : c)))
      setArchivedConversations((prev) => prev.map((c) => (c.groupId === id ? { ...c, groupId: null } : c)))
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }, [toast, t])

  /** 移动会话到文件夹（null=移出）；乐观本地更新，失败回滚由 reload 兜底 */
  const handleMoveConv = useCallback(async (convId: string, groupId: string | null) => {
    patchConvGroup(convId, groupId)
    try {
      const r = await window.pocketai.setConversationGroup(convId, groupId)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        void reloadConversations()
        return
      }
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
      void reloadConversations()
    }
  }, [patchConvGroup, reloadConversations, toast, t])

  /** 改归属助手（null=自由会话）。主进程会一并清掉分组（组按助手过滤），所以移动后必重拉列表 */
  const handleSetAssistant = useCallback(
    async (convId: string, assistantId: string | null) => {
      try {
        const r = await window.pocketai.setConversationAssistant({ id: convId, assistantId })
        if (!r.ok) {
          toast.error(r.error ?? t('chat.moveToAssistantFail'))
          void reloadConversations()
          return
        }
        void reloadConversations()
      } catch (e) {
        toast.error(errText(e))
      }
    },
    [reloadConversations, toast, t]
  )

  /** 设置会话备注（乐观本地更新两列表，失败回滚由 reload 兜底） */
  const handleSetNote = useCallback(async (convId: string, note: string | null) => {
    const patch = (list: ConversationRecord[]) =>
      list.map((c) => (c.id === convId ? { ...c, note } : c))
    setConversations((prev) => patch(prev))
    setArchivedConversations((prev) => patch(prev))
    try {
      const r = await window.pocketai.setConversationNote(convId, note)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        void reloadConversations()
        return
      }
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
      void reloadConversations()
    }
  }, [reloadConversations, toast, t])

  /** 设置会话级系统提示词覆盖（乐观本地更新，失败回滚由 reload 兜底） */
  const handleSetSystemPromptOverride = useCallback(async (convId: string, text: string | null) => {
    const patch = (list: ConversationRecord[]) =>
      list.map((c) => (c.id === convId ? { ...c, systemPromptOverride: text } : c))
    setConversations((prev) => patch(prev))
    setArchivedConversations((prev) => patch(prev))
    try {
      const r = await window.pocketai.setConversationSystemPromptOverride(convId, text)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        void reloadConversations()
        return
      }
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
      void reloadConversations()
    }
  }, [reloadConversations, toast, t])

  /**
   * 切换 Agent 模式（P0-4b-1）：先写库再留本地乐观值。
   * 已有会话：`conversation:set-agent-mode` 落库；失败就把乐观值撤回并报出来，
   * 否则屏上"开了"而下次重启还是关的。尚未建会话：只动空串键，建会话时再落库。
   */
  const handleToggleAgentMode = (): void => {
    const id = currentConvId
    const next = !agentMode
    if (!id) {
      setAgentModeByConv((prev) => ({ ...prev, [PENDING_AGENT_MODE_KEY]: next }))
      return
    }
    setAgentModeByConv((prev) => ({ ...prev, [id]: next }))
    const revert = (): void => {
      setAgentModeByConv((prev) => {
        const copy = { ...prev }
        delete copy[id]
        return copy
      })
    }
    window.pocketai
      .setConversationAgentMode(id, next)
      .then((r) => {
        if (hasIpcFailed(r)) {
          revert()
          toast.error(ipcFailText(r, t('common.unknownError')))
        }
      })
      .catch((e: unknown) => {
        revert()
        toast.error(t('common.opFailed', { msg: errText(e) }))
        reportIpcError('chat.setConversationAgentMode')(e)
      })
  }

  const handleStop = () => {
    abort(currentConvId)
  }

  const handleDeleteMessage = useCallback(async (id: string) => {
    try {
      const r = await window.pocketai.deleteMessage(id)
      // safeHandle 失败是已 resolve 的 {ok:false}：不判就照常重读，消息还在却没有任何原因提示
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      if (currentConvId) loadMessages(currentConvId)
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }, [currentConvId, loadMessages, toast, t])

  const handleDeleteMessages = useCallback(async (ids: string[]) => {
    try {
      const res = await window.pocketai.deleteMessagesBatch(ids)
      if (!res.ok) throw new Error('delete failed')
      if (currentConvId) loadMessages(currentConvId)
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }, [currentConvId, loadMessages, toast, t])

  /** 上下文管理 P2：手动压缩上下文（较早对话合并为摘要，原始消息保留在界面里） */
  const handleCompactContext = useCallback(async () => {
    const convId = currentConvId
    if (!convId || compactingContext) return
    setCompactingContext(true)
    try {
      const primary = targets.find((t) => t.providerId && t.model)
      const r = await window.pocketai.compactConversation(
        convId,
        primary ? { providerId: primary.providerId, model: primary.model } : undefined
      )
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      if (!r.compressed) {
        toast.info(t('chat.compactNothing'))
        return
      }
      toast.success(t('chat.compactDone', { n: r.covered }))
      await reloadConversations()
      // 跨助手跳转的会话不在列表里，徽标靠单条读回那份记录，这里同步覆盖 id
      if (agentModeRecord?.id === convId) {
        try {
          const fresh = await window.pocketai.getConversation(convId)
          if (fresh) {
            const coveredIds = (fresh as ConversationRecord).contextSummaryCoveredIds ?? null
            setAgentModeRecord((prev) =>
              prev && prev.id === convId ? { ...prev, contextSummaryCoveredIds: coveredIds } : prev
            )
          }
        } catch {
          /* 徽标刷新失败不影响压缩结果 */
        }
      }
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    } finally {
      setCompactingContext(false)
    }
  }, [currentConvId, compactingContext, targets, toast, t, reloadConversations, agentModeRecord])

  /** 取消手动压缩：恢复完整历史进上下文 */
  const handleUncompactContext = useCallback(async () => {
    const convId = currentConvId
    if (!convId) return
    try {
      const r = await window.pocketai.uncompactConversation(convId)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      toast.success(t('chat.uncompactDone'))
      await reloadConversations()
      setAgentModeRecord((prev) =>
        prev && prev.id === convId ? { ...prev, contextSummaryCoveredIds: null } : prev
      )
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    }
  }, [currentConvId, toast, t, reloadConversations])

  /** 清空对话：删掉本会话全部消息（保留会话），确认后执行 */
  const handleClearConversation = useCallback(async () => {
    const convId = currentConvId
    if (!convId || clearingConversation) return
    const ok = await confirm({
      title: t('chat.clearConfirmTitle'),
      message: t('chat.clearConfirmBody'),
      confirmText: t('chat.clearConfirmAction'),
      danger: true
    })
    if (!ok) return
    setClearingConversation(true)
    try {
      const r = await window.pocketai.clearConversationMessages(convId)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      setMessages([])
      setHasOlder(false)
      setPinnedState(null)
      setPinnedErrState(null)
      setAgentModeRecord((prev) =>
        prev && prev.id === convId ? { ...prev, contextSummaryCoveredIds: null } : prev
      )
      loadMessages(convId)
      await reloadConversations()
      toast.success(t('chat.clearDone', { n: r.deleted }))
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    } finally {
      setClearingConversation(false)
    }
  }, [currentConvId, clearingConversation, confirm, toast, t, loadMessages, reloadConversations])

  /** 上下文管理 P2：清除旧工具结果正文（保留最近几条原文，其余替换为占位落库） */
  const handleClearOldToolResults = useCallback(async () => {
    const convId = currentConvId
    if (!convId || clearingToolResults) return
    setClearingToolResults(true)
    try {
      const r = await window.pocketai.clearOldToolResults(convId)
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      if (r.cleared === 0) {
        toast.info(t('chat.clearToolResultsNothing'))
        return
      }
      toast.success(t('chat.clearToolResultsDone', { n: r.cleared }))
      loadMessages(convId)
    } catch (e) {
      toast.error(t('common.opFailed', { msg: errText(e) }))
    } finally {
      setClearingToolResults(false)
    }
  }, [currentConvId, clearingToolResults, toast, t, loadMessages])

  const handleRegenerate = useCallback(async (messageId: string) => {
    if (isStreaming(currentConvId)) return // 正在流式中
    const validTargets = targets.filter((t) => t.providerId && t.model)
    if (validTargets.length === 0 || !currentConvId) return

    const requestId = beginStream(currentConvId, validTargets)
    if (!requestId) return

    // 旧回复保留为分支；新分支生成中由 liveColumns 以虚拟批次显示
    // 生成完成后自动把该轮切到新分支（batchId = requestId）
    const old = messages.find((m) => m.id === messageId)
    const turnKey = old?.parentId ?? messageId
    focusNewBranch(turnKey, requestId)

    window.pocketai
      .regenerateMessage({
        requestId,
        conversationId: currentConvId,
        assistantId: currentAssistantId,
        messageId,
        targets: validTargets
      })
      .then((r) => {
        if (hasIpcFailed(r)) onChatSendFailed(requestId, currentConvId, r)
      })
      .catch((e) => onChatSendFailed(requestId, currentConvId, errText(e)))
  }, [targets, currentConvId, currentAssistantId, messages, isStreaming, beginStream, focusNewBranch, failStream])

  // 助手配置导入导出：主进程负责文件对话框与落盘，此处只做结果提示与列表刷新
  const handleExportAssistants = useCallback(async () => {
    const r = await window.pocketai.exportAssistants()
    if (!r.ok) {
      toast.error(r.error)
      return
    }
    if ('canceled' in r && r.canceled) return
    if ('count' in r) toast.success(t('rail.exportDone', { count: r.count }))
  }, [toast, t])

  const handleImportAssistants = useCallback(async () => {
    // 导入结果落地：刷新列表 + 摘要提示；工具授权一律不随导入生效（SEC-3），单独提示重勾
    const applyResult = async (
      r: { imported: number; overwritten: number; skipped: number; droppedKb: number; droppedSkills: number; droppedTools: number }
    ) => {
      await reloadAssistants()
      toast.success(t('rail.importDone', { imported: r.imported, overwritten: r.overwritten, skipped: r.skipped }))
      if (r.droppedKb > 0 || r.droppedSkills > 0) {
        toast.error(t('rail.importDropped', { kb: r.droppedKb, skills: r.droppedSkills }))
      }
      if (r.droppedTools > 0) toast.warning(t('rail.importToolsDropped', { n: r.droppedTools }))
    }

    const r = await window.pocketai.importAssistants()
    if (!r.ok) {
      toast.error(r.error)
      return
    }
    if ('canceled' in r && r.canceled) return
    // 同名覆盖需逐条确认（主进程只暂存对话框选中的路径，确认后同一份文件才会写入）
    if ('needsConfirm' in r) {
      const ok = await confirm({
        title: t('rail.importConfirmTitle'),
        message: `${t('rail.importConfirmBody', { names: r.conflicts.join('、') })}\n\n${t('rail.importToolsDropped', { n: r.droppedTools })}`,
        danger: true
      })
      if (!ok) return
      const again = await window.pocketai.importAssistants({ confirmToken: r.confirmToken })
      if (!again.ok) {
        toast.error(again.error)
        return
      }
      if ('canceled' in again || 'needsConfirm' in again) return
      await applyResult(again)
      return
    }
    if ('imported' in r) await applyResult(r)
  }, [confirm, reloadAssistants, toast, t])

  // 消息右键「提醒我」：正文截取 200 字，带会话 id 落库；到点由系统通知
  const handleRemind = useCallback(
    async (messageId: string, fireAt: number, repeatRule?: ReminderRepeatRule) => {
    const msg = messages.find((m) => m.id === messageId)
    const text = msg ? buildReminderText(msg.content ?? '') : ''
    if (!text) {
      toast.error(t('reminder.menu.emptyText'))
      return
    }
    try {
      const r = await window.pocketai.createReminder({
        text,
        fireAt,
        conversationId: currentConvId ?? null,
        ...(repeatRule ? { repeatRule } : {})
      })
      // §331：这一发的成功形状是 `{ok:true,id,fireAt}`、失败是 safeHandle 折出来的 `{ok:false}`——
      // 改前整个返回值不接，时间已过／超过 30 天／待发达上限时照样派发角标事件＋弹「已设置提醒」，
      // 而库里根本没建（P4 批次 2 前 Agent 壳的同链路调用点早已判过）。失败就说不建成的原因，且不再刷新角标。
      if (hasIpcFailed(r)) {
        toast.error(t('common.opFailed', { msg: ipcFailText(r, t('common.unknownError')) }))
        return
      }
      // 通知 Sidebar 角标即时刷新（创建无 IPC 广播，本地事件轻量通知）
      window.dispatchEvent(new Event(REMINDERS_CHANGED_EVENT))
      toast.success(
        t(reminderCreatedToastKey(repeatRule), {
          time: formatDateTime(fireAt)
        })
      )
    } catch (e) {
      toast.error(errText(e))
    }
  }, [messages, currentConvId, toast, t])

  // 普通流式虚拟列必须按会话隔离：流在 A 跑、用户切到 B 时不能把 A 的实时字画进 B。
  // Agent 实时卡已有 convId 判据，这里对齐普通流。
  // 方案 C 2026-12-12：从 Map 里查当前会话是否在 activeStreams 中（替代原 getStreamingConvId 单个变量）
  const activeConvs = getActiveConvs()
  const hasActive = !!currentConvId && activeConvs.has(currentConvId)
  const visibleLiveColumns = hasActive ? liveColumns : null

  return (
    <div className="flex h-full min-w-0 relative">
      {/* 左栏：助手 + 该助手的会话 */}
      <div className="w-[272px] shrink-0 flex flex-col bg-[var(--color-sidebar)] border-r border-[var(--color-border)]">
        <AssistantRail
          assistants={assistants}
          activeId={currentAssistantId}
          onSelect={handleSelectAssistant}
          onEdit={handleEditAssistant}
          onOpenMarket={() => { setMarketDetailId(undefined); setMarketOpen(true) }}
          onExport={() => void handleExportAssistants()}
          onImport={() => void handleImportAssistants()}
        />
        {assistantsUnread && (
          <div className="px-3 py-2 border-b border-[var(--color-border)]">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <LoadFailNotice what={t('common.assistantsList')} msg={assistantsUnread.error} />
              <button
                data-testid="assistants-retry"
                className="btn-ghost text-[11px] py-0.5 px-2 shrink-0"
                onClick={() => void reloadAssistants()}
              >
                {t('agent.retryRead')}
              </button>
            </div>
          </div>
        )}
        <div className="flex-1 min-h-0 flex flex-col">
          <ConversationList
            conversations={conversations}
            conversationsUnread={conversationsUnread}
            listState={listState}
            currentId={currentConvId}
            onSelect={handleSelectConv}
            onNew={handleNewConv}
            onDelete={handleDeleteConv}
            onRename={handleRenameConv}
            onExport={handleExportConv}
            onExportHtml={handleExportHtml}
            onExportPdf={handleExportPdf}
            onExportEncrypted={handleExportEncrypted}
            onBatchExport={handleBatchExport}
            onBatchExportSelected={(fmt, convs) => void handleBatchExport(fmt, convs)}
            batchExportProgress={batchProgress}
            onBatchDelete={handleBatchDeleteConv}
            onImport={handleImportConv}
            onImportEncrypted={handleImportEncrypted}
            onImportExternal={() => void handleImportExternal()}
            onSelectMessage={handleSelectMessage}
            archivedConversations={archivedConversations}
            archivedUnread={archivedUnread}
            onTogglePin={handleTogglePin}
            onSetArchived={handleSetArchived}
            onToggleStar={handleToggleStar}
            groups={groups}
            groupsUnread={groupsUnread}
            // §354：那三张「读不到」的脸共用的重读入口——一发重拉三份（§351 会话栏那两处同形）。
            // 换助手／删会话那些动作的 onClick 里也有 reloadConversations，但它们都带副作用，不算这一屏的出口
            onReloadLists={() => void reloadConversations()}
            onCreateGroup={handleCreateGroup}
            onRenameGroup={handleRenameGroup}
            onDeleteGroup={handleDeleteGroup}
            onMoveConv={handleMoveConv}
            assistants={assistants}
            onSetAssistant={handleSetAssistant}
            onSetNote={handleSetNote}
            embedded
          />
        </div>
      </div>

      {/* §352：这一发的重拉者 `loadMessages` 本来就具名，可屏上没一颗键点得到它——换会话会重拉，
          但"这条会话的消息读不到"没有出口（删除那两处在消息读不到时根本没有行可点）。 */}
      {msgsReadErr && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <LoadFailNotice msg={msgsReadErr} />
          <button
            data-testid="chat-messages-read-retry"
            className="text-xs underline text-[var(--color-text-muted)]"
            onClick={() => { if (currentConvId) loadMessages(currentConvId) }}
          >
            {t('agent.retryRead')}
          </button>
        </div>
      )}
      {/* §264 第五面：草稿那一读没读到⇒输入框是空的，看起来像"这条会话没存过草稿"（📝 那行的凭据）。
          说一句＋一次重试；这一处与 ChatModule 其余几发一样，全仓不挂载⇒**只有源码级判据**。 */}
      {draftUnread && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <LoadFailNotice what={t('chat.draftBlock')} msg={ipcFailText(draftUnread, t('common.unknownError'))} />
          <button
            className="text-xs px-1.5 py-0.5 rounded border border-[var(--color-border)]"
            onClick={() => { if (currentConvId) loadDraft(currentConvId) }}
          >
            {t('agent.retryRead')}
          </button>
        </div>
      )}
      {/* §357：服务商清单读不到那一档。以前这一发不判信封⇒失败对象被当数组写进 state⇒渲染期
          `providers.some(...)` 抛 TypeError⇒根 error boundary 把整个应用换成「界面出错了」（真机现测＝台账 §357）。
          现在：上一份清单留着（已选那台还能用）＋这句原因上屏＋一颗同级键。
          这一处**只有源码级判据**——ChatModule 全仓不挂载（§264／§266 同判），键的牙由 §350 那面闸门按身份钉住。 */}
      {providersUnread && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <LoadFailNotice what={t('common.providersList')} msg={ipcFailText(providersUnread, t('common.unknownError'))} />
          <button
            data-testid="chat-providers-read-retry"
            className="text-xs px-1.5 py-0.5 rounded border border-[var(--color-border)]"
            onClick={() => void loadProviders('reactivate')}
          >
            {t('agent.retryRead')}
          </button>
        </div>
      )}
      {/* §266 第六面：「停止」没送到主进程⇒流还在跑、token 还在烧，屏上却零字（旧写法那条 `.catch` 对 safeHandle 的
          失败对象是死代码）。这一处**不再配一颗重试键**：流式期间 Composer 里那颗「停止」本来就还在，再按一次就是重发；
          句子也随流式落定自己作废（hook 的 finalize）。ChatModule 全仓不挂载⇒这句同样**只有源码级判据**，hook 那侧有行为用例。 */}
      {stopUnread && (
        <div role="alert" className="text-xs text-[var(--color-danger)]">
          {t('common.stopNotSent', { msg: ipcFailText(stopUnread, t('common.unknownError')) })}
        </div>
      )}
      {currentAssistantDisabled && (
        <div role="status" className="mx-auto max-w-3xl mb-1 text-[11px] text-[var(--color-text-muted)]">
          {t('am.disabledHint')}
        </div>
      )}
      <ChatView
        providers={providers}
        targets={targets}
        onTargetsChange={handleTargetsChange}
        messages={visibleMessages}
        messagesLoading={messagesLoading}
        hasOlder={hasOlder}
        loadingOlder={loadingOlder}
        onLoadOlder={loadOlder}
        liveColumns={visibleLiveColumns}
        streaming={visibleLiveColumns !== null || (agentRunning && hasActive)}
        agentMode={agentMode}
        onToggleAgentMode={handleToggleAgentMode}
        agentLive={agentStream && agentStream.convId === currentConvId ? agentStream.messages : null}
        liveSteps={agentStream && agentStream.convId === currentConvId ? liveSteps : []}
        modelExtras={modelExtras}
        sessionStats={sessionStats}
        sessionStatsUnread={sessionStatsUnread}
        onRetrySessionStats={retrySessionStats}
        noToolCallNotice={zeroToolNote.visible}
        noToolMcpHeldBack={zeroToolNote.mcpHeldBack}
        textProtocolForced={modelExtras.textProtocolForced}
        onCloseNoToolCallNotice={() => zeroToolNote.setVisible(false)}
        onEnableTextProtocol={() => void modelExtras.setTextProtocol(true)}
        queue={visibleQueue}
        queueFull={visibleQueue.length >= MAX_QUEUE_ITEMS}
        onQueue={enqueueText}
        onInterject={interjectText}
        onDropQueued={dropQueued}
        onSendQueuedNow={sendQueuedNow}
        runsByTurn={runsByTurn}
        runsUnread={runsUnread}
        readonly={subSessionReadonly}
        onBackToParent={subSessionReadonly ? handleBackFromSubSession : undefined}
        restoreTurnAnchor={
          subReturnAnchor && currentConvId === subReturnAnchor.parentId ? subReturnAnchor : null
        }
        onRestoreTurnAnchorApplied={handleRestoreAnchorApplied}
        welcomeMessage={currentAssistant ? assistantDisplayWelcome(currentAssistant, t) : undefined}
        assistantName={currentAssistant ? assistantDisplayName(currentAssistant, t) : undefined}
        assistant={currentAssistant}
        onAssistantUpdated={handleAssistantUpdated}
        onSend={handleSend}
        onStop={handleStop}
        onRegenerate={handleRegenerate}
        resumeCandidate={resumeCandidate}
        resumeBusy={resumeBusy}
        onResume={handleResume}
        onDeleteMessage={handleDeleteMessage}
        onDeleteMessages={handleDeleteMessages}
        focusBranch={focusBranch}
        focusMessageId={focusMessageId}
        focusMessageNonce={focusMessageNonce}
        focusRunRequestId={focusRunRequestId}
        onOpenSubSession={handleOpenSubSession}
        childConversations={childConversations}
        onApplyRunbook={handleApplyRunbook}
        onSaveRunAsRunbook={handleSaveRunAsRunbook}
        onSaveConversationAsRunbook={handleSaveConversationAsRunbook}
        replyToMessage={replyToMessage}
        onReply={handleSetReply}
        onToggleStar={handleToggleStar}
        onBatchToggleStar={handleBatchToggleStar}
        onExportMessages={handleExportMessages}
        onPrepareMessagesDrag={handlePrepareMessagesDrag}
        draftKey={currentConvId ?? ''}
        draft={activeDraft}
        onDraftChange={handleDraftChange}
        onDraftCommit={commitDraft}
        systemPromptOverride={conversations.find((c) => c.id === currentConvId)?.systemPromptOverride ?? null}
        onSetSystemPromptOverride={currentConvId ? (text) => handleSetSystemPromptOverride(currentConvId, text) : undefined}
        onRemind={handleRemind}
        onTogglePin={handleToggleMessagePin}
        pinnedMessages={pinnedMessagesForView}
        pinnedReadErr={pinnedReadErrForView}
        onRetryPinned={currentConvId ? () => void loadPinnedMessages(currentConvId) : undefined}
        onReorderPinned={handleReorderPinned}
        fromFallbackIds={fromFallbackIds}
        capabilityRefsById={capabilityRefsById}
        routeMetaById={routeMetaById}
        onCompactContext={subSessionReadonly ? undefined : handleCompactContext}
        onUncompactContext={subSessionReadonly ? undefined : handleUncompactContext}
        onClearConversation={subSessionReadonly ? undefined : handleClearConversation}
        onClearToolResults={subSessionReadonly ? undefined : handleClearOldToolResults}
        compacting={compactingContext}
        clearing={clearingConversation}
        clearingToolResults={clearingToolResults}
        compactedCount={currentConvRecord?.contextSummaryCoveredIds?.length ?? 0}
      />

      {marketOpen && (
        <AssistantMarket
          providers={providers}
          onClose={() => { setMarketOpen(false); setMarketDetailId(undefined) }}
          onChanged={reloadAssistants}
          initialDetailId={marketDetailId}
          onUse={(id) => {
            handleSelectAssistant(id)
            handleNewConv()
            setMarketOpen(false)
            setMarketDetailId(undefined)
          }}
        />
      )}

      {/* 外部导入归属选择窗：选好文件后确认归属助手再入库 */}
      {importExternal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-overlay)]"
          onClick={() => { if (!importBusy) setImportExternal(null) }}
        >
          <div
            className="bg-[var(--color-bg-elevated)] border border-[var(--color-border)] rounded-[var(--radius-lg)] shadow-[var(--shadow-soft)] w-96 p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold mb-1">{t('chat.importExternalTitle')}</h3>
            <p className="text-xs text-[var(--color-text-muted)] mb-3">
              {t('chat.importExternalFiles', { n: importExternal.length })}
              <span className="block mt-1 truncate" title={importExternal.map((f) => f.name).join(', ')}>
                {importExternal.slice(0, 3).map((f) => f.name).join(', ')}
                {importExternal.length > 3 ? ` … +${importExternal.length - 3}` : ''}
              </span>
            </p>
            <label className="block text-xs text-[var(--color-text-muted)] mb-1">
              {t('chat.importExternalOwner')}
            </label>
            <Select
              value={importOwnerId}
              onChange={(v) => setImportOwnerId(v)}
              disabled={importBusy}
              className="w-full px-2 py-2 border border-[var(--color-border)] rounded bg-[var(--color-input-bg)] text-sm outline-none focus:border-[var(--color-text-weak)] mb-4"
              options={[
                { value: '', label: t('chat.importExternalOwnerNone') },
                ...assistants
                  .filter((a) => a.id !== 'asst-default')
                  .map((a) => ({ value: a.id, label: assistantDisplayName(a, t) }))
              ]}
            />
            <div className="flex gap-2 justify-end">
              <button
                onClick={() => setImportExternal(null)}
                disabled={importBusy}
                className="px-3 py-1.5 text-xs border border-[var(--color-border)] rounded hover:bg-[var(--color-hover-overlay)] disabled:opacity-50"
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={() => void confirmImportExternal()}
                disabled={importBusy}
                className="px-3 py-1.5 text-xs bg-[var(--color-text)] text-[var(--color-surface)] rounded disabled:opacity-50 hover:opacity-90"
              >
                {importBusy ? t('common.loading') : t('chat.importExternalShort')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 密码弹窗 — 加密导出/导入 */}
      {cryptoPrompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-overlay)]" onClick={() => setCryptoPrompt(null)}>
          <div className="bg-[var(--color-bg-elevated)] border border-[var(--color-border)] rounded-[var(--radius-lg)] shadow-[var(--shadow-soft)] w-96 p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-semibold mb-1">
              {cryptoPrompt.kind === 'export' ? t('chatview.exportTitle') : t('chatview.importTitle')}
            </h3>
            <p className="text-xs text-[var(--color-text-muted)] mb-4">
              {cryptoPrompt.kind === 'export'
                ? t('chatview.exportPwdHint')
                : t('chatview.importPwdHint')}
            </p>
            <input
              type="password"
              autoFocus
              value={cryptoPwd}
              onChange={(e) => setCryptoPwd(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) confirmCrypto(); if (e.key === 'Escape') setCryptoPrompt(null) }}
              placeholder={t('common.enterPassword')}
              className="w-full px-3 py-2 border border-[var(--color-border)] rounded bg-[var(--color-input-bg)] text-sm outline-none focus:border-[var(--color-text-weak)]"
            />
            <div className="flex gap-2 mt-4 justify-end">
              <button onClick={() => setCryptoPrompt(null)} className="px-3 py-1.5 text-xs border border-[var(--color-border)] rounded hover:bg-[var(--color-hover-overlay)]">{t('common.cancel')}</button>
              <button onClick={confirmCrypto} disabled={!cryptoPwd} className="px-3 py-1.5 text-xs bg-[var(--color-text)] text-[var(--color-surface)] rounded disabled:opacity-50 hover:opacity-90">
                {cryptoPrompt.kind === 'export' ? t('chatview.export') : t('chatview.decryptImport')}
              </button>
            </div>
          </div>
        </div>
      )}

      {dialog}
    </div>
  )
}

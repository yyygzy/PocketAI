import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentChunkEvent, ChatDoneEvent, ChatRouteMeta, ChatTarget } from '../../../../shared/types'
import type { RunbookRef } from '../../../../shared/runbook'
import type { CompareColumn } from './ComparisonColumns'
import type { FocusBranch } from './ChatView'
import type { AgentMessage, LiveStep } from '../../components/agent/agent-shared'
import { reduceLiveSteps } from '../../components/agent/agent-shared'
import { messagesReducer } from './messages-reducer'
import { hasIpcFailed, logIpcError } from '../../utils/ipc'
import { errText } from '../../utils/error'

/**
 * 流式会话 hook：收口 ChatModule 中散落的 6 个流式 ref（requestId/finalized/
 * totalColumns/settledCount/focusNonce/streamingConv）与相关状态（liveColumns、
 * focusBranch）及事件订阅逻辑。
 *
 * 暴露的原子操作：
 * - beginStream  发起流式：初始化 ref + liveColumns，返回 requestId（忙时返回 null）
 * - failStream   IPC reject 兜底：清 ref + 清 liveColumns + 按需重载消息
 * - focusNewBranch  regenerate/resend 用：发分支聚焦信号（nonce 自增）
 * - abort        中止当前流式
 * - isStreaming  是否流式中（ref 直读，handler 内可安全调用）
 *
 * init 期数据加载（providers/assistants）仍由 ChatModule 自行处理，本 hook 只管流式。
 */
export interface UseStreamSessionOptions {
  /** finalize 后按需重载消息（仅当当前会话仍为流式会话时） */
  loadMessages: (convId: string) => void | Promise<void>
  /** finalize 后刷新会话列表 */
  reloadConversations: () => void
  /** 读取当前会话 id（finalize 时判断是否仍需 loadMessages） */
  getCurrentConvId: () => string | null
  /**
   * 全部目标列落定后的成败汇总（在 finalize 时同步触发一次）：
   * 至少一列 done → 'done'；全部 error/aborted → 'error'。供失焦通知等使用。
   * P2 起带上 `requestId`：对话页用它把「刚跑完的那一轮」映射到轮次摘要上，done 之后聚焦该轮摘要；
   * 聊天流没有 requestId 时为 null。
   */
  onStreamsSettled?: (convId: string, outcome: 'done' | 'error', requestId?: string | null) => void
  /**
   * P4 批次 0：引擎已收下一条运行中插队（`interject` 步事件带同一个 clientRef）。
   * 队列对账复用这一份事件订阅，不在宿主里另起一套事件解析。
   */
  onAgentInterject?: (clientRef: string, requestId: string) => void
  /**
   * P4 批次 0：Agent DONE 的附加事实（`usedTools` / `mcpHeldBack`）。
   * 零调用提示要按「本轮有没有用工具」决定亮灭；订阅仍复用这一份事件流，不另起监听。
   */
  onAgentDoneMeta?: (meta: {
    conversationId: string
    usedTools?: boolean
    mcpHeldBack?: number
    /** done 事件里的 assistant 消息 id（用于关联气泡显示路由提示） */
    finalMessageId?: string
    /** 路由来源元数据（模式 4 降级时 fromFallback = true） */
    routeMeta?: ChatRouteMeta
    /** 路线②阶段 4：本轮模板能力引用（仅套用轮次携带，供界面核验） */
    capabilityRefs?: RunbookRef[]
  }) => void
  /** 路线④阶段4：普通对话 DONE 的路由快照（界面按 reasonCode 上屏路由原因） */
  onChatDoneMeta?: (meta: {
    conversationId: string
    messageId: string
    routeMeta?: ChatRouteMeta
    fallback?: ChatDoneEvent['fallback']
  }) => void
  /** Agent 步骤 error 事件缺 error 文案时的兜底句（随界面语言） */
  unknownErrorText?: string
}

/** 单列落定状态（与 CompareColumn['status'] 对齐，含 abort 中断） */
export type SettledStatus = 'done' | 'error' | 'aborted'

/**
 * 汇总各列落定状态：至少一列 done 即整体成功；空数组或全非 done 为失败。
 * 纯函数，供单测。
 */
export function settledOutcome(statuses: readonly SettledStatus[]): 'done' | 'error' {
  return statuses.some((s) => s === 'done') ? 'done' : 'error'
}

export interface UseStreamSessionApi {
  /** 流式中的虚拟列（非 null 表示正在流式） */
  liveColumns: CompareColumn[] | null
  /** Agent 模式下正在跑的事件流（按 requestId 归属；非 null 表示这一轮来自 Agent） */
  agentStream: { convId: string; requestId: string; messages: AgentMessage[] } | null
  /** Agent 模式是否在跑（会话切换后仍为 true，用于全局忙碌态 / 模块级 busy 上报） */
  agentRunning: boolean
  /** P2：运行中实时步骤条（与 Agent 调试台同一份 `reduceLiveSteps` 归约结果）；非运行态为空数组 */
  liveSteps: LiveStep[]
  /** 分支聚焦信号：regenerate/resend 后把对应轮次切到新分支 */
  focusBranch: FocusBranch | null
  /** 方案 C 2026-12-12：按 convId 查是否流式中；null 视为没在跑 */
  isStreaming: (convId: string | null) => boolean
  /** 当前会话正在流式的 requestId；null 或没在跑都返回 null */
  getRequestId: (convId: string | null) => string | null
  /** 发起流式：初始化 ref + liveColumns，返回 requestId；**同 convId** 忙时返回 null（跨会话放行） */
  beginStream: (convId: string, targets: ChatTarget[]) => string | null
  /** 发起 Agent 模式事件流：不建虚拟列，改由 agentStream 收 step/chunk；**同 convId** 忙时返回 null */
  beginAgentStream: (convId: string) => string | null
  /** 流式 IPC reject 兜底：清 ref + 清 liveColumns/agentStream + 按需 loadMessages */
  failStream: (requestId: string, convId: string) => void
  /** 发分支聚焦信号（nonce 自增，ChatView effect 据此回填新分支） */
  focusNewBranch: (turnKey: string, batchId: string) => void
  /** 中止当前会话的流式；null 视为没东西可停 */
  abort: (convId: string | null) => void
  /** §266：停止指令没送到主进程时的原因（界面挂一句；流式落定或新一轮开始即收回） */
  stopUnread: { error?: string } | null
  /** 当前所有正在流式的 convId 集合（ChatModule 用它判 Composer disabled 的当前会话维度） */
  getActiveConvs: () => Set<string>
}

export function useStreamSession(opts: UseStreamSessionOptions): UseStreamSessionApi {
  const [liveColumns, setLiveColumns] = useState<CompareColumn[] | null>(null)
  const [agentStream, setAgentStream] = useState<{
    convId: string
    requestId: string
    messages: AgentMessage[]
  } | null>(null)
  const [agentRunning, setAgentRunning] = useState(false)
  /** P2：实时步骤条数据；订阅 step 事件、用 `reduceLiveSteps` 归约 */
  const [liveSteps, setLiveSteps] = useState<LiveStep[]>([])
  const [focusBranch, setFocusBranch] = useState<FocusBranch | null>(null)
  /** §266 第六面：按「停止」那一发的结果过去只交给 `.catch(reportIpcError(...))`——
   *  而 abort 走 safeHandle，失败是**已 resolve 的 `{ok:false}`**，那条 catch 不会经过 ⇒ 屏上零字，流却还在跑。 */
  const [stopUnread, setStopUnread] = useState<{ error?: string } | null>(null)

  /**
   * 会话级流式锁与元数据（方案 C 2026-12-12）。
   * 原单个 requestIdRef 让跨会话互相拦截——A 流式中切到 B 的 Composer 被 disabled、beginStream 直接 return null。
   * 现在改成 convId 作为 key 的 Map：
   *   - 同一 convId 的串行语义保留（chat-service 后端也是按 convId 串行锁的）
   *   - 不同 convId 互不干扰（云服务跨会话并行对话正式放行）
   * UI state（liveColumns/agentStream/agentRunning/liveSteps）**仍保留单个 useState**，
   * 由宿主 ChatModule 用 `getCurrentConvId()` 过滤——改动集中在锁层，方案 A 的 UI 状态 Map 化留待将来。
   */
  const activeStreamsRef = useRef<Map<string, string>>(new Map()) // convId → requestId
  const finalizedRef = useRef<Map<string, boolean>>(new Map()) // convId → 是否已 finalize
  const totalColumnsRef = useRef<Map<string, number>>(new Map()) // convId → 目标列数
  const settledCountRef = useRef<Map<string, number>>(new Map()) // convId → 已落定列数
  const focusNonceRef = useRef(0)
  // 各列落定状态（finalize 时汇总成败供 onStreamsSettled）
  const resultsRef = useRef<Map<string, SettledStatus[]>>(new Map()) // convId → 列状态数组
  // finalize 延迟清状态的 timer：**跨会话共用**——新 begin 时取消上一轮 timer 合理，UI 已切到新会话
  const finalizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const agentFinalizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // ---- PERF-02：流式 chunk rAF 合批 ----
  // chunk 每 token 一次 setLiveColumns/setAgentStream 会触发 React 全树提交（→ react-markdown
  // 全量重解析 + 高亮），现在 delta 先进 ref 缓冲，requestAnimationFrame 每帧 flush 一次。
  // 范式与 TranslateModule.tsx 的 onTranslateChunk 相同；两条流各一套（聊天按列、agent 按到达顺序）。
  // 聊天列缓冲：targetIndex → 该列未落屏的 delta 串
  const chatChunkBufRef = useRef<Map<number, string>>(new Map())
  const chatRafRef = useRef<number | null>(null)
  // agent 缓冲：按到达顺序保留原始 chunk（reducer 要逐条归并正文/reasoning），
  // rid 用于 flush 时过滤跨请求残余
  const agentChunkBufRef = useRef<Array<{ rid: string; ev: AgentChunkEvent }>>([])
  const agentRafRef = useRef<number | null>(null)

  /** 丢弃未 flush 的 chunk 缓冲并取消排程的帧：新一轮 begin / fail 时调用，防跨请求串字 */
  const resetChunkBufs = useCallback(() => {
    if (chatRafRef.current !== null) {
      cancelAnimationFrame(chatRafRef.current)
      chatRafRef.current = null
    }
    chatChunkBufRef.current = new Map()
    if (agentRafRef.current !== null) {
      cancelAnimationFrame(agentRafRef.current)
      agentRafRef.current = null
    }
    agentChunkBufRef.current = []
  }, [])

  // opts 存 ref，避免事件订阅 effect 因回调重建而反复重订阅（流式期间重订阅可能丢 chunk）
  const optsRef = useRef(opts)
  optsRef.current = opts

  // 订阅流式事件；订阅一次即可，回调内通过 optsRef 读最新的 loadMessages 等
  useEffect(() => {
    /** 辅助：requestId → convId。Map 里 value 是 requestId，key 是 convId，要反查 */
    const convOfRid = (rid: string): string | null => {
      for (const [convId, activeRid] of activeStreamsRef.current.entries()) {
        if (activeRid === rid) return convId
      }
      return null
    }
    // 聊天列 flush：把各列缓冲的 delta 一次性追加进 liveColumns（同帧多列一次提交）
    const flushChatChunks = () => {
      if (chatRafRef.current !== null) {
        cancelAnimationFrame(chatRafRef.current)
        chatRafRef.current = null
      }
      const buf = chatChunkBufRef.current
      if (buf.size === 0) return
      chatChunkBufRef.current = new Map()
      setLiveColumns((prev) => {
        if (!prev) return prev
        let next = prev
        buf.forEach((delta, idx) => {
          next = next.map((c, i) => (i === idx ? { ...c, content: c.content + delta } : c))
        })
        return next
      })
    }
    // agent flush：缓冲期间已切新一轮的残余 chunk（rid 不匹配）直接丢弃，不串进新一轮的卡片
    const flushAgentChunks = () => {
      if (agentRafRef.current !== null) {
        cancelAnimationFrame(agentRafRef.current)
        agentRafRef.current = null
      }
      const buf = agentChunkBufRef.current
      if (buf.length === 0) return
      agentChunkBufRef.current = []
      setAgentStream((prev) => {
        if (!prev) return prev
        let messages = prev.messages
        let changed = false
        for (const { rid, ev } of buf) {
          if (rid !== prev.requestId) continue
          messages = messagesReducer(messages, {
            type: 'chunk',
            messageId: ev.messageId,
            delta: ev.delta,
            reasoning: ev.reasoning
          })
          changed = true
        }
        return changed ? { ...prev, messages } : prev
      })
    }

    const offChunk = window.pocketai.onChatChunk((e) => {
      const convId = convOfRid(e.requestId)
      if (!convId) return // 不属于任何正在流式的会话
      const buf = chatChunkBufRef.current
      buf.set(e.targetIndex, (buf.get(e.targetIndex) ?? '') + e.delta)
      if (chatRafRef.current === null) chatRafRef.current = requestAnimationFrame(flushChatChunks)
    })

    const markSettled = (requestId: string, index: number, patch: Partial<CompareColumn>) => {
      const convId = convOfRid(requestId)
      if (!convId) return
      // 归属校验：只认该会话当前在飞那一轮 requestId（防旧轮迟到事件串进新一轮）
      if (activeStreamsRef.current.get(convId) !== requestId) return
      const arr = resultsRef.current.get(convId) ?? []
      const settledStatus: SettledStatus | null =
        patch.status === 'done' || patch.status === 'error' || patch.status === 'aborted' ? patch.status : null
      // 同列只记一次落定：主进程异常路径可能重复发 done/error，重复计数会让 settled>=total 提前 finalize
      if (settledStatus && arr[index] !== undefined) return
      setLiveColumns((prev) =>
        prev ? prev.map((c, i) => (i === index ? { ...c, ...patch } : c)) : prev
      )
      if (settledStatus) {
        arr[index] = settledStatus
        resultsRef.current.set(convId, arr)
      }
      const settled = (settledCountRef.current.get(convId) ?? 0) + 1
      settledCountRef.current.set(convId, settled)
      const total = totalColumnsRef.current.get(convId) ?? 0
      const finalizeFlag = finalizedRef.current.get(convId)
      if (!finalizeFlag && settled >= total) {
        finalize(convId)
      }
    }

    const offDone = window.pocketai.onChatDone((e) => {
      const convId = convOfRid(e.requestId)
      if (!convId) return
      flushChatChunks()
      markSettled(e.requestId, e.targetIndex, { status: e.status === 'aborted' ? 'aborted' : 'done' })
      // 路线④阶段4：把本轮路由快照交给宿主，按 messageId 记下来供气泡上屏路由原因
      if (e.routeMeta || e.fallback) {
        optsRef.current.onChatDoneMeta?.({
          conversationId: convId,
          messageId: e.messageId,
          routeMeta: e.routeMeta,
          fallback: e.fallback
        })
      }
    })
    const offError = window.pocketai.onChatError((e) => {
      const convId = convOfRid(e.requestId)
      if (convId) {
        flushChatChunks()
        markSettled(e.requestId, e.targetIndex, { status: 'error', error: e.error })
      }
    })

    // ---- Agent 模式事件流：归属只看 requestId，每个会话独立 finalize ----
    const offAgentStep = window.pocketai.onAgentStep((e) => {
      const convId = convOfRid(e.requestId)
      if (!convId) return
      if (e.type === 'interject' && e.clientRef) {
        optsRef.current.onAgentInterject?.(e.clientRef, e.requestId)
      }
      if (e.type === 'user') return
      setLiveSteps((prev) => reduceLiveSteps(prev, e))
      setAgentStream((prev) => {
        if (!prev || prev.requestId !== e.requestId) return prev
        return {
          ...prev,
          messages: messagesReducer(prev.messages, {
            type: 'step',
            event: e,
            unknownErrorText: optsRef.current.unknownErrorText ?? ''
          })
        }
      })
    })
    const offAgentChunk = window.pocketai.onAgentChunk((e) => {
      const convId = convOfRid(e.requestId)
      if (!convId) return
      agentChunkBufRef.current.push({ rid: e.requestId, ev: e })
      if (agentRafRef.current === null) agentRafRef.current = requestAnimationFrame(flushAgentChunks)
    })
    function finalizeAgent(convId: string, outcome: 'done' | 'error') {
      const finalized = finalizedRef.current.get(convId)
      if (finalized) return
      finalizedRef.current.set(convId, true)
      setStopUnread(null)
      const settledRequestId = activeStreamsRef.current.get(convId)
      optsRef.current.onStreamsSettled?.(convId, outcome, settledRequestId)
      const requestId = settledRequestId
      activeStreamsRef.current.delete(convId)
      // 与聊天流一样延迟 200ms：先让最后一段 chunk 画完，再重读库里的持久化消息并撤掉实时卡，
      // 避免 done 时立刻清空出现空白闪断。done 事件本身不再追加任何卡片（去重在 reducer/持久化）。
      agentFinalizeTimerRef.current = setTimeout(() => {
        agentFinalizeTimerRef.current = null
        optsRef.current.reloadConversations()
        const clearLive = () => {
          setAgentStream((prev) => (prev && prev.requestId === requestId ? null : prev))
          // 归属校验：只有**没有任何会话**还在流式时才清 agentRunning/liveSteps。
          // 跨会话并行时 A 刚落定、B 还在跑，agentRunning 不能跟着 A 一起灭。
          if (activeStreamsRef.current.size === 0) {
            setAgentRunning(false)
            setLiveSteps([])
          }
        }
        if (convId && optsRef.current.getCurrentConvId() === convId) {
          Promise.resolve(optsRef.current.loadMessages(convId)).finally(clearLive)
        } else {
          clearLive()
        }
      }, 200)
    }
    const offAgentDone = window.pocketai.onAgentDone((e) => {
      const convId = convOfRid(e.requestId)
      if (!convId) return
      flushAgentChunks()
      optsRef.current.onAgentDoneMeta?.({
        conversationId: e.conversationId,
        usedTools: e.usedTools,
        mcpHeldBack: e.mcpHeldBack,
        finalMessageId: e.finalMessageId,
        routeMeta: e.routeMeta,
        capabilityRefs: e.capabilityRefs
      })
      finalizeAgent(e.conversationId, 'done')
    })
    const offAgentError = window.pocketai.onAgentError((e) => {
      const convId = convOfRid(e.requestId)
      if (!convId) return
      flushAgentChunks()
      setAgentStream((prev) => {
        if (!prev || prev.requestId !== e.requestId) return prev
        const lastAssistant = [...prev.messages].reverse().find((m) => m.role === 'assistant')
        const alreadyNoticed =
          !!lastAssistant &&
          (lastAssistant.isError || /^（(出错：|已中止)/.test(lastAssistant.text))
        if (alreadyNoticed) return prev
        return {
          ...prev,
          messages: [
            ...prev.messages,
            {
              id: `agent-error-${e.requestId}`,
              role: 'assistant',
              text: `⚠️ ${e.error}`,
              isError: true
            }
          ]
        }
      })
      finalizeAgent(e.conversationId, 'error')
    })

    // finalize 在流式结束后延迟 200ms 再清空/重载，避免立即重渲染打断最后一段输出。
    // timer 走 ref：effect cleanup 要清，下一轮 begin 也要清（否则旧 timer 抹掉新一轮的 liveColumns）。
    function finalize(convId: string) {
      if (finalizedRef.current.get(convId)) return
      finalizedRef.current.set(convId, true)
      setStopUnread(null)
      const results = resultsRef.current.get(convId) ?? []
      const settledRequestId = activeStreamsRef.current.get(convId)
      optsRef.current.onStreamsSettled?.(convId, settledOutcome(results), settledRequestId)
      activeStreamsRef.current.delete(convId)
      totalColumnsRef.current.delete(convId)
      settledCountRef.current.delete(convId)
      resultsRef.current.delete(convId)
      finalizeTimerRef.current = setTimeout(() => {
        finalizeTimerRef.current = null
        // 归属校验：只有**没有任何会话**还在流式时才清 liveColumns。
        // 跨会话并行时 A 刚落定、B 还在跑，A 别把 B 的 liveColumns 抹掉。
        if (activeStreamsRef.current.size === 0) setLiveColumns(null)
        optsRef.current.reloadConversations()
        if (optsRef.current.getCurrentConvId() === convId) optsRef.current.loadMessages(convId)
      }, 200)
    }

    return () => {
      offChunk()
      offDone()
      offError()
      offAgentStep()
      offAgentChunk()
      offAgentDone()
      offAgentError()
      resetChunkBufs()
      if (finalizeTimerRef.current) clearTimeout(finalizeTimerRef.current)
      if (agentFinalizeTimerRef.current) clearTimeout(agentFinalizeTimerRef.current)
    }
  }, [resetChunkBufs])

  const isStreaming = useCallback((convId: string | null) => !!convId && activeStreamsRef.current.has(convId), [])
  const getRequestId = useCallback((convId: string | null) => convId ? (activeStreamsRef.current.get(convId) ?? null) : null, [])

  const beginStream = useCallback((convId: string, targets: ChatTarget[]): string | null => {
    // 同会话正在流式中 → 拦（chat-service 后端也是按 convId 串行锁的）
    // 不同会话 → 放行（云服务跨会话并行对话正式放行，这是方案 C 的核心）
    if (activeStreamsRef.current.has(convId)) return null
    // 取消上一轮尚未触发的 finalize timer：否则它 200ms 后会清掉本轮刚建好的 liveColumns
    if (finalizeTimerRef.current) { clearTimeout(finalizeTimerRef.current); finalizeTimerRef.current = null }
    if (agentFinalizeTimerRef.current) { clearTimeout(agentFinalizeTimerRef.current); agentFinalizeTimerRef.current = null }
    // 丢弃上一轮残余的 chunk 缓冲：flush 若晚于新一轮 begin 会把旧文本串进新列（跨请求串字）
    resetChunkBufs()
    const requestId = crypto.randomUUID()
    activeStreamsRef.current.set(convId, requestId)
    setStopUnread(null)
    setAgentStream(null)
    setAgentRunning(false)
    finalizedRef.current.set(convId, false)
    totalColumnsRef.current.set(convId, targets.length)
    settledCountRef.current.set(convId, 0)
    resultsRef.current.set(convId, new Array(targets.length))
    setLiveColumns(
      targets.map((t) => ({
        providerId: t.providerId,
        model: t.model,
        content: '',
        status: 'streaming' as const
      }))
    )
    return requestId
  }, [resetChunkBufs])

  /** Agent 模式：同一 requestId 认领，不建虚拟列；步骤由 agent 事件流归并成 AgentMessage 卡片 */
  const beginAgentStream = useCallback((convId: string): string | null => {
    if (activeStreamsRef.current.has(convId)) return null
    if (finalizeTimerRef.current) { clearTimeout(finalizeTimerRef.current); finalizeTimerRef.current = null }
    if (agentFinalizeTimerRef.current) { clearTimeout(agentFinalizeTimerRef.current); agentFinalizeTimerRef.current = null }
    resetChunkBufs()
    const requestId = crypto.randomUUID()
    activeStreamsRef.current.set(convId, requestId)
    setStopUnread(null)
    finalizedRef.current.set(convId, false)
    totalColumnsRef.current.set(convId, 0)
    settledCountRef.current.set(convId, 0)
    resultsRef.current.set(convId, [])
    setLiveColumns(null)
    setAgentStream({ convId, requestId, messages: [] })
    setLiveSteps([])
    setAgentRunning(true)
    return requestId
  }, [resetChunkBufs])

  const failStream = useCallback((requestId: string, convId: string) => {
    // 归属校验：必须是这个 convId 的 requestId 才清
    if (activeStreamsRef.current.get(convId) !== requestId) return
    activeStreamsRef.current.delete(convId)
    finalizedRef.current.delete(convId)
    totalColumnsRef.current.delete(convId)
    settledCountRef.current.delete(convId)
    resultsRef.current.delete(convId)
    if (finalizeTimerRef.current) { clearTimeout(finalizeTimerRef.current); finalizeTimerRef.current = null }
    if (agentFinalizeTimerRef.current) { clearTimeout(agentFinalizeTimerRef.current); agentFinalizeTimerRef.current = null }
    resetChunkBufs()
    setLiveColumns(null)
    setAgentStream((prev) => (prev && prev.requestId === requestId ? null : prev))
    // 只有**没有任何会话**还在流式时才清 agentRunning/liveSteps
    if (activeStreamsRef.current.size === 0) {
      setAgentRunning(false)
      setLiveSteps([])
    }
    if (convId && optsRef.current.getCurrentConvId() === convId) optsRef.current.loadMessages(convId)
  }, [resetChunkBufs])

  const focusNewBranch = useCallback((turnKey: string, batchId: string) => {
    setFocusBranch({ turnKey, batchId, nonce: ++focusNonceRef.current })
  }, [])

  /**
   * §266 第六面：§224 那句注释早就写着「没停下来是要紧事（流还在跑、token 还在烧），得留痕」——
   * 但留痕只留进了 console：abort 走 safeHandle，失败是**已 resolve 的 `{ok:false}`**，那条 `.catch(reportIpcError)` 根本不经过。
   * 现在判它并说一句（不打断界面这条没动：流自己收尾，停止键也还在，再按一次就是重发）。
   */
  const abort = useCallback((convId: string | null) => {
    if (!convId) return
    const id = activeStreamsRef.current.get(convId)
    if (!id) return
    window.pocketai
      .abortChat(id)
      .then((r) => {
        if (hasIpcFailed(r)) {
          setStopUnread({ error: r.error })
          return
        }
        setStopUnread(null)
      })
      .catch((e: unknown) => {
        setStopUnread({ error: errText(e, '') })
        logIpcError('chat.abortChat', e)
      })
  }, [])

  return {
    liveColumns,
    agentStream,
    agentRunning,
    liveSteps,
    focusBranch,
    isStreaming,
    getRequestId,
    beginStream,
    beginAgentStream,
    failStream,
    focusNewBranch,
    abort,
    stopUnread,
    /** 当前所有正在流式的 convId 集合（ChatModule 用它判 Composer disabled 的当前会话维度） */
    getActiveConvs: () => new Set(activeStreamsRef.current.keys())
  }
}

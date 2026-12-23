// 聊天服务：一问多答多目标并发
// 同一段输入 → 共享一份上下文 → N 个模型各产生一条 assistant 消息 → 流式事件按 targetIndex 分发
// agentMode=true 时委托 AgentEngine 走 ReAct 循环
import { IPC } from '../../shared/types'
import type {
  SendMessagePayload,
  RegeneratePayload,
  ResendPayload,
  ChatTarget,
  ChatChunkEvent,
  ChatDoneEvent,
  ChatErrorEvent,
  MessageSource,
  MessageRetrieval,
  ChatAttachment,
  ContextSnapshot
} from '../../shared/types'
import { providerManager } from '../providers/manager'
import { acquireKeepAwake, releaseKeepAwake } from '../keep-awake'
import { conversationRepo } from '../db/repositories/conversation.repo'
import { runFirstMessageTitle } from '../conversation/title-gen'
import { messageRepo } from '../db/repositories/message.repo'
import { assistantRepo } from '../db/repositories/assistant.repo'
import { kbRepo } from '../db/repositories/kb.repo'
import { renderPrompt } from '../assistant/prompt-template'
import { buildMemoryContextWithDiagnostics } from '../assistant/memory'
import { buildSkillsContext } from '../assistant/skills'
import { configuredSkillRouting } from '../assistant/skill-routing-config'
import { ragService } from '../knowledge/rag'
import { chunksToSources } from '../../shared/kb-sources'
import { noteRetrievalDegradation } from '../knowledge/retrieval-degrade'
import { usageService } from '../usage/usage-service'
import { conversationRunRepo, judgeRunResume, type ConversationRunSnapshot } from '../db/repositories/conversation-run.repo'
import { runbookRepo } from '../db/repositories/runbook.repo'
import { buildCapabilityHint } from '../../shared/runbook'
import {
  checkRunToolScopeForResume,
  isPerRunToolGrantEnabled,
  parseRunToolScope,
  resolveRunToolScope,
  sameToolSet
} from '../agent/run-tool-scope'
import { resolveAgentToolPermissions, toolPermissionsSignature } from '../agent/tool-permissions'
import { withAgentIdentity } from '../agent/default-agent-prompt'
import { compareWorkspaceFingerprint } from '../agent/resume-workspace-fingerprint'
import { getWorkspaceDir } from '../tools/fs-tools'
import { getUsagePricing } from '../usage/pricing-config'
import { currencySymbolOf } from '../../shared/usage-pricing'
import { appConfigRepo } from '../db/repositories/app-config.repo'
import { decideRoute, readStrategyConfig, isLocalProvider, pickOfflineFallback, type OfflineFallback, type RouteDecision } from '../agent/model-router'
import { readRouteBudgetSnapshot } from '../usage/route-budget'
import { isNetworkUnreachableError } from '../../shared/net-unreachable'
import { buildPrivacyScanText } from '../../shared/privacy-signal'
import {
  calibrateTokens,
  estimateTokens,
  estimateRouteTokens,
  resolveKnowledgeContextMaxChars,
  resolveTextAttachmentMaxChars,
  type RouteTokenEstimateInput
} from '../agent/token-estimate'
import { getTokenCalibrationFactor, recordTokenCalibrationFromUsage } from '../agent/token-calibration'
import { estimateContextMessagesTokens } from '../agent/context-overflow'
import { getModelCapabilitiesSync } from '../agent/model-capability-cache'
import { errMsg, isAbortError } from '../error'
import { redactSecretsInText } from '../security/audit-redact'
import { createLogger } from '../logger'
import { recordChatStreamPerf, logPerfDebug } from '../steward/perf-probe'
import { checkAndBroadcastBudgetWarnings } from '../usage/budget-warn'
const logger = createLogger('chat-service')
import { withProviderLimit } from './concurrency'
import { agentEngine, planHistoryWindow, summarizeHistoryWithLLM, buildHistorySummary } from '../agent/engine'
import { applyConversationCompaction, readConversationCompaction } from '../agent/context-compaction'
import {
  buildContextSnapshot,
  estimateHistoryAttachmentTokens,
  withCacheObservation,
  type ContextSnapshotMeta
} from '../agent/context-snapshot'
import { buildDateTimeContext } from '../assistant/prompt-datetime'
import { resolveContextWindow } from '../agent/model-window-prefs'
import { providerEndpointLocal } from '../agent/delegation'
import { resolveAgentOutputTokens } from '../../shared/model-window'
import { thinkingParamFor } from '../agent/thinking-prefs'
import { markRunStarted, markRunFinished, markRunCheckpoint } from './runtime-registry'
import { injectAttachments, appendTextAttachments, buildImageParts, type ImageCapStats } from './context-attachments'
import type { AdapterChatMessage } from '../providers/types'
import type {
  ChatResumeBlockCode,
  ChatResumeCandidate,
  MessageRecord,
  ResumeChatPayload,
  RunToolScope
} from '../../shared/types'

type EmitFn = (channel: string, data: unknown) => void

/** 路由后的普通对话目标：附带路线④阶段3的「云端不可达 → 本地回落」候选（null=不适用） */
interface RoutedChatTarget {
  target: ChatTarget
  offlineFallback: OfflineFallback | null
  /** 路线④阶段4：路由决策快照（DONE 事件回传 routeMeta 上屏路由原因） */
  decision: RouteDecision
}

/** 续跑准入结果：none=没得续；blocked=有候选但被拦下（入口显示原因）；ready=可续 */
type ResumeEvaluation =
  | { kind: 'none' }
  | { kind: 'blocked'; candidate: ChatResumeCandidate }
  | {
      kind: 'ready'
      candidate: ChatResumeCandidate
      run: ConversationRunSnapshot
      anchor: MessageRecord
      /** 接续步号：已完成步数（= doneAssistants + settledToolSteps），引擎从它 + 1 起跑 */
      startStep: number
      /** P1-5：旧 run 的 per-run 工具范围；null ⇒ 旧口径（按当前助手签名比对） */
      toolScope: RunToolScope | null
    }

/** 续跑被拦下时的回码（渲染层按 code 查静态四语键；这里的文案只进日志/兜底） */
function resumeBlockedError(code: ChatResumeBlockCode): Error {
  switch (code) {
    case 'RESUME_ANCHOR_MISSING':
      return new Error('RESUME_ANCHOR_MISSING:原来的用户消息已不在，无法接着跑，请重新发送')
    case 'RESUME_ARTIFACTS_MISMATCH':
      return new Error('RESUME_ARTIFACTS_MISMATCH:中断点的记录对不上，无法接着跑，请重新发送')
    case 'RESUME_TOOLS_EXECUTED':
      return new Error('RESUME_TOOLS_EXECUTED:中断前已有工具执行过，为避免重复执行，请重新发送')
    case 'RESUME_WORKSPACE_CHANGED':
      return new Error('RESUME_WORKSPACE_CHANGED:工作目录已变更，为避免在错误的目录里续跑，请重新发送')
    case 'RESUME_WORKSPACE_FILES_CHANGED':
      return new Error('RESUME_WORKSPACE_FILES_CHANGED:工作目录里的文件已变更，请重新发送')
    case 'RESUME_WORKSPACE_FINGERPRINT_UNAVAILABLE':
      return new Error('RESUME_WORKSPACE_FINGERPRINT_UNAVAILABLE:无法确认工作目录内容未变更，请重新发送')
    case 'RESUME_TOOL_PERMISSIONS_CHANGED':
      return new Error('RESUME_TOOL_PERMISSIONS_CHANGED:工具授权已变更，请重新发送')
    case 'RESUME_TOOL_GRANT_CHANGED':
      return new Error('RESUME_TOOL_GRANT_CHANGED:这一轮的模板授权已被修改或模板已删除，请重新开始一轮')
    case 'RESUME_TOOL_PERMISSIONS_REVOKED':
      return new Error('RESUME_TOOL_PERMISSIONS_REVOKED:助手已收回这一轮用过的工具权限，请重新发送')
    case 'RESUME_TOOL_UNAVAILABLE':
      return new Error('RESUME_TOOL_UNAVAILABLE:这一轮用过的工具已不可用，请重新发送')
    case 'RESUME_TARGET_MISSING':
      return new Error('RESUME_TARGET_MISSING:会话的模型已不可用，请重新选择模型后发送')
  }
}

/**
 * 多目标落定 → 整轮运行记录状态。
 * 至少一列 done → done；全 rejection/error（没一个 done 也没一个 aborted）→ failed；
 * 有 aborted 且无 done → aborted（用户点了停止，不能记成成功、也不触发未读角标）。
 */
function settledRunStatus(
  results: PromiseSettledResult<'done' | 'error' | 'aborted'>[]
): 'done' | 'failed' | 'aborted' {
  const values = results.map((r) => (r.status === 'fulfilled' ? r.value : 'error'))
  if (values.includes('done')) return 'done'
  if (values.length > 0 && values.every((v) => v === 'aborted')) return 'aborted'
  return 'failed'
}

/**
 * setup 阶段兜底收尾：占位消息落库之后、进 runTarget 之前抛错时，
 * 占位还停在 streaming，不收尾会永远显示「生成中」。按 runTarget 同一口径落成 error/aborted。
 */
function finalizeOrphanPlaceholders(
  placeholders: MessageRecord[],
  aborted: boolean,
  reason: string
): void {
  for (const p of placeholders) {
    const cur = messageRepo.getById(p.id)
    if (!cur || cur.status !== 'streaming') continue
    messageRepo.updateContent(
      p.id,
      aborted ? '_(已停止)_' : `请求失败: ${redactSecretsInText(reason)}`,
      aborted ? 'aborted' : 'error'
    )
  }
}

/** 会话的 modelLabel 形如 `providerId:model`；解析不出来就不猜（续跑要求目标明确） */
function parseModelLabel(label: string | null): ChatTarget | null {
  if (!label) return null
  const idx = label.indexOf(':')
  if (idx <= 0 || idx === label.length - 1) return null
  return { providerId: label.slice(0, idx), model: label.slice(idx + 1) }
}

/**
 * 工作目录比对：只做"是不是同一个位置"的判断。
 * Windows/macOS 路径大小写与尾部分隔符不携带语义，比较前统一；不做 realpath（目录被换到别处也算变化）。
 */
function sameWorkspaceDir(a: string, b: string): boolean {
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/**
 * P1-3 续跑成功后的旧错误占位清理范围。
 * 只认「旧 run 时间窗内 + 挂在同一个锚点下 + 未收藏/未置顶的 error assistant」：
 * 其他锚点、用户留痕的消息、以及新 run 的错误都不动；失败续跑保留旧证据。
 */
export function pickStaleFailedAssistantIds(
  messages: MessageRecord[],
  run: ConversationRunSnapshot,
  anchorId: string
): string[] {
  const end = run.endedAt ?? Date.now()
  return messages
    .filter(
      (m) =>
        m.role === 'assistant' &&
        m.status === 'error' &&
        m.parentId === anchorId &&
        !m.starred &&
        !m.pinned &&
        m.createdAt >= run.startedAt &&
        m.createdAt <= end
    )
    .map((m) => m.id)
}

/** 按 batch 分组一轮回复：有 batchId 按 batchId 归组；旧数据（null）按“连续 5 秒内”归为同批 */
function groupRepliesByBatch(replies: MessageRecord[]): MessageRecord[][] {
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
 * 挑出每轮 user 消息对应的“激活分支”回复 ID 集合：
 * 从最新批次往前找第一条 done 回复（失败批次自动回退到上一个可用分支）。
 */
function pickActiveReplyIds(history: MessageRecord[]): Set<string> {
  const chosen = new Set<string>()
  let pending: MessageRecord[] = []
  const flush = (): void => {
    if (pending.length === 0) return
    const batches = groupRepliesByBatch(pending)
    for (let i = batches.length - 1; i >= 0; i--) {
      const batch = batches[i]
      if (!batch) continue
      const done = batch.find((r) => r.status === 'done')
      if (done) {
        chosen.add(done.id)
        break
      }
    }
    pending = []
  }
  for (const m of history) {
    if (m.role === 'user') flush()
    else if (m.role === 'assistant') pending.push(m)
  }
  flush()
  return chosen
}

/**
 * 组装上下文：历史中一轮 user 后可能有多条 assistant（分支/对照回复），
 * 只取该轮激活分支（最新批次）的第一条 done 回复进入上下文，保证角色交替合法。
 */
function buildContext(
  history: MessageRecord[],
  systemPrompt?: string,
  opts?: { textAttachmentMaxChars?: number; imageCapStats?: ImageCapStats }
): AdapterChatMessage[] {
  const out: AdapterChatMessage[] = []
  if (systemPrompt && systemPrompt.trim()) {
    out.push({ role: 'system', content: systemPrompt })
  }
  const activeReplyIds = pickActiveReplyIds(history)
  let awaitingAssistant = false
  for (const m of history) {
    if (m.status !== 'done') continue
    if (m.role === 'user') {
      // 如果用户消息带附件，还原为 multimodal content
      if (m.attachments && m.attachments.length > 0) {
        const textAttachments = m.attachments.filter(a => a.type === 'text')
        const imageAttachments = m.attachments.filter(a => a.type === 'image')
        // kb 类型附件不进上下文（kbId 已在发送时通过 kbRefs 参与检索）
        const text = appendTextAttachments(m.content, textAttachments, opts?.textAttachmentMaxChars)
        if (imageAttachments.length > 0) {
          out.push({ role: 'user', content: buildImageParts(text, imageAttachments, opts?.imageCapStats) })
        } else {
          out.push({ role: 'user', content: text })
        }
      } else {
        out.push({ role: 'user', content: m.content })
      }
      awaitingAssistant = true
    } else if (m.role === 'assistant' && awaitingAssistant) {
      if (!activeReplyIds.has(m.id)) continue // 非激活分支的回复不进上下文
      out.push({ role: 'assistant', content: m.content })
      awaitingAssistant = false
    }
    // 无前置 user 的 assistant 或多余的分支回复，均不进上下文
  }
  return out
}

/**
 * 只保留真正会进上下文的记录：done 的 user + 每轮激活分支的首条 done assistant。
 * 用于上下文预算估算与早期摘要，避免旧分支/失败占位被算进 token 或被摘要。
 */
function activeHistoryRecords(history: MessageRecord[]): MessageRecord[] {
  const activeReplyIds = pickActiveReplyIds(history)
  const out: MessageRecord[] = []
  for (const m of history) {
    if (m.status !== 'done') continue
    if (m.role === 'user') {
      out.push(m)
    } else if (m.role === 'assistant' && activeReplyIds.has(m.id)) {
      const last = out[out.length - 1]
      if (last && last.role === 'user') out.push(m)
    }
  }
  return out
}

/**
 * P0-1：多目标对话里知识注入按「目标里最小的可用窗口」分配预算，
 * 避免给 8k 本地模型也硬塞 6000 字资料；全部未声明窗口时返回 null（沿用旧默认 6000）。
 */
function minDeclaredTargetWindow(
  targets: Array<{ providerId: string; model: string }>
): { tokens: number; outputReserve: number } | null {
  let best: { tokens: number; outputReserve: number } | null = null
  for (const t of targets) {
    const local = providerEndpointLocal(t.providerId)
    const resolved = resolveContextWindow(t.providerId, t.model, !local)
    if (!resolved) continue
    const outputReserve = resolveAgentOutputTokens(t.model, resolved.tokens, !local)
    if (
      !best ||
      resolved.tokens - outputReserve < best.tokens - best.outputReserve
    ) {
      best = { tokens: resolved.tokens, outputReserve }
    }
  }
  return best
}

/**
 * 为单个目标组装上下文消息（路线③ 阶段3：普通对话的上下文预算管理）。
 * - 模型未声明上下文窗口：沿用旧口径，带全部激活历史；
 * - 声明了窗口（用户配置或内置云端窗口）：按 token 预算从最新一轮往回装，
 *   被切掉的早期对话压成摘要注入 system；窗口与摘要复用 Agent 侧同一套
 *   planHistoryWindow / summarizeHistoryWithLLM，不另立第二把尺子。
 */
async function buildTargetMessages(opts: {
  allHistory: MessageRecord[]
  renderedPrompt: string
  dynamicSystemPrompt?: string
  extraSystemPrompt: string | null
  attachments?: ChatAttachment[]
  /** 知识库注入正文（上下文快照按类别拆分用；不参与消息组装） */
  knowledgeContext?: string
  target: ChatTarget
  signal: AbortSignal
  conversationId: string
  requestId: string
}): Promise<{ messages: AdapterChatMessage[]; contextSnapshot: ContextSnapshot }> {
  const { allHistory, renderedPrompt, dynamicSystemPrompt, extraSystemPrompt, attachments, target, signal, conversationId, requestId } = opts
  // 手动压缩（P2）：被摘要覆盖的早期消息不再进上下文，摘要进下面的动态 system 块
  const compacted = applyConversationCompaction(
    allHistory,
    readConversationCompaction(conversationRepo.get(conversationId))
  )
  const effectiveHistory = activeHistoryRecords(compacted.messages)
  // 配置读取属于系统边界：读取失败按「未声明窗口」处理，退回旧口径带全量历史，不影响正常对话
  let endpointLocal = false
  let declaredWindow: number | null = null
  try {
    endpointLocal = providerEndpointLocal(target.providerId)
    const resolved = resolveContextWindow(target.providerId, target.model, !endpointLocal)
    declaredWindow = resolved?.tokens ?? null
    if (resolved?.source === 'conservative') {
      logger.info(
        `[chat] 模型 ${target.model} 未能识别真实上下文窗口，按保守默认 ${resolved.tokens} token 规划历史；可在「+ → 模型 → 窗口」手动设置`
      )
    }
  } catch (e) {
    logger.debug('[chat] 读取模型上下文窗口失败，按未声明处理:', e)
  }

  let messages: AdapterChatMessage[]
  let textAttachmentMaxChars: number | undefined
  let summaryPrefix = ''
  let windowSource: 'declared' | 'default' = 'default'
  let budgetTokens: number | null = null
  let windowDroppedMessages = 0
  const imageCapStats: ImageCapStats = { droppedImages: 0 }
  let attachmentRecords: Array<{ role?: string; attachments?: ChatAttachment[] }> = effectiveHistory
  if (declaredWindow) {
    const outputReserveTokens = resolveAgentOutputTokens(target.model, declaredWindow, !endpointLocal)
    textAttachmentMaxChars = resolveTextAttachmentMaxChars(declaredWindow, outputReserveTokens)
    const plan = planHistoryWindow({
      allHistory: effectiveHistory,
      systemPrompt:
        renderedPrompt +
        (dynamicSystemPrompt ? `\n${dynamicSystemPrompt}` : '') +
        (extraSystemPrompt ? `\n${extraSystemPrompt}` : ''),
      tools: [],
      declaredTokens: declaredWindow,
      outputReserveTokens,
      textAttachmentMaxChars,
      // P1-1：该目标模型按真实 usage 校准出的系数（无样本时为 undefined ⇒ 旧口径）
      calibrationFactor: getTokenCalibrationFactor(target.providerId, target.model)
    })
    windowSource = plan.source
    budgetTokens = plan.budgetTokens
    windowDroppedMessages = plan.early.length
    attachmentRecords = plan.windowed
    if (plan.noRoom) {
      logger.warn(
        `[chat] 声明窗口 ${declaredWindow} 装不下固定开销（固定 ${plan.fixedTokens} token），历史只带最近一轮（预算 ${plan.budgetTokens}）`
      )
    }
    if (plan.early.length > 0) {
      let summaryAdapter: ReturnType<typeof providerManager.getAdapter> | null = null
      try {
        summaryAdapter = providerManager.getAdapter(target.providerId)
      } catch (e) {
        logger.debug('[chat] 取摘要适配器失败，改用规则摘要:', e)
      }
      summaryPrefix = summaryAdapter
        ? await summarizeHistoryWithLLM(plan.early, summaryAdapter, target.model, signal, {
            conversationId,
            requestId,
            providerId: target.providerId
          })
        : buildHistorySummary(plan.early)
    }
    messages = buildContext(plan.windowed, renderedPrompt, {
      textAttachmentMaxChars,
      imageCapStats
    })
  } else {
    messages = buildContext(effectiveHistory, renderedPrompt, { imageCapStats })
  }

  // P0-3：稳定 system 留在首位，摘要/知识/技能/额外知识放到其后的独立 system 块，
  // 避免每轮变化的内容反复击穿 prompt cache 的稳定前缀。
  const dynamicParts = [
    compacted.summary ? `## 对话摘要（手动压缩）\n${compacted.summary}` : '',
    summaryPrefix ? `## 对话摘要（早期对话的精简记忆）\n${summaryPrefix}` : '',
    dynamicSystemPrompt ?? '',
    extraSystemPrompt ?? ''
  ].filter(Boolean)
  if (dynamicParts.length > 0) {
    const dynamicContent = dynamicParts.join('\n\n')
    const sysIdx = messages.findIndex((m) => m.role === 'system')
    if (sysIdx >= 0) messages.splice(sysIdx + 1, 0, { role: 'system', content: dynamicContent })
    else messages.unshift({ role: 'system', content: dynamicContent })
  }
  injectAttachments(messages, attachments, { textAttachmentMaxChars, imageCapStats })
  // 上下文管理 P2：记录本轮上下文构成与裁剪事实（缓存命中在拿到服务端 usage 后补）
  const knowledgeTokens = estimateTokens(opts.knowledgeContext ?? '')
  const summaryTokens =
    (compacted.summary ? estimateTokens(`## 对话摘要（手动压缩）\n${compacted.summary}`) : 0) +
    (summaryPrefix ? estimateTokens(`## 对话摘要（早期对话的精简记忆）\n${summaryPrefix}`) : 0)
  const contextMeta: ContextSnapshotMeta = {
    systemTokens: Math.max(
      0,
      estimateTokens(renderedPrompt) +
        estimateTokens(dynamicSystemPrompt ?? '') +
        estimateTokens(extraSystemPrompt ?? '') -
        knowledgeTokens
    ),
    toolsTokens: 0,
    summaryTokens,
    knowledgeTokens,
    attachmentTokens: estimateHistoryAttachmentTokens(attachmentRecords),
    windowSource,
    windowTokens: declaredWindow,
    budgetTokens,
    windowDroppedMessages,
    droppedImages: imageCapStats.droppedImages
  }
  return { messages, contextSnapshot: buildContextSnapshot(messages, contextMeta) }
}

class ChatService {
  private controllers = new Map<string, AbortController>()
  /**
   * setup 窗口（RAG 检索等 await 已完成、master controller 尚未登记）点停止时的挂起标记。
   * 与 AgentEngine 同名机制同构：abort 查不到 controller 时先记账，controller 一登记立即消费。
   * 旧写法里这段窗口的停止是 no-op——用户以为停了，整轮照跑并持续烧 token。
   */
  private pendingAborts = new Set<string>()
  /** 会话级互斥锁：同一 conversationId 的 send/regenerate/resend 串行执行，
   *  避免 Web 端与 IM 通道并发写入导致上下文重建错乱。 */
  private conversationLocks = new Map<string, Promise<unknown>>()

  abort(requestId: string): void {
    const controller = this.controllers.get(requestId)
    if (controller) controller.abort()
    else this.pendingAborts.add(requestId)
    // Agent 模式共用同一 requestId：只在引擎确实认识这轮时才转交。
    // 普通对话若无条件转交，会在 agent 的 pendingAborts 留一个永不回收的条目
    // （那套集合只在 Agent run 的 finally 清理），并使 hasActiveRun 长期为 true。
    if (agentEngine.isKnownRun(requestId)) agentEngine.abort(requestId)
  }

  /**
   * 会话级串行锁：前序任务失败不阻塞后续（catch 吞掉），
   * finally 中若无等待者则从 Map 清理，避免内存增长。
   */
  private withConversationLock<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.conversationLocks.get(conversationId) ?? Promise.resolve()
    let resolveNext!: () => void
    const next = new Promise<void>((r) => {
      resolveNext = r
    })
    this.conversationLocks.set(conversationId, next)
    return (async () => {
      try {
        // 串行锁链：上个任务的失败不阻断当前任务（每个任务自己有 try/catch），吞错即可
        await prev.catch(() => {})
        return await fn()
      } finally {
        resolveNext()
        if (this.conversationLocks.get(conversationId) === next) {
          this.conversationLocks.delete(conversationId)
        }
      }
    })()
  }

  async send(payload: SendMessagePayload, emit: EmitFn): Promise<void> {
    return this.withConversationLock(payload.conversationId, async () => {
    const { requestId, conversationId, content, targets, assistantId } = payload
    if (!targets || targets.length === 0) throw new Error('CHAT_NO_TARGET:未选择模型')

    // 路线④阶段2：预算闸门不再在这里一刀切：
    //  - Agent 模式交给引擎（先路由，预算压力可分流本地；目标仍是云端时由 checkHardBudget 收尾）；
    //  - 普通对话在路由之后按「最终目标是否全本地」决定拦不拦（见 routeChatTargetsDetailed 之后）。

    // P1-5：带 grant 的 Agent 轮次在**建 run 之前**先把渲染端的勾选复核一遍。
    // 越权/不可用直接抛出 `CODE:说明`（经 safeHandle 变成 {ok:false}）：
    // 不写用户消息、不建运行行——用户改完勾选再发，不是"跑起来才发现工具被拒"。
    if (payload.agentMode && payload.toolGrant && isPerRunToolGrantEnabled()) {
      const assistant = assistantId ? assistantRepo.get(assistantId) ?? null : null
      const base = resolveAgentToolPermissions(assistant?.toolPermissions, {
        hasAssistant: !!assistantId,
        isBuiltin: assistant?.isBuiltin ?? false
      })
      resolveRunToolScope(base, payload.toolGrant)

      // 路线②阶段 3：把模板的能力引用翻译成软提示（仅供参考，不授予权限）。
      // 读模板失败/无能力引用一律静默跳过：软提示不能阻断 run，也不改变 grant 口径。
      const template = runbookRepo.get(payload.toolGrant.runbookId)
      if (template) {
        const hint = buildCapabilityHint(template.refs)
        if (hint.text) payload.capabilityHint = hint.text
        // 阶段 4：refs 随 DONE 事件回传供界面核验；空清单不占带宽
        if (template.refs.length > 0) payload.capabilityRefs = template.refs
      }
    }

    // Agent 模式：委托给 AgentEngine 走 ReAct 循环
    if (payload.agentMode) {
      acquireKeepAwake() // 生成期间阻止系统睡眠（锁屏后台保活）
      try {
        await agentEngine.run(payload, emit)
      } finally {
        releaseKeepAwake()
      }
      return
    }

    // 解析有效 SystemPrompt：会话级覆盖 > 助手模板 > 空
    // 覆盖优先级：conversation.systemPromptOverride（用户显式设置）> assistant.systemPrompt
    const conv = conversationRepo.get(conversationId)
    // 会话已删/不存在时先挡住：直接落库会撞外键，抛出来的是一句 SQLite 原文
    if (!conv) throw new Error('CHAT_CONV_NOT_FOUND:会话不存在')
    const overridePrompt = conv?.systemPromptOverride?.trim() || null
    let effectivePrompt = overridePrompt ?? ''
    let assistantKbIds: string[] = []
    let assistantSkillIds: string[] = []
    if (assistantId) {
      const assistant = assistantRepo.get(assistantId)
      if (!effectivePrompt) {
        effectivePrompt = assistant?.systemPrompt ?? ''
      }
      assistantKbIds = assistant?.knowledgeBaseIds ?? []
      assistantSkillIds = assistant?.skillIds ?? []
    }

    // 平台身份统一：会话覆盖/助手模板决定具体角色，未声明平台身份时补统一兜底
    effectivePrompt = withAgentIdentity(effectivePrompt)

    // 合并 @ 引用的知识库（kbRefs）与助手默认关联知识库，去重
    const extraKbIds = payload.kbRefs ?? []
    const allKbIds = [...new Set([...assistantKbIds, ...extraKbIds])]

    // 检索触发条件：模板含 {{knowledge}}（助手默认行为）或用户显式 @ 引用了知识库
    const shouldRetrieve = effectivePrompt.includes('{{knowledge}}') || extraKbIds.length > 0
    let knowledgeContext = ''
    let sources: MessageSource[] = []
    // P0-2b：这轮到底有没有检索、命中几条、是否整次失败——如实记录，屏上不再靠 sources.length 猜
    let retrieval: MessageRetrieval = { searched: false, hits: 0 }
    let extraSystemPrompt: string | null = null
    if (shouldRetrieve && allKbIds.length > 0) {
      const tKb = performance.now()
      try {
        // P0-1：知识注入按目标模型里最小的可用窗口动态分配字符预算，小窗口不再硬塞 6000 字。
        // 配置读取失败按「未声明窗口」处理（沿用默认预算）——不能让它把整次检索拖进 catch 里吞掉。
        let knowledgeWindow: { tokens: number; outputReserve: number } | null = null
        try {
          knowledgeWindow = minDeclaredTargetWindow(targets)
        } catch (e) {
          logger.debug('[chat] 读取知识注入预算失败，按未声明窗口处理:', e)
        }
        const knowledgeMaxChars = resolveKnowledgeContextMaxChars(
          knowledgeWindow?.tokens ?? null,
          knowledgeWindow?.outputReserve ?? 0
        )
        const result = await ragService.retrieve(allKbIds, content, { source: 'chat' })
        // 路线③ 阶段3：按字符预算注入，超预算的靠后分块不注入，sources 只对实际注入的分块
        const budgeted = ragService.buildContextWithinBudget(result.chunks, knowledgeMaxChars)
        knowledgeContext = budgeted.text
        sources = chunksToSources(budgeted.chunks)
        retrieval = { searched: true, hits: result.chunks.length, kbCount: allKbIds.length }
        if (budgeted.truncated) {
          logger.debug(
            `[chat] 知识注入超动态预算（${knowledgeMaxChars} 字符）：命中 ${result.chunks.length} 条，实际注入 ${budgeted.chunks.length} 条`
          )
        }
        // 模板不含 {{knowledge}} 但用户显式 @ 引用了知识库 → 追加为独立 system 消息
        if (!effectivePrompt.includes('{{knowledge}}') && knowledgeContext) {
          extraSystemPrompt = `以下是与用户问题相关的知识库内容：\n\n${knowledgeContext}`
        }
      } catch (e) {
        retrieval = { searched: true, hits: 0, failed: true, kbCount: allKbIds.length }
        noteRetrievalDegradation(
          {
            stage: 'retrieve',
            reason: `对话侧知识库检索整次失败，本轮未注入任何资料：${errMsg(e, '未知错误')}`
          },
          performance.now() - tKb
        )
      }
    }

    const skillsContext = buildSkillsContext(assistantSkillIds, {
      taskDescription: content,
      routing: configuredSkillRouting(content)
    })
    const renderedPrompt = renderPrompt(effectivePrompt, {
      knowledge: '',
      skills: '',
      deferDateTime: true
    })
    const dynamicSystemParts: string[] = []
    // P0-3：日期时间从稳定 system 前缀移到动态块（每分钟变化会击穿缓存前缀）
    const dateTimeContext = buildDateTimeContext(effectivePrompt)
    if (dateTimeContext) dynamicSystemParts.push(dateTimeContext)
    if (knowledgeContext && effectivePrompt.includes('{{knowledge}}')) {
      dynamicSystemParts.push(knowledgeContext)
    }
    if (skillsContext.trim()) dynamicSystemParts.push(skillsContext)
    // 路线③增量：普通聊天也注入用户记忆，并把审计挂到消息 retrieval 上。
    // 记忆是增强项，数据库不可用时降级为空审计，不影响主对话链路。
    let memoryDiag: ReturnType<typeof buildMemoryContextWithDiagnostics> = {
      text: '',
      injectedIds: [],
      droppedIds: [],
      truncated: false,
      audit: { candidateCount: 0, injectedCount: 0, coverageAtK: 0, injectedIds: [], droppedIds: [], missingSources: [] }
    }
    try {
      memoryDiag = buildMemoryContextWithDiagnostics(content)
    } catch (err) {
      logger.warn(`[chat] 记忆上下文构建失败，本轮跳过记忆注入：${String(err)}`)
    }
    if (memoryDiag.text.trim()) dynamicSystemParts.push(memoryDiag.text)
    retrieval.memory = memoryDiag.audit
    const dynamicSystemPrompt = dynamicSystemParts.join('\n\n')

    // 普通对话同样受模型策略约束；硬失败必须在任何消息落库前抛出。
    // 放在 prompt 组装之后，估算才能带上系统提示词/知识库注入。
    const routed = this.routeChatTargetsDetailed(targets, content, !!payload.attachments?.length, {
      history: messageRepo.listByConversation(conversationId),
      attachments: payload.attachments,
      systemPrompt:
        renderedPrompt +
        (dynamicSystemPrompt ? `\n${dynamicSystemPrompt}` : '') +
        (extraSystemPrompt ? `\n${extraSystemPrompt}` : '')
    })
    const routedTargets = routed.map((r) => r.target)
    // 预算硬停：路由后仍落云端才拦（已分流到本地 Ollama 的轮次免费，不拦）
    this.assertBudget(routedTargets)

    // 主控制器：停止时中断全部目标
    const master = new AbortController()
    this.controllers.set(requestId, master)
    // setup 窗口（含 RAG 检索）里用户可能已经点过停止：登记即消费挂起标记，立即 abort，
    // 下面的目标循环按 signal.aborted 走既有中止收尾，不会白跑整轮。
    if (this.pendingAborts.delete(requestId)) master.abort()
    acquireKeepAwake() // 生成期间阻止系统睡眠（锁屏后台保活）

    let placeholders: MessageRecord[] = []
    try {
      // 1. 持久化用户消息
      const userMsg = messageRepo.insert({
        conversationId,
        role: 'user',
        content,
        status: 'done',
        attachments: payload.attachments,
        replyToId: payload.replyToId ?? null
      })

      // 2. 会话标题与模型标签
      // 首轮消息：先落截断标题，后台用模型生成短标题（开关可控、失败静默降级）
      // 标题模型必须跟路由后的实际目标：隐私分流/预算分流到本地的轮次，若仍拿用户手选的云端
      // 提供商去生成标题，首条敏感消息会被再次发给云端——「数据不出机」就漏在这里。
      runFirstMessageTitle({
        conversationId,
        userContent: content,
        providerId: routedTargets[0]!.providerId,
        model: routedTargets[0]!.model
      })
      conversationRepo.touch(conversationId, {
        // 和 Agent 一样：modelLabel 记路由后的实际模型，selectedModelLabel 保留用户手选值。
        modelLabel: routedTargets.map((t) => `${t.providerId}:${t.model}`).join(' | '),
        selectedModelLabel: targets.map((t) => `${t.providerId}:${t.model}`).join(' | ')
      })
      // B-2：非 Agent 的普通对话也要进运行态注册表（以前只有渲染端本地知道自己在跑）
      markRunStarted({ conversationId, requestId, mode: 'chat' })

      // 3.5 若 effectivePrompt 不含 {{knowledge}} 但有额外知识库内容，追加为独立 system 消息
      // 3.6 注入附件：图片→multimodal 格式，文本→追加到消息内容（kb 类型跳过）
      // 3.7 附件自动入库到所有关联知识库（文本直接入库，图片需 KB 配 OCR）
      if (payload.attachments && allKbIds.length > 0) {
        void import('../attachment/attachment-ingestion')
          .then(async (m) => {
            for (const kbId of allKbIds) {
              const kb = kbRepo.get(kbId)
              const ocrConfig = kb?.ocrProviderId && kb.ocrModel
                ? { providerId: kb.ocrProviderId, model: kb.ocrModel }
                : null
              await m.ingestAttachmentsToKb(kbId, userMsg.id, payload.attachments!, ocrConfig)
            }
          })
          .catch((e) => logger.warn(`附件入库失败: ${errMsg(e)}`))
      }
      placeholders = routedTargets.map((t) =>
        messageRepo.insert({
          conversationId,
          role: 'assistant',
          content: '',
          provider: t.providerId,
          model: t.model,
          status: 'streaming',
          parentId: userMsg.id,
          batchId: requestId
        })
      )

      // 3. 构建上下文（此刻历史含刚插入的用户消息，不含占位回复）
      // 路线③ 阶段3：按目标模型分别裁历史窗口（声明了窗口时早期对话进摘要）；额外知识 system 在最前、附件注入在最后
      const allHistory = messageRepo.listByConversation(conversationId)
      const builtPerTarget = await Promise.all(
        routedTargets.map((target) =>
          buildTargetMessages({
            allHistory,
            renderedPrompt,
            dynamicSystemPrompt,
            extraSystemPrompt,
            attachments: payload.attachments,
            knowledgeContext,
            target,
            signal: master.signal,
            conversationId,
            requestId
          })
        )
      )

      // 5. 并发执行（同 Provider 自动限流）
      // v66：普通对话没有多步，进模型调用前记一次检查点（停在"模型调用中"⇒ 无副作用）
      markRunCheckpoint(conversationId, requestId, { stage: 'model', stepsDone: 0, toolStepsDone: 0 })
      const results = await Promise.allSettled(
        routedTargets.map((target, index) =>
          this.runTarget({
            requestId,
            index,
            target,
            messages: builtPerTarget[index]!.messages,
            contextSnapshot: builtPerTarget[index]!.contextSnapshot,
            messageId: placeholders[index]!.id,
            signal: master.signal,
            emit,
            sources,
            retrieval,
            offlineFallback: routed[index]?.offlineFallback ?? null,
            routeDecision: routed[index]?.decision
          })
        )
      )

      // 按每列的真实落定状态结算：被用户停止的一轮记 aborted，不记成功、不触发未读角标
      markRunFinished(conversationId, requestId, settledRunStatus(results))
    } catch (e) {
      // setup 阶段（建完占位、还没进 runTarget）抛错时，占位仍停在 streaming：
      // 不收尾会永远显示「生成中」，这里按同一口径落成 error/aborted
      const aborted = master.signal.aborted || isAbortError(e)
      finalizeOrphanPlaceholders(placeholders, aborted, errMsg(e, 'UNKNOWN'))
      // 运行中途抛错（供应商适配器/持久化）：注册表留「失败」角标，错误照原样抛给 IPC 层
      markRunFinished(conversationId, requestId, aborted ? 'aborted' : 'failed', errMsg(e, 'UNKNOWN'))
      throw e
    } finally {
      this.controllers.delete(requestId)
      this.pendingAborts.delete(requestId)
      releaseKeepAwake()
    }
    })
  }

  /** 重新生成：保留旧回复作为分支，用相同上下文追加一个新批次回复 */
  async regenerate(payload: RegeneratePayload, emit: EmitFn): Promise<void> {
    return this.withConversationLock(payload.conversationId, async () => {
    const { requestId, conversationId, messageId, targets, assistantId } = payload
    if (!targets || targets.length === 0) throw new Error('CHAT_NO_TARGET:未选择模型')

    // 获取要重新生成的旧 assistant 消息（仅用于校验与取 parent）
    const oldMsg = messageRepo.getById(messageId)
    // 必须属于当前会话：否则占位会插进本会话，parentId 却指向别的会话的消息
    if (!oldMsg || oldMsg.role !== 'assistant' || oldMsg.conversationId !== conversationId) {
      throw new Error('CHAT_MSG_NOT_ASSISTANT:消息不存在或非助手消息')
    }

    const parentMsg = oldMsg.parentId ? messageRepo.getById(oldMsg.parentId) : null

    // 解析 SystemPrompt：会话级覆盖 > 助手模板 > 空
    const conv = conversationRepo.get(conversationId)
    if (!conv) throw new Error('CHAT_CONV_NOT_FOUND:会话不存在')
    const overridePrompt = conv?.systemPromptOverride?.trim() || null
    let effectivePrompt = overridePrompt ?? ''
    if (assistantId && !effectivePrompt) {
      const assistant = assistantRepo.get(assistantId)
      effectivePrompt = assistant?.systemPrompt ?? ''
    }
    const renderedPrompt = renderPrompt(effectivePrompt, { deferDateTime: true })
    const dateTimeContext = buildDateTimeContext(effectivePrompt)

    // 重新生成也要按当前策略路由：用户可能中途切到/切出本地模式
    const routed = this.routeChatTargetsDetailed(
      targets,
      parentMsg?.role === 'user' ? parentMsg.content : '',
      !!parentMsg?.attachments?.length,
      {
        history: messageRepo.listByConversation(conversationId),
        attachments: parentMsg?.attachments,
        systemPrompt: renderedPrompt
      }
    )
    const routedTargets = routed.map((r) => r.target)
    this.assertBudget(routedTargets)
    // 新回复落库后会话应回到列表顶部并记下本轮实际模型（与 send 同口径）
    conversationRepo.touch(conversationId, {
      modelLabel: routedTargets.map((t) => `${t.providerId}:${t.model}`).join(' | '),
      selectedModelLabel: targets.map((t) => `${t.providerId}:${t.model}`).join(' | ')
    })

    // 主控制器
    const master = new AbortController()
    this.controllers.set(requestId, master)
    // setup 窗口（含 RAG 检索）里用户可能已经点过停止：登记即消费挂起标记，立即 abort，
    // 下面的目标循环按 signal.aborted 走既有中止收尾，不会白跑整轮。
    if (this.pendingAborts.delete(requestId)) master.abort()
    acquireKeepAwake() // 生成期间阻止系统睡眠（锁屏后台保活）

    let placeholders: MessageRecord[] = []
    try {
      // 为每个目标创建占位 assistant 消息（新批次 = 新分支）
      placeholders = routedTargets.map((t) =>
        messageRepo.insert({
          conversationId,
          role: 'assistant',
          content: '',
          provider: t.providerId,
          model: t.model,
          status: 'streaming',
          parentId: oldMsg.parentId,
          batchId: requestId
        })
      )

      markRunStarted({ conversationId, requestId, mode: 'chat' })

      // 构建上下文（旧回复保留在历史中，buildContext 只取激活分支）
      // 路线③ 阶段3：按目标模型分别裁历史窗口（声明了窗口时早期对话进摘要）
      const allHistory = messageRepo.listByConversation(conversationId)
      const builtPerTarget = await Promise.all(
        routedTargets.map((target) =>
          buildTargetMessages({
            allHistory,
            renderedPrompt,
            dynamicSystemPrompt: dateTimeContext,
            extraSystemPrompt: null,
            target,
            signal: master.signal,
            conversationId,
            requestId
          })
        )
      )

      // 并发执行
      // v66：同上——发出模型调用前落检查点
      markRunCheckpoint(conversationId, requestId, { stage: 'model', stepsDone: 0, toolStepsDone: 0 })
      const results = await Promise.allSettled(
        routedTargets.map((target, index) =>
          this.runTarget({
            requestId,
            index,
            target,
            messages: builtPerTarget[index]!.messages,
            contextSnapshot: builtPerTarget[index]!.contextSnapshot,
            messageId: placeholders[index]!.id,
            signal: master.signal,
            emit,
            offlineFallback: routed[index]?.offlineFallback ?? null,
            routeDecision: routed[index]?.decision
          })
        )
      )

      markRunFinished(conversationId, requestId, settledRunStatus(results))
    } catch (e) {
      const aborted = master.signal.aborted || isAbortError(e)
      finalizeOrphanPlaceholders(placeholders, aborted, errMsg(e, 'UNKNOWN'))
      markRunFinished(conversationId, requestId, aborted ? 'aborted' : 'failed', errMsg(e, 'UNKNOWN'))
      throw e
    } finally {
      this.controllers.delete(requestId)
      this.pendingAborts.delete(requestId)
      releaseKeepAwake()
    }
    })
  }

  /** 改参重跑 / 编辑用户消息后重发：保留旧回复作为分支，追加一个新批次回复 */
  async resend(payload: ResendPayload, emit: EmitFn): Promise<void> {
    return this.withConversationLock(payload.conversationId, async () => {
    const { requestId, conversationId, messageId, content, targets, assistantId } = payload
    if (!targets || targets.length === 0) throw new Error('CHAT_NO_TARGET:未选择模型')

    const userMsg = messageRepo.getById(messageId)
    // 必须属于当前会话：否则会把别的会话的用户消息改掉、回复却挂到本会话
    if (!userMsg || userMsg.role !== 'user' || userMsg.conversationId !== conversationId) {
      throw new Error('CHAT_MSG_NOT_USER:消息不存在或非用户消息')
    }

    // 解析 SystemPrompt：会话级覆盖 > 助手模板 > 空
    const conv = conversationRepo.get(conversationId)
    if (!conv) throw new Error('CHAT_CONV_NOT_FOUND:会话不存在')
    const overridePrompt = conv?.systemPromptOverride?.trim() || null
    let effectivePrompt = overridePrompt ?? ''
    if (assistantId && !effectivePrompt) {
      const assistant = assistantRepo.get(assistantId)
      effectivePrompt = assistant?.systemPrompt ?? ''
    }
    const renderedPrompt = renderPrompt(effectivePrompt, { deferDateTime: true })
    const dateTimeContext = buildDateTimeContext(effectivePrompt)

    // 改参重跑按当前策略重新路由，不沿用旧助手消息里的 provider/model
    const routed = this.routeChatTargetsDetailed(
      targets,
      content ?? userMsg.content,
      !!userMsg.attachments?.length,
      {
        history: messageRepo.listByConversation(conversationId),
        attachments: userMsg.attachments,
        systemPrompt: renderedPrompt
      }
    )
    const routedTargets = routed.map((r) => r.target)
    this.assertBudget(routedTargets)

    // 内容更新挪到路由/预算闸之后：闸拦下时不能把用户消息先改了（旧回复还在，改了就回不去）
    if (content !== undefined && content !== userMsg.content) {
      messageRepo.updateUserContent(messageId, content)
    }
    // 新回复落库后会话应回到列表顶部并记下本轮实际模型（与 send 同口径）
    conversationRepo.touch(conversationId, {
      modelLabel: routedTargets.map((t) => `${t.providerId}:${t.model}`).join(' | '),
      selectedModelLabel: targets.map((t) => `${t.providerId}:${t.model}`).join(' | ')
    })

    const master = new AbortController()
    this.controllers.set(requestId, master)
    // setup 窗口（含 RAG 检索）里用户可能已经点过停止：登记即消费挂起标记，立即 abort，
    // 下面的目标循环按 signal.aborted 走既有中止收尾，不会白跑整轮。
    if (this.pendingAborts.delete(requestId)) master.abort()
    acquireKeepAwake() // 生成期间阻止系统睡眠（锁屏后台保活）

    let placeholders: MessageRecord[] = []
    try {
      // 为每个目标创建占位 assistant 消息（新批次 = 新分支）
      placeholders = routedTargets.map((t) =>
        messageRepo.insert({
          conversationId,
          role: 'assistant',
          content: '',
          provider: t.providerId,
          model: t.model,
          status: 'streaming',
          parentId: messageId,
          batchId: requestId
        })
      )

      markRunStarted({ conversationId, requestId, mode: 'chat' })

      // 构建上下文（旧回复保留为分支，buildContext 只取激活分支）
      // 路线③ 阶段3：按目标模型分别裁历史窗口（声明了窗口时早期对话进摘要）
      const allHistory = messageRepo.listByConversation(conversationId)
      const builtPerTarget = await Promise.all(
        routedTargets.map((target) =>
          buildTargetMessages({
            allHistory,
            renderedPrompt,
            dynamicSystemPrompt: dateTimeContext,
            extraSystemPrompt: null,
            target,
            signal: master.signal,
            conversationId,
            requestId
          })
        )
      )

      // v66：发出模型调用前落检查点
      markRunCheckpoint(conversationId, requestId, { stage: 'model', stepsDone: 0, toolStepsDone: 0 })
      const results = await Promise.allSettled(
        routedTargets.map((target, index) =>
          this.runTarget({
            requestId,
            index,
            target,
            messages: builtPerTarget[index]!.messages,
            contextSnapshot: builtPerTarget[index]!.contextSnapshot,
            messageId: placeholders[index]!.id,
            signal: master.signal,
            emit,
            offlineFallback: routed[index]?.offlineFallback ?? null,
            routeDecision: routed[index]?.decision
          })
        )
      )

      markRunFinished(conversationId, requestId, settledRunStatus(results))
    } catch (e) {
      const aborted = master.signal.aborted || isAbortError(e)
      finalizeOrphanPlaceholders(placeholders, aborted, errMsg(e, 'UNKNOWN'))
      markRunFinished(conversationId, requestId, aborted ? 'aborted' : 'failed', errMsg(e, 'UNKNOWN'))
      throw e
    } finally {
      this.controllers.delete(requestId)
      this.pendingAborts.delete(requestId)
      releaseKeepAwake()
    }
    })
  }

  /**
   * P1-3a：续跑候选（只读，打开会话时查）。
   * 只认「该会话最新一条 run 且是 interrupted + resume_state=resumable」：
   * 崩溃后用户已经发过新消息，就说明这一轮被放过了，不能拿更早的断点再续。
   * 这里不抛错：准入不过就返回 blocked（入口显示原因、按钮禁用），比悄悄不显示更诚实。
   */
  getResumeCandidate(conversationId: string): ChatResumeCandidate | null {
    const ev = this.evaluateResume(conversationId)
    return ev.kind === 'none' ? null : ev.candidate
  }

  /**
   * P1-3a / P1-3b / P1-3c：从检查点续跑。
   * 接管范围（判定见 judgeRunResume）：
   * - 中断后已完成若干工具步 —— 不重放，从下一个未完成步骤接上（P1-3b）；
   * - 失败停在下一次模型调用之前 —— 只重跑失败的那一步，不回退整条 run（P1-3c）。
   *
   * 三条硬约束：
   * 1. 用**新 requestId** 落新 run 行，旧行保持 interrupted/failed 作审计（不复用旧行，避免 INSERT OR REPLACE 覆盖断点）；
   * 2. 不插用户消息、不重跑规划、不重做附件入库（理由见引擎里 `resume` 分支的注释）；
   * 3. 准入在 markRunStarted 之前完成；任何一项对不上就抛可读回码，不做"尽力而为"的续跑。
   */
  async resume(payload: ResumeChatPayload, emit: EmitFn): Promise<void> {
    return this.withConversationLock(payload.conversationId, async () => {
      const { requestId, conversationId, resumeFromRequestId } = payload
      const ev = this.evaluateResume(conversationId)
      if (ev.kind === 'none') throw new Error('RESUME_NOT_FOUND:这次中断已不可续跑，请重新发送')
      if (ev.candidate.requestId !== resumeFromRequestId) {
        throw new Error('RESUME_STALE:这次中断已有新的运行，请重新开始')
      }
      if (ev.kind === 'blocked') throw resumeBlockedError(ev.candidate.code ?? 'RESUME_ARTIFACTS_MISMATCH')

      const conv = conversationRepo.get(conversationId)
      const target = parseModelLabel(conv?.modelLabel ?? null)
      if (!conv || !target) throw resumeBlockedError('RESUME_TARGET_MISSING')
      // 预算闸与正常发送同一道：触顶就照旧抛 BUDGET_EXCEEDED（渲染端已有四语文案）；
      // 目标是本地 Ollama 的续跑不拦（路线④阶段2：本地不计费）
      this.assertBudget([target])

      // 先圈定旧失败的 error 占位；只有这次续跑真成功才删，失败就保留证据。
      const staleErrorIds =
        ev.candidate.kind === 'failed'
          ? pickStaleFailedAssistantIds(
              messageRepo.listByConversation(conversationId),
              ev.run,
              ev.anchor.id
            )
          : []

      acquireKeepAwake()
      try {
        await agentEngine.run(
          {
            requestId,
            conversationId,
            assistantId: conv.assistantId,
            content: ev.anchor.content ?? '',
            targets: [target],
            agentMode: true,
            attachments: ev.anchor.attachments
          },
          emit,
          {
            resume: {
              userMessage: ev.anchor,
              // 用准入算出的完成步数，不直接信 steps_done：停在工具步且已全部落库时两者差 1
              startStep: ev.startStep,
              // 旧值原样继承：这一列是审计口径（进过几次工具步），续跑不能把它清零
              startToolStepsDone: ev.run.toolStepsDone ?? 0,
              workspaceDir: ev.run.workspaceDir,
              toolPermissionsSig: ev.run.toolPermissionsSig,
              // P1-5：有 scope 就让引擎用旧范围；null 时引擎按当前助手基线（v73 口径）
              toolScope: ev.toolScope
            }
          }
        )
        if (staleErrorIds.length > 0 && conversationRunRepo.getByRequest(requestId)?.status === 'done') {
          try {
            messageRepo.deleteBatch(staleErrorIds)
          } catch (e) {
            logger.warn('续跑成功后清理旧错误占位失败:', errMsg(e))
          }
        }
      } finally {
        releaseKeepAwake()
      }
    })
  }

  /**
   * 续跑准入（只读）：候选 → 逐项核对。
   * 顺序有讲究：先看"是不是这一轮"，再看"断点记录对不对"，最后才看"环境有没有变"——
   * 这样用户看到的第一个原因总是最接近根因的那个。
   *
   * 判定本身只认产物事实（见 judgeRunResume）：assistant 是否 done、每个 tool_call 是否有 done 应答。
   * 工具步已完成的中断（P1-3b）与停在模型步的失败（P1-3c）都走同一条准入，差别只在候选的 `kind`。
   */
  private evaluateResume(conversationId: string): ResumeEvaluation {
    const run = conversationRunRepo.getLatest(conversationId)
    if (!run || run.mode !== 'agent') return { kind: 'none' }
    const failed = run.status === 'failed'
    if (run.status !== 'interrupted' && !failed) return { kind: 'none' }
    // 中断：启动对账已经用同一判据写下 resume_state（侧栏也读它，两处必须同一个答案）
    if (!failed && run.resumeState !== 'resumable') return { kind: 'none' }
    // 失败：只有"停在模型步"这一档可按步重试，其余情况连入口都不给（判定再复核一次）
    if (failed && (run.stage ?? null) !== 'model') return { kind: 'none' }

    const kind: ChatResumeCandidate['kind'] = failed ? 'failed' : 'interrupted'
    const stepsDone = run.stepsDone ?? 0
    const blocked = (code: ChatResumeBlockCode): ResumeEvaluation => ({
      kind: 'blocked',
      candidate: {
        requestId: run.requestId,
        conversationId,
        nextStep: stepsDone + 1,
        userMessageId: run.anchorUserMessageId ?? '',
        kind,
        state: 'blocked',
        code
      }
    })

    const anchorId = run.anchorUserMessageId
    if (!anchorId) return blocked('RESUME_ANCHOR_MISSING')
    const anchor = messageRepo.getById(anchorId)
    if (!anchor || anchor.role !== 'user' || anchor.status !== 'done') return blocked('RESUME_ANCHOR_MISSING')

    const facts = conversationRunRepo.scanAnchorSteps(anchorId)
    const verdict = judgeRunResume({
      mode: run.mode,
      stage: run.stage,
      stepsDone: run.stepsDone,
      toolStepsDone: run.toolStepsDone,
      anchorUserMessageId: anchorId,
      status: failed ? 'failed' : 'interrupted',
      doneAssistantCount: facts.doneAssistants,
      toolMessageCount: facts.toolMessages,
      settledToolSteps: facts.settledToolSteps,
      danglingToolCalls: facts.danglingToolCalls
    })
    if (verdict !== 'resumable') {
      // 失败的 run 判定不通过时不给入口：能走到这里说明脚下事实没走完，重试只会重复执行
      if (failed) return { kind: 'none' }
      const code: ChatResumeBlockCode =
        facts.danglingToolCalls > 0 || (facts.toolMessages > 0 && facts.settledToolSteps === 0)
          ? 'RESUME_TOOLS_EXECUTED'
          : 'RESUME_ARTIFACTS_MISMATCH'
      return blocked(code)
    }
    // 完成步数按产物算：停在工具步且该步已全部落库时，它比 steps_done 多 1
    const startStep = facts.doneAssistants + facts.settledToolSteps

    // 起点快照只在"还没走到第一个检查点"时为空（那种情况下这一步之前什么都没执行，无需比对）
    if (run.workspaceDir && !sameWorkspaceDir(run.workspaceDir, getWorkspaceDir())) {
      return blocked('RESUME_WORKSPACE_CHANGED')
    }
    // v81：路径相同还不够——文件内容变了就不能盲续（只有新 run 带指纹，老 run 继续走 v73 口径）
    if (run.workspaceFingerprintJson != null) {
      const fingerprintVerdict = compareWorkspaceFingerprint(run.workspaceFingerprintJson, getWorkspaceDir())
      if (fingerprintVerdict === 'unavailable') return blocked('RESUME_WORKSPACE_FINGERPRINT_UNAVAILABLE')
      if (fingerprintVerdict === 'changed') return blocked('RESUME_WORKSPACE_FILES_CHANGED')
    }
    const conv = conversationRepo.get(conversationId)
    if (!conv) return blocked('RESUME_TARGET_MISSING')
    const assistant = conv.assistantId ? assistantRepo.get(conv.assistantId) : null
    const permissions = resolveAgentToolPermissions(assistant?.toolPermissions, {
      hasAssistant: !!conv.assistantId,
      isBuiltin: assistant?.isBuiltin ?? false
    })
    /**
     * P1-5：续跑按 run 起点的 scope 复核，而不是只比"当前助手算出来的签名"。
     * 三种拦截要能分开：
     * · 模板勾选变了/模板被删 → GRANT_CHANGED（要求重开一轮）；
     * · 助手收回了 run 已确认的权限 → PERMISSIONS_REVOKED；
     * · 工具已不在注册表（被删/MCP 未启动）→ TOOL_UNAVAILABLE。
     * scope 为空＝v75 之前的旧 run：保持原口径，只比签名，历史不被误判。
     * 非空但解析失败（坏数据）→ fail-closed 按 GRANT_CHANGED 处理，绝不退回旧口径放宽。
     */
    const storedScope = run.toolScopeJson ? parseRunToolScope(run.toolScopeJson) : null
    if (run.toolScopeJson && !storedScope) return blocked('RESUME_TOOL_GRANT_CHANGED')
    if (storedScope) {
      const scopeBlock = checkRunToolScopeForResume(storedScope, permissions)
      if (scopeBlock) return blocked(scopeBlock)
      if (storedScope.mode === 'runbook' && storedScope.runbookId) {
        const template = runbookRepo.get(storedScope.runbookId)
        // 模板被删＝"勾选已变更"（已定口径 3）：不拿它当"无变化"放行
        if (!template || !sameToolSet(template.toolPermissions, storedScope.toolIds)) {
          return blocked('RESUME_TOOL_GRANT_CHANGED')
        }
      }
      if (run.toolPermissionsSig && run.toolPermissionsSig !== toolPermissionsSignature(storedScope.toolIds)) {
        return blocked('RESUME_TOOL_PERMISSIONS_CHANGED')
      }
    } else if (run.toolPermissionsSig && run.toolPermissionsSig !== toolPermissionsSignature(permissions)) {
      return blocked('RESUME_TOOL_PERMISSIONS_CHANGED')
    }
    if (!parseModelLabel(conv.modelLabel)) return blocked('RESUME_TARGET_MISSING')

    return {
      kind: 'ready',
      candidate: {
        requestId: run.requestId,
        conversationId,
        nextStep: startStep + 1,
        userMessageId: anchorId,
        kind,
        state: 'ready'
      },
      run,
      anchor,
      startStep,
      toolScope: storedScope
    }
  }

  /**
   * 普通对话也按 Plus 菜单的模型策略路由；localOnly 硬失败时绝不落消息、绝不发云端。
   * 与 Agent 引擎同一 decideRoute，避免两条线路对同一策略有不同解释。
   */
  private routeChatTargetsDetailed(
    targets: ChatTarget[],
    userInput: string,
    hasAttachments: boolean,
    estimateInput: Omit<RouteTokenEstimateInput, 'userInput'> = {},
  ): RoutedChatTarget[] {
    const strategy = readStrategyConfig()
    // 路线④阶段4补充：离线回落开关（缺省开；配置读取异常按开处理，保持既有兜底）
    let offlineFallbackEnabled = true
    try {
      offlineFallbackEnabled = appConfigRepo.isRouteOfflineFallbackEnabled()
    } catch {
      offlineFallbackEnabled = true
    }
    // 路线④深化：隐私敏感内容自动分流本地开关（缺省关；配置读取异常按关处理，不改变既有行为）
    let privacyLocalEnabled = false
    try {
      privacyLocalEnabled = appConfigRepo.isRoutePrivacyLocalEnabled()
    } catch {
      privacyLocalEnabled = false
    }
    // P1-1：先算未校准的原始估算，再按每个目标模型自己的校准系数换算（多目标各自分词器不同）
    const baseEstTokens = estimateRouteTokens({ userInput, ...estimateInput })
    // 路线④深化：隐私扫描把文本型附件正文一并纳入（图片 base64/知识库引用不扫）
    const privacyScanText = buildPrivacyScanText(userInput, estimateInput.attachments)
    const hasImageAttachments = !!estimateInput.attachments?.some((a) => a.type === 'image')
    const pricing = getUsagePricing()
    const budget = readRouteBudgetSnapshot()
    return targets.map((target) => {
      const estTokens = calibrateTokens(
        baseEstTokens,
        getTokenCalibrationFactor(target.providerId, target.model)
      )
      const ctx = {
        userInput,
        hasAttachments,
        hasImageAttachments,
        agentMode: false,
        estTokens,
        capabilitiesFor: getModelCapabilitiesSync,
        pricing,
        budget,
        privacyLocalEnabled,
        privacyScanText
      }
      const decision = decideRoute(target, strategy, ctx)
      if (decision.hardFail) {
        throw new Error('LOCAL_MODEL_UNAVAILABLE:本地模型模式要求内容不出本机，但当前场景无法使用本地模型')
      }
      if (decision.budgetDiverted) {
        logger.warn(`[route] 预算压力分流本地：${decision.reason}`)
      }
      if (decision.reasonCode === 'privacy_sensitive_to_local') {
        logger.info(`[route] 隐私敏感内容分流本地：${decision.reason}`)
      }
      // 路线④阶段3：只有「云端优先（cloudPrimary）且本轮落在云端」的普通对话，
      // 才预先备好明确网络不可达时的本地回落候选（本地须过硬禁区与上下文门禁）。
      // cloudOnly/localOnly/localPrimary 以及已分流到本地的轮次一律不回落（null）。
      let offlineFallback: OfflineFallback | null = null
      if (offlineFallbackEnabled && decision.strategy === 'cloudPrimary' && !isLocalProvider(decision.target.providerId)) {
        offlineFallback = pickOfflineFallback(ctx)
      }
      return { target: decision.target, offlineFallback, decision }
    })
  }

  /**
   * 预算硬阻断断言：开启后达到日/月上限即抛错（BUDGET_EXCEEDED:scope:limit:currency:msg）。
   * 回码里带上**这次估算所用的币种**：渲染端换文案时符号跟着它，不再写死 ¥
   * （用户可以把币种改成 USD，金额口径与展示符号必须同源）。
   * 未开启或未超限则无操作。
   */
  private assertBudget(targets: ChatTarget[] = []): void {
    // 路线④阶段2：路由后全部目标是本地 Ollama（含预算压力分流到本地）→ 不产生云端花费，不拦
    if (targets.length > 0 && targets.every((t) => isLocalProvider(t.providerId))) return
    if (!appConfigRepo.isUsageBudgetHardBlockEnabled()) return
    const pricing = getUsagePricing()
    const exceeded = usageService.checkBudgetExceeded(pricing.prices)
    if (!exceeded) return
    const scopeLabel = exceeded.scope === 'daily' ? '今日' : '本月'
    const symbol = currencySymbolOf(pricing.currency)
    throw new Error(
      `BUDGET_EXCEEDED:${exceeded.scope}:${exceeded.limit}:${pricing.currency}:已达到${scopeLabel}预算上限 ${symbol}${exceeded.limit}`
    )
  }

  private async runTarget(args: {
    requestId: string
    index: number
    target: ChatTarget
    messages: AdapterChatMessage[]
    messageId: string
    signal: AbortSignal
    emit: EmitFn
    sources?: MessageSource[]
    retrieval?: MessageRetrieval
    /** 上下文管理 P2：本轮上下文快照（拿到 usage 后补缓存观测再落库） */
    contextSnapshot?: ContextSnapshot
    /** 路线④阶段3：cloudPrimary 普通对话的本地回落候选（null=本轮不允许回落） */
    offlineFallback?: OfflineFallback | null
    /** 路线④阶段4：本轮路由决策快照（回传 DONE routeMeta 上屏路由原因） */
    routeDecision?: RouteDecision
  }): Promise<'done' | 'error' | 'aborted'> {
    const { requestId, index, target, messages, messageId, signal, emit, sources, retrieval, contextSnapshot, offlineFallback, routeDecision } = args

    let accumulated = ''

    // TTFT/整轮耗时实测（Iter-74）：t0 含 withProviderLimit 排队 = 用户真实体感等待
    const streamStart = performance.now()
    let ttftMs: number | undefined
    const markTtft = (): void => {
      if (ttftMs === undefined) ttftMs = performance.now() - streamStart
    }

    const sendChunk = (delta: string): void => {
      markTtft()
      accumulated += delta
      const e: ChatChunkEvent = { requestId, targetIndex: index, messageId, delta }
      emit(IPC.CHAT_CHUNK_EVENT, e)
    }

    try {
      const attempt = (t: ChatTarget) =>
        withProviderLimit(t.providerId, () => {
          const adapter = providerManager.getAdapter(t.providerId)
          return adapter.streamChat(
            messages,
            {
              model: t.model,
              signal,
              // 模型级「关闭思考」对普通对话同样生效：Qwen 等默认思考模型不再额外思考
              ...thinkingParamFor(t.providerId, t.model)
            },
            {
              onDelta: sendChunk,
              // 先吐思维链的模型首个 token 可能走 reasoning 通道；只打 TTFT，不进正文、不发 CHAT_CHUNK_EVENT（同 agent/engine.ts 的分工）
              onReasoningDelta: markTtft
            }
          )
        })

      let usedFallback: OfflineFallback | null = null
      let result: Awaited<ReturnType<typeof attempt>>
      try {
        result = await attempt(target)
      } catch (firstErr) {
        // 路线④阶段3：仅当路由已备好本地回落候选（cloudPrimary 且本地过硬门禁）、
        // 尚未吐出任何内容、且是明确的网络不可达错误时，才回落本地重试一次。
        // HTTP 报错、超时、已流式输出一半、cloudOnly/localOnly 等情况一律保持原错误处理。
        const canFallback =
          !!offlineFallback &&
          !isAbortError(firstErr) &&
          accumulated === '' &&
          isNetworkUnreachableError(firstErr)
        if (!canFallback) throw firstErr
        logger.warn(`[route] 云端不可达，回落本地：${offlineFallback!.reason}`)
        try {
          result = await attempt(offlineFallback!.target)
          usedFallback = offlineFallback!
        } catch (secondErr) {
          throw new Error(
            `云端不可达（${redactSecretsInText(errMsg(firstErr))}），回落本地也失败：${redactSecretsInText(errMsg(secondErr))}`
          )
        }
      }

      // 回落成功：把占位消息的实际产出模型改成真正作答的本地模型（诚实归属）
      const effective = usedFallback ? usedFallback.target : target
      if (usedFallback) {
        messageRepo.updateProviderModel(messageId, effective.providerId, effective.model)
      }
      // P1-1：用真实 prompt usage 校准该模型的估算系数（估算取实际发出的 messages，未校准原值）
      recordTokenCalibrationFromUsage(
        effective.providerId,
        effective.model,
        estimateContextMessagesTokens(messages),
        result.usage
      )

      recordChatStreamPerf({
        kind: 'chat',
        ttftMs,
        totalMs: performance.now() - streamStart,
        model: effective.model
      })
      const full = result.content
      const snapshotWithCache = contextSnapshot
        ? withCacheObservation(contextSnapshot, result.usage)
        : undefined
      messageRepo.updateContent(messageId, full, 'done', sources, result.usage, retrieval, snapshotWithCache)
      // usage 落库后检查预算 80% 软预警（周期标记去重，多 target 只广播一次；内部全 try/catch）
      checkAndBroadcastBudgetWarnings()
      // 路线④阶段4：DONE 带 routeMeta，渲染层按 reasonCode 上屏"为什么走了这条路由"
      const routeMeta = routeDecision
        ? {
            providerId: effective.providerId,
            model: effective.model,
            strategy: routeDecision.strategy,
            local: isLocalProvider(effective.providerId),
            ...(usedFallback
              ? {
                  reasonCode: 'cloud_unreachable_to_local' as const,
                  reason: usedFallback.reason,
                  budgetDiverted: false
                }
              : {
                  fromFallback: routeDecision.fromFallback,
                  reasonCode: routeDecision.reasonCode,
                  reason: routeDecision.reason,
                  estimatedCost: routeDecision.estimatedCost,
                  budgetDiverted: routeDecision.budgetDiverted
                })
          }
        : undefined
      const e: ChatDoneEvent = {
        requestId,
        targetIndex: index,
        messageId,
        fullContent: full,
        sources,
        ...(usedFallback
          ? {
              fallback: {
                reasonCode: 'cloud_unreachable_to_local' as const,
                reason: usedFallback.reason,
                providerId: effective.providerId,
                model: effective.model
              }
            }
          : {}),
        ...(routeMeta ? { routeMeta } : {})
      }
      emit(IPC.CHAT_DONE_EVENT, e)
      return 'done'
    } catch (err) {
      const aborted = isAbortError(err)
      // 中止/失败的耗时不进慢操作缓冲（无诊断意义），仅 debug 日志
      logPerfDebug(`chat.${aborted ? 'aborted' : 'error'}`, performance.now() - streamStart, `model=${target.model}`)
      // 中止/出错时保留已流式生成的部分内容
      const partial = accumulated
      const finalContent = aborted
        ? partial || '_(已停止)_'
        : partial || `请求失败: ${redactSecretsInText(errMsg(err))}`
      messageRepo.updateContent(messageId, finalContent, aborted ? 'aborted' : 'error', sources, undefined, retrieval)

      if (aborted) {
        const e: ChatDoneEvent = {
          requestId,
          targetIndex: index,
          messageId,
          fullContent: partial,
          sources,
          // 仍走 done 通道推送已生成的部分内容，但带上真实落定状态：
          // 渲染层据此记 aborted，不再误报"回复已完成"并聚焦该轮摘要。
          status: 'aborted'
        }
        emit(IPC.CHAT_DONE_EVENT, e)
      } else {
        const e: ChatErrorEvent = {
          requestId,
          targetIndex: index,
          messageId,
          error: redactSecretsInText(errMsg(err))
        }
        emit(IPC.CHAT_ERROR_EVENT, e)
      }
      return aborted ? 'aborted' : 'error'
    }
  }
}

export const chatService = new ChatService()

// 上下文可观测性（上下文管理 P2）：把「这一轮发给模型的上下文」按类别拆开并记录裁剪/缓存事实。
//
// 设计取舍：
//  · 纯函数、无 IO——调用方（engine / chat-service）在组装上下文时把已知的分类文本量传进来，
//    历史/工具结果/附件从**最终要发的那份 messages** 里量，保证与请求同尺度；
//  · 缓存命中只认服务端返回的 usage（cachedTokens），拿不到就记 null（未知），不猜「未命中」；
//  · 裁剪事实由窗口规划（early 条数）与运行中治理累计数组成，均如实记录，不做推断。
import type { AdapterChatMessage } from '../providers/types'
import type {
  ChatAttachment,
  ContextCacheObservation,
  ContextComposition,
  ContextSnapshot,
  ContextTrimObservation
} from '../../shared/types'
import { IMAGE_ROUTE_TOKEN_ESTIMATE, estimateAdapterMessageTokens, estimateTokens } from './token-estimate'
import { capImageAttachments } from '../chat/context-attachments'

/** 组装上下文时已算好的固定类别 token 与窗口口径 */
export interface ContextSnapshotMeta {
  /** 主 system + 附加 system（日期/技能/记忆/能力提示），不含摘要与知识库 */
  systemTokens: number
  /** 本轮下发工具 schema 的估算 token */
  toolsTokens: number
  /** 手动压缩摘要 + 自动历史摘要 */
  summaryTokens: number
  /** 知识库注入正文 */
  knowledgeTokens: number
  /** 历史与本轮消息携带的附件估算 */
  attachmentTokens: number
  windowSource: 'declared' | 'default'
  windowTokens: number | null
  budgetTokens: number | null
  /** 历史窗口切掉的早期消息条数 */
  windowDroppedMessages: number
  /** 图片硬裁剪降级为文本占位的张数（旧落库快照缺省按 0） */
  droppedImages?: number
}

/** 运行中治理累计的裁剪计数 */
export interface ContextTrimCounters {
  clearedToolResults: number
  trimmedTurns: number
  compressedSystems: number
  overflowRecovered: boolean
}

export function emptyContextTrimCounters(): ContextTrimCounters {
  return { clearedToolResults: 0, trimmedTurns: 0, compressedSystems: 0, overflowRecovered: false }
}

export const UNKNOWN_CONTEXT_CACHE: ContextCacheObservation = {
  hit: null,
  cachedTokens: 0,
  promptTokens: 0
}

/**
 * 从服务端 usage 读缓存命中事实：
 * - cachedTokens 为数字（含 0）⇒ 服务端回报了缓存信息，hit = cachedTokens > 0；
 * - 缺省/非数字 ⇒ 服务端没回报，hit = null（未知）。
 */
export function observeCacheFromUsage(
  usage?: { promptTokens?: number; cachedTokens?: number } | null
): ContextCacheObservation {
  const promptTokens =
    typeof usage?.promptTokens === 'number' && Number.isFinite(usage.promptTokens)
      ? Math.max(0, Math.floor(usage.promptTokens))
      : 0
  const cachedRaw = usage?.cachedTokens
  if (typeof cachedRaw !== 'number' || !Number.isFinite(cachedRaw)) {
    return { hit: null, cachedTokens: 0, promptTokens }
  }
  const cachedTokens = Math.max(0, Math.floor(cachedRaw))
  return { hit: cachedTokens > 0, cachedTokens, promptTokens }
}

/** 单条消息携带的附件估算：文本按正文 + 文件名，图片按硬裁剪后的实际形态计，kb 引用不进上下文 */
export function estimateAttachmentTokens(attachments?: ChatAttachment[] | null): number {
  let n = 0
  const imageAtts = (attachments ?? []).filter((a) => a?.type === 'image')
  const { kept, droppedNames } = capImageAttachments(imageAtts)
  n += kept.length * IMAGE_ROUTE_TOKEN_ESTIMATE
  n += droppedNames.reduce((sum, name) => sum + estimateTokens(`[图片: ${name}]`), 0)
  for (const a of attachments ?? []) {
    if (a?.type === 'text') n += estimateTokens(a.data ?? '') + estimateTokens(a.name ?? '')
  }
  return n
}

/**
 * 窗口内历史记录携带的附件估算（与 buildContext 的图片占位规则同口径）：
 * 只有最后一条带图片的 user 消息会真正携带图片；更早的图片在上下文里是 `[图片: name]` 文本占位。
 */
export function estimateHistoryAttachmentTokens(
  records: Array<{ role?: string; attachments?: ChatAttachment[] }>
): number {
  let lastImageIdx = -1
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]
    if (rec?.role === 'user' && rec.attachments?.some((a) => a?.type === 'image')) {
      lastImageIdx = i
      break
    }
  }
  let n = 0
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    const imageAtts = (rec?.attachments ?? []).filter((a) => a?.type === 'image')
    if (i === lastImageIdx) {
      // 最后一条带图消息：与 buildImageParts 同口径，超限图片只按文本占位计
      const { kept, droppedNames } = capImageAttachments(imageAtts)
      n += kept.length * IMAGE_ROUTE_TOKEN_ESTIMATE
      n += droppedNames.reduce((sum, name) => sum + estimateTokens(`[图片: ${name}]`), 0)
    } else {
      for (const a of imageAtts) n += estimateTokens(`[图片: ${a.name}]`)
    }
    for (const a of rec?.attachments ?? []) {
      if (a?.type === 'text') n += estimateTokens(a.data ?? '') + estimateTokens(a.name ?? '')
    }
  }
  return n
}

function isToolResultMessage(m: AdapterChatMessage): boolean {
  if (m.role === 'tool') return true
  // 文本协议模式下工具结果以 user 消息承载
  return m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[工具结果]')
}

/** 把运行中治理累计计数转成可落库的裁剪事实（含窗口阶段已裁掉的早期消息） */
export function toTrimObservation(
  meta: Pick<ContextSnapshotMeta, 'windowDroppedMessages' | 'droppedImages'>,
  counters: ContextTrimCounters
): ContextTrimObservation {
  const droppedImages = Math.max(0, meta.droppedImages ?? 0)
  const trimmed =
    droppedImages > 0 ||
    meta.windowDroppedMessages > 0 ||
    counters.clearedToolResults > 0 ||
    counters.trimmedTurns > 0 ||
    counters.compressedSystems > 0 ||
    counters.overflowRecovered
  return {
    trimmed,
    droppedImages,
    windowDroppedMessages: Math.max(0, meta.windowDroppedMessages),
    clearedToolResults: Math.max(0, counters.clearedToolResults),
    trimmedTurns: Math.max(0, counters.trimmedTurns),
    compressedSystems: Math.max(0, counters.compressedSystems),
    overflowRecovered: counters.overflowRecovered
  }
}

/**
 * 从最终要发出去的 messages 量出历史/工具结果，再并入组装时已知的固定类别。
 * 附件按估算值从历史正文里拆出（不超过历史总量），七项之和即合计。
 */
export function buildContextSnapshot(
  messages: AdapterChatMessage[],
  meta: ContextSnapshotMeta,
  counters: ContextTrimCounters = emptyContextTrimCounters(),
  cache: ContextCacheObservation = UNKNOWN_CONTEXT_CACHE
): ContextSnapshot {
  let nonToolTokens = 0
  let toolResults = 0
  for (const m of messages) {
    if (!m || m.role === 'system') continue
    const tokens = estimateAdapterMessageTokens(m)
    if (isToolResultMessage(m)) toolResults += tokens
    else nonToolTokens += tokens
  }
  const attachments = Math.min(Math.max(0, meta.attachmentTokens), nonToolTokens)
  const history = Math.max(0, nonToolTokens - attachments)
  const system = Math.max(0, meta.systemTokens)
  const tools = Math.max(0, meta.toolsTokens)
  const summary = Math.max(0, meta.summaryTokens)
  const knowledge = Math.max(0, meta.knowledgeTokens)
  const composition: ContextComposition = {
    system,
    tools,
    history,
    summary,
    knowledge,
    attachments,
    toolResults,
    total: system + tools + history + summary + knowledge + attachments + toolResults
  }
  return {
    composition,
    cache,
    trim: toTrimObservation(meta, counters),
    windowSource: meta.windowSource,
    windowTokens: meta.windowTokens,
    budgetTokens: meta.budgetTokens
  }
}

/** 把服务端 usage 的缓存观测并入快照（不修改入参） */
export function withCacheObservation(
  snapshot: ContextSnapshot,
  usage?: { promptTokens?: number; cachedTokens?: number } | null
): ContextSnapshot {
  return { ...snapshot, cache: observeCacheFromUsage(usage) }
}

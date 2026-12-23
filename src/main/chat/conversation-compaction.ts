// 手动压缩 / 清空对话（上下文管理 P2）
//
// 压缩：把最近 keepTurns 轮之前的消息交给 LLM 摘要（失败/无可用模型时退回规则摘要），
// 摘要与覆盖的消息 id 写到 conversations.context_summary*；后续组装上下文时跳过这些消息、
// 改注入摘要。原始消息一条不删，可随时「取消压缩」恢复完整历史。
// 清空：删除本会话全部消息（保留会话行），同时清掉压缩摘要与附件 KB 文档副本。
import type { ConversationRecord, ToolResult } from '../../shared/types'
import {
  CONTEXT_GOVERNOR_KEEP_RECENT_TOOL_CALLS,
  TOOL_CLEARED_PREFIX
} from '../agent/context-overflow'
import { conversationRepo } from '../db/repositories/conversation.repo'
import { messageRepo } from '../db/repositories/message.repo'
import { deleteMessageAttachmentDocs } from '../attachment/attachment-ingestion'
import { providerManager } from '../providers/manager'
import { createLogger } from '../logger'
import { errMsg } from '../error'
import { buildHistorySummary, summarizeHistoryWithLLM } from '../agent/engine'
import { clearHistorySummaryCache } from '../agent/summary-cache'
import { historySummaryRepo } from '../db/repositories/history-summary.repo'
import { getRuntimeSnapshot } from './runtime-registry'
import {
  CONVERSATION_COMPACT_KEEP_TURNS,
  planConversationCompaction
} from '../agent/context-compaction'

const logger = createLogger('chat-compaction')

/** 手动压缩的 LLM 摘要超时：到点放弃并退回规则摘要，不让界面一直转圈 */
const COMPACT_LLM_TIMEOUT_MS = 60_000

export interface CompactConversationPayload {
  conversationId: string
  providerId?: string
  model?: string
}

export interface CompactConversationResult {
  ok: true
  /** 是否真的产生了新摘要（对话太短/早期无可用内容时为 false） */
  compressed: boolean
  /** 本次合并进摘要的消息条数 */
  covered: number
  /** 会话当前消息总数（排障/提示用） */
  total: number
}

/** 生成中的会话不允许压缩/清空：运行中的引擎还持有旧消息列表，删改会与它打架 */
function assertConversationIdle(conversationId: string): void {
  const active = getRuntimeSnapshot().some(
    (e) =>
      e.conversationId === conversationId &&
      (e.state === 'running' || e.state === 'pending_approval')
  )
  if (active) throw new Error('CHAT_BUSY:对话正在生成中，请先停止后再操作')
}

/** 压缩用的模型：优先用户当前手选目标，其次会话最近一次使用的模型 */
function resolveCompactionTarget(
  conv: ConversationRecord,
  target: { providerId?: string; model?: string } | null | undefined
): { providerId: string; model: string } | null {
  if (target?.providerId && target.model) {
    return { providerId: target.providerId, model: target.model }
  }
  const label = (conv.selectedModelLabel || conv.modelLabel || '').split(' | ')[0] ?? ''
  const idx = label.indexOf(':')
  if (idx <= 0 || idx === label.length - 1) return null
  return { providerId: label.slice(0, idx), model: label.slice(idx + 1) }
}

export async function compactConversation(
  payload: CompactConversationPayload
): Promise<CompactConversationResult> {
  const conversationId = payload.conversationId
  assertConversationIdle(conversationId)
  const conv = conversationRepo.get(conversationId)
  if (!conv) throw new Error('会话不存在')
  const messages = messageRepo.listByConversation(conversationId)
  const plan = planConversationCompaction(messages, CONVERSATION_COMPACT_KEEP_TURNS)
  if (!plan) {
    return { ok: true, compressed: false, covered: 0, total: messages.length }
  }

  let summary = ''
  const resolved = resolveCompactionTarget(conv, payload)
  if (resolved) {
    try {
      const adapter = providerManager.getAdapter(resolved.providerId)
      summary = await summarizeHistoryWithLLM(
        plan.early,
        adapter,
        resolved.model,
        AbortSignal.timeout(COMPACT_LLM_TIMEOUT_MS),
        {
          conversationId,
          requestId: `compact-${Date.now()}`,
          providerId: resolved.providerId
        }
      )
    } catch (e) {
      logger.debug(`[compact] LLM 摘要失败，改用规则摘要: ${errMsg(e)}`)
    }
  }
  if (!summary.trim()) summary = buildHistorySummary(plan.early)
  if (!summary.trim()) {
    return { ok: true, compressed: false, covered: 0, total: messages.length }
  }

  // 摘要最多可能跑了 60s：期间用户可能清空/删除会话或删掉被覆盖的消息。
  // 落库前复核这些 id 仍在，否则摘要会覆盖已不存在的消息（清空后还会把旧摘要挂到新消息上）。
  const latest = messageRepo.listByConversation(conversationId)
  const latestIds = new Set(latest.map((m) => m.id))
  if (!conversationRepo.get(conversationId) || !plan.early.every((m) => latestIds.has(m.id))) {
    logger.info(`[compact] 会话 ${conversationId} 在摘要期间已变更，放弃写入`)
    return { ok: true, compressed: false, covered: 0, total: latest.length }
  }

  conversationRepo.setContextSummary(
    conversationId,
    summary,
    plan.early.map((m) => m.id)
  )
  logger.info(`[compact] 会话 ${conversationId} 已压缩 ${plan.early.length}/${messages.length} 条消息`)
  return { ok: true, compressed: true, covered: plan.early.length, total: messages.length }
}

/** 取消手动压缩：清掉摘要三列并让摘要缓存失效，后续轮次恢复发送完整历史 */
export function uncompactConversation(conversationId: string): { ok: true } {
  assertConversationIdle(conversationId)
  conversationRepo.clearContextSummary(conversationId)
  clearHistorySummaryCache(conversationId)
  historySummaryRepo.delete(conversationId)
  return { ok: true }
}

/** 手动清除旧工具结果时保留最近几条（与运行中水位治理同一口径） */
export const CONVERSATION_CLEAR_KEEP_RECENT_TOOL_RESULTS = CONTEXT_GOVERNOR_KEEP_RECENT_TOOL_CALLS

export interface ClearOldToolResultsResult {
  ok: true
  /** 本次清掉正文的工具结果条数 */
  cleared: number
  /** 会话内工具结果总条数 */
  total: number
}

/** 把一条工具结果消息改写成「已清理」占位（保留 toolCallId/name/arguments/isError，已清理的返回 null） */
function buildClearedToolResultContent(raw: string): string | null {
  let tr: ToolResult
  try {
    tr = JSON.parse(raw) as ToolResult
  } catch {
    return null
  }
  if (!tr || typeof tr !== 'object') return null
  const current = typeof tr.content === 'string' ? tr.content : String(tr.content ?? '')
  if (current.startsWith(TOOL_CLEARED_PREFIX)) return null
  return JSON.stringify({
    ...tr,
    content: `${TOOL_CLEARED_PREFIX}：${tr.name || 'tool'}；如需可重新调用工具获取]\n（旧结果正文已省略以节省上下文）`
  })
}

/**
 * 手动「清除旧工具结果」（上下文管理 P2）：保留最近 keepRecent 条工具结果原文，
 * 更早的正文替换为占位并落库——后续每轮组装上下文都不再携带这些旧正文。
 * 只改 content 字段，工具调用卡片/参数/错误标记仍可正常还原；已清理的再次调用幂等。
 */
export function clearOldToolResultsInConversation(
  conversationId: string,
  keepRecent = CONVERSATION_CLEAR_KEEP_RECENT_TOOL_RESULTS
): ClearOldToolResultsResult {
  assertConversationIdle(conversationId)
  const conv = conversationRepo.get(conversationId)
  if (!conv) throw new Error('会话不存在')
  const messages = messageRepo.listByConversation(conversationId)
  const toolMessages = messages.filter((m) => m.role === 'tool' && m.status === 'done')
  const keep = Math.max(0, Math.floor(keepRecent))
  const toClear = toolMessages.slice(0, Math.max(0, toolMessages.length - keep))
  let cleared = 0
  for (const m of toClear) {
    const next = buildClearedToolResultContent(m.content)
    if (!next) continue
    messageRepo.updateToolResultContent(m.id, next)
    cleared++
  }
  logger.info(`[clear-tools] 会话 ${conversationId} 已清除 ${cleared}/${toolMessages.length} 条旧工具结果`)
  return { ok: true, cleared, total: toolMessages.length }
}

/** 清空会话全部消息（保留会话本身）：同时清掉附件 KB 副本与压缩摘要 */
export function clearConversationMessages(conversationId: string): { ok: true; deleted: number } {
  assertConversationIdle(conversationId)
  const messages = messageRepo.listByConversation(conversationId)
  const deleted = messageRepo.deleteByConversation(conversationId)
  for (const m of messages) deleteMessageAttachmentDocs(m.id)
  conversationRepo.clearContextSummary(conversationId)
  clearHistorySummaryCache(conversationId)
  historySummaryRepo.delete(conversationId)
  logger.info(`[clear] 会话 ${conversationId} 已清空 ${deleted} 条消息`)
  return { ok: true, deleted }
}

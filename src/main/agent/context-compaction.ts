// 手动压缩上下文（上下文管理 P2）：把较早的对话合并成一段摘要，后续轮次只带最近几轮原文。
//
// 与 P0-2 运行中治理的区别：治理是「这一轮临时少发一点」（内存里改 messages，不改库）；
// 这里是用户显式发起、结果落库（conversations.context_summary*），后续每一轮都生效。
// 原始消息一条不删——摘要只是让模型少看旧消息，界面/导出/搜索仍是完整历史，
// 点「恢复完整上下文」清掉摘要即可回到全量。
import type { ConversationRecord, MessageRecord } from '../../shared/types'

/** 压缩时保留最近几轮对话原文（user 轮数）：当前轮的问题与最近上下文不压进摘要 */
export const CONVERSATION_COMPACT_KEEP_TURNS = 2

export interface ConversationCompactionInfo {
  summary: string
  coveredIds: string[]
}

export interface ConversationCompactionPlan {
  /** 被合并进摘要的早期消息（覆盖范围） */
  early: MessageRecord[]
  /** 保留原文的最近若干轮 */
  kept: MessageRecord[]
}

/**
 * 从会话记录读取有效的压缩信息；未压缩/摘要为空/覆盖列表为空都视为没有。
 * 兼容测试里 mock 出来的精简会话对象（字段缺省 ⇒ null）。
 */
export function readConversationCompaction(
  conv: Pick<ConversationRecord, 'contextSummary' | 'contextSummaryCoveredIds'> | null | undefined
): ConversationCompactionInfo | null {
  const summary = conv?.contextSummary?.trim()
  const coveredIds = conv?.contextSummaryCoveredIds
  if (!summary || !Array.isArray(coveredIds) || coveredIds.length === 0) return null
  return { summary, coveredIds }
}

/**
 * 规划一次压缩：按 user 轮次切分，保留最近 keepTurns 轮原文，其余进摘要。
 * 不足 keepTurns + 1 轮（没有可压缩的早期对话）返回 null。
 * 切点永远落在 user 消息上，不会把半截工具链留在摘要外或把当前问题切进摘要。
 */
export function planConversationCompaction(
  messages: MessageRecord[],
  keepTurns = CONVERSATION_COMPACT_KEEP_TURNS
): ConversationCompactionPlan | null {
  const userIndices: number[] = []
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'user') userIndices.push(i)
  }
  if (userIndices.length <= keepTurns) return null
  const cutoff = userIndices[userIndices.length - keepTurns]!
  if (cutoff <= 0) return null
  const early = messages.slice(0, cutoff)
  const kept = messages.slice(cutoff)
  if (early.length === 0) return null
  return { early, kept }
}

/**
 * 把压缩结果应用到「要发给模型的历史」：
 * - 覆盖列表里的消息全部跳过（覆盖范围之外的最近轮次原样保留）；
 * - 仅当仍有被覆盖的消息留在历史里时才注入摘要——覆盖的消息被删光后摘要已失去指代，
 *   继续注入只会让模型对不存在的对话做假设。
 */
export function applyConversationCompaction(
  messages: MessageRecord[],
  compaction: ConversationCompactionInfo | null
): { messages: MessageRecord[]; summary: string | null } {
  if (!compaction) return { messages, summary: null }
  const covered = new Set(compaction.coveredIds)
  let hasCoveredPresent = false
  const filtered: MessageRecord[] = []
  for (const m of messages) {
    if (covered.has(m.id)) {
      hasCoveredPresent = true
      continue
    }
    filtered.push(m)
  }
  return {
    messages: hasCoveredPresent ? filtered : messages,
    summary: hasCoveredPresent ? compaction.summary : null
  }
}

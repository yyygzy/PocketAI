// 窗口摘要持久化仓储（P0-3，迁移 v102）
//
// 每个会话一行：covered_keys 是摘要覆盖的 early 消息键序列（与 summary-cache 同口径），
// summary 是 LLM 生成的摘要正文。只做读写，不做命中判定——判定统一由 summary-cache 负责，
// 避免「内存缓存」与「落库缓存」两套口径分叉。
import { dbService } from '../database'

export interface HistorySummaryRecord {
  conversationId: string
  /** 覆盖的 early 消息键（`id:content.length:status` 序列） */
  coveredKeys: string[]
  summary: string
  updatedAt: number
}

interface HistorySummaryRow {
  conversation_id: string
  covered_keys: string
  summary: string
  updated_at: number
}

function parseKeys(raw: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    const keys = parsed.filter((v): v is string => typeof v === 'string' && v.length > 0)
    return keys.length > 0 ? keys : null
  } catch {
    return null
  }
}

export const historySummaryRepo = {
  get(conversationId: string): HistorySummaryRecord | null {
    const row = dbService
      .getHandle()
      .prepare(
        'SELECT conversation_id, covered_keys, summary, updated_at FROM history_summaries WHERE conversation_id=?'
      )
      .get(conversationId) as HistorySummaryRow | undefined
    if (!row) return null
    const coveredKeys = parseKeys(row.covered_keys)
    const summary = typeof row.summary === 'string' ? row.summary.trim() : ''
    if (!coveredKeys || !summary) return null
    return {
      conversationId: row.conversation_id,
      coveredKeys,
      summary,
      updatedAt: row.updated_at
    }
  },

  upsert(conversationId: string, coveredKeys: string[], summary: string): void {
    dbService
      .getHandle()
      .prepare(
        `INSERT INTO history_summaries (conversation_id, covered_keys, summary, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           covered_keys = excluded.covered_keys,
           summary = excluded.summary,
           updated_at = excluded.updated_at`
      )
      .run(conversationId, JSON.stringify(coveredKeys), summary, Date.now())
  },

  delete(conversationId: string): void {
    dbService.getHandle().prepare('DELETE FROM history_summaries WHERE conversation_id=?').run(conversationId)
  }
}

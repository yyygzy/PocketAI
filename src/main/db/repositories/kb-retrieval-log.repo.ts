// 检索日志数据访问（v100 表 kb_retrieval_log）
//
// 闭环 Iter-70 推迟的「检索日志持久化」：以前只有检索测试面板当场看得见诊断，
// 关掉面板/重启就没了。这里按全局环形上限保留最近若干条检索摘要，回答的是
// 「昨晚那次回答为什么没引用资料 / 这次检索走了哪条降级路」。
// 隐私口径与 mcp_call_log 一致：不存查询原文与分块正文，只存查询指纹（sha256 前 12 位）
// 与字符数；降级原因/错误摘要由写入方先脱敏+截断（见 knowledge/retrieval-log.ts）。
import { dbService } from '../database'
import { z } from 'zod'
import type {
  RetrievalDegradation,
  RetrievalLogEvent,
  RetrievalLogRecord,
  RetrievalLogSource
} from '../../../shared/types'
import { KEEP_RETRIEVAL_LOGS, MAX_RETRIEVAL_LOG_LIMIT } from '../../../shared/types'

/** list 的默认返回条数 */
export const DEFAULT_RETRIEVAL_LOG_LIMIT = 20

/** kb id 与 kb 表同形状（UUID），复用长度校验避免空串拼进 SQL */
const kbIdSchema = z.string().min(1).max(64)

const SOURCE_VALUES: RetrievalLogSource[] = ['chat', 'agent', 'ask', 'tool', 'debug', 'eval', 'other']
const STAGE_VALUES: RetrievalDegradation['stage'][] = [
  'vector',
  'bm25',
  'hyde',
  'multiQuery',
  'rerank',
  'mmr',
  'threshold',
  'retrieve'
]

interface RetrievalLogRow {
  id: number
  source: string
  kb_ids: string
  query_digest: string
  query_chars: number
  ok: number
  duration_ms: number
  chunk_count: number
  top_score: number | null
  degraded_count: number
  degradations: string
  error: string | null
  created_at: number
}

function rowSource(raw: string): RetrievalLogSource {
  return (SOURCE_VALUES as string[]).includes(raw) ? (raw as RetrievalLogSource) : 'other'
}

function parseKbIds(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function parseDegradations(raw: string): RetrievalDegradation[] {
  try {
    const v: unknown = JSON.parse(raw)
    if (!Array.isArray(v)) return []
    const out: RetrievalDegradation[] = []
    for (const item of v) {
      if (!item || typeof item !== 'object') continue
      const d = item as Record<string, unknown>
      const stage = d.stage as RetrievalDegradation['stage']
      if (!STAGE_VALUES.includes(stage) || typeof d.reason !== 'string') continue
      out.push({
        stage,
        ...(typeof d.kbId === 'string' && d.kbId ? { kbId: d.kbId } : {}),
        reason: d.reason
      })
    }
    return out
  } catch {
    return []
  }
}

function rowToRecord(row: RetrievalLogRow): RetrievalLogRecord {
  const degradations = parseDegradations(row.degradations)
  return {
    id: row.id,
    source: rowSource(row.source),
    kbIds: parseKbIds(row.kb_ids),
    queryDigest: row.query_digest,
    queryChars: row.query_chars,
    ok: row.ok === 1,
    durationMs: row.duration_ms,
    chunkCount: row.chunk_count,
    topScore: typeof row.top_score === 'number' ? row.top_score : null,
    degradedCount: row.degraded_count,
    degradations,
    error: row.error ?? null,
    createdAt: row.created_at
  }
}

export const kbRetrievalLogRepo = {
  /** 写入一条并裁剪到全局上限（同一事务，避免裁剪失败留下超长表） */
  append(evt: RetrievalLogEvent): void {
    const db = dbService.getHandle()
    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO kb_retrieval_log
         (source, kb_ids, query_digest, query_chars, ok, duration_ms, chunk_count, top_score, degraded_count, degradations, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        rowSource(evt.source),
        JSON.stringify(evt.kbIds.slice(0, 32)),
        evt.queryDigest.slice(0, 32),
        Math.max(0, Math.round(evt.queryChars)),
        evt.ok ? 1 : 0,
        Math.max(0, Math.round(evt.durationMs)),
        Math.max(0, Math.round(evt.chunkCount)),
        typeof evt.topScore === 'number' && Number.isFinite(evt.topScore) ? evt.topScore : null,
        Math.max(0, Math.round(evt.degradedCount)),
        JSON.stringify(evt.degradations),
        evt.error,
        Date.now()
      )
      db.prepare(
        `DELETE FROM kb_retrieval_log
         WHERE id NOT IN (
           SELECT id FROM kb_retrieval_log ORDER BY created_at DESC, id DESC LIMIT ?
         )`
      ).run(KEEP_RETRIEVAL_LOGS)
    })
    tx()
  },

  /** 取最近记录（时间倒序）；kbId 为空=全部库，按库过滤时只返回涉及该库的检索 */
  list(kbId?: string | null, limit: number = DEFAULT_RETRIEVAL_LOG_LIMIT): RetrievalLogRecord[] {
    // 非正数/NaN 一律用默认条数：夹成 1 条会让面板看起来「记录被删了」，比报错更难查
    const wanted = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : DEFAULT_RETRIEVAL_LOG_LIMIT
    const capped = Math.min(Math.max(1, wanted), MAX_RETRIEVAL_LOG_LIMIT)
    const db = dbService.getHandle()
    // 全表最多 KEEP_RETRIEVAL_LOGS 行，一次取出后在内存里按库过滤，避免 LIKE 通配符误伤
    const rows = db
      .prepare('SELECT * FROM kb_retrieval_log ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(KEEP_RETRIEVAL_LOGS) as RetrievalLogRow[]
    const records = rows.map(rowToRecord)
    if (kbId) {
      const id = kbIdSchema.parse(kbId)
      return records.filter((r) => r.kbIds.includes(id)).slice(0, capped)
    }
    return records.slice(0, capped)
  },

  /** 清空记录：传 kbId 只清涉及该库的记录，否则全清；返回删除条数 */
  clear(kbId?: string | null): number {
    const db = dbService.getHandle()
    if (kbId) {
      const id = kbIdSchema.parse(kbId)
      const rows = db.prepare('SELECT id, kb_ids FROM kb_retrieval_log').all() as Array<{
        id: number
        kb_ids: string
      }>
      const ids = rows.filter((r) => parseKbIds(r.kb_ids).includes(id)).map((r) => r.id)
      if (ids.length === 0) return 0
      const tx = db.transaction(() => {
        const stmt = db.prepare('DELETE FROM kb_retrieval_log WHERE id = ?')
        let changes = 0
        for (const rid of ids) changes += stmt.run(rid).changes
        return changes
      })
      return tx()
    }
    return db.prepare('DELETE FROM kb_retrieval_log').run().changes
  }
}

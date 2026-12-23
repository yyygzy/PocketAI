// 知识库文档数据访问
import { randomUUID } from 'node:crypto'
import { dbService } from '../database'
import { cachedPrepare } from '../statement-cache'
import { mustGet } from '../must-get'
import { kbChunkRepo } from './kb-chunk.repo'
import { resolveSharedPath, serializeSharedPath } from '../../portable-paths'
import type { KbDocument, KbDocStatus, KbSourceType } from '../../../shared/types'

/** IN 查询每批的取值个数：单条 SQL 绑定变量数 = 1 + 批大小，远低于 SQLite 上限（默认 32766） */
const IN_BATCH_SIZE = 400

interface KbDocRow {
  id: string
  kb_id: string
  source: string | null
  source_type: string | null
  title: string | null
  chunk_count: number
  status: string
  error: string | null
  content_hash: string | null
  enabled: number
  created_at: number
  updated_at?: number | null
  source_etag?: string | null
  source_last_modified?: string | null
  fetched_at?: number | null
}

export function rowToRecord(row: KbDocRow): KbDocument {
  return {
    id: row.id,
    kbId: row.kb_id,
    source: resolveSharedPath(row.source) ?? '',
    sourceType: (row.source_type ?? 'txt') as KbSourceType,
    title: row.title ?? '',
    chunkCount: row.chunk_count,
    status: row.status as KbDocStatus,
    error: row.error,
    contentHash: row.content_hash,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sourceEtag: row.source_etag ?? null,
    sourceLastModified: row.source_last_modified ?? null,
    fetchedAt: row.fetched_at ?? null
  }
}

export const kbDocRepo = {
  list(kbId: string): KbDocument[] {
    const rows = dbService
      .getHandle()
      .prepare('SELECT * FROM kb_documents WHERE kb_id=? ORDER BY created_at DESC')
      .all(kbId) as KbDocRow[]
    return rows.map(rowToRecord)
  },

  /** 列出所有知识库的所有文档（供健康检查等后台任务使用） */
  listAll(): KbDocument[] {
    const rows = dbService
      .getHandle()
      .prepare('SELECT * FROM kb_documents ORDER BY created_at DESC')
      .all() as KbDocRow[]
    return rows.map(rowToRecord)
  },

  /** PERF-07：按 source 精确取 id（走 v85 的 idx_kb_docs_source），避免删消息时全表扫文档 */
  listIdsBySource(source: string): string[] {
    const rows = cachedPrepare(
      dbService.getHandle(),
      'SELECT id FROM kb_documents WHERE source=?'
    ).all(source) as Array<{ id: string }>
    return rows.map((r) => r.id)
  },

  get(id: string): KbDocument | null {
    const row = dbService
      .getHandle()
      .prepare('SELECT * FROM kb_documents WHERE id=?')
      .get(id) as KbDocRow | undefined
    return row ? rowToRecord(row) : null
  },

  insert(input: {
    kbId: string
    source: string
    sourceType: KbSourceType
    title?: string
  }): KbDocument {
    return this.insertOrGet(input).doc
  },

  /**
   * 同 `insert`，但回报是否是**新建**的那一行。并发（两个窗口同时导入同一文件）与重复导入
   * 都靠 v96 唯一索引收口——不然后果是两份文档、两遍解析与 embedding，检索里还会出现
   * 两条一模一样的注入片段。冲突时回读已有那篇（`created=false`），调用方据此跳过重复入库。
   * `msg_` 前缀是「一条消息的附件」共用来源标记，索引是部分索引，不受此冲突约束。
   */
  insertOrGet(input: {
    kbId: string
    source: string
    sourceType: KbSourceType
    title?: string
  }): { doc: KbDocument; created: boolean } {
    const id = randomUUID()
    const encoded = serializeSharedPath(input.source) ?? input.source
    const info = dbService
      .getHandle()
      .prepare(
        `INSERT INTO kb_documents (id, kb_id, source, source_type, title, chunk_count, status, error, created_at)
         VALUES (?, ?, ?, ?, ?, 0, 'pending', NULL, ?)
         ON CONFLICT(kb_id, source) WHERE substr(source,1,4) <> 'msg_' DO NOTHING`
      )
      .run(id, input.kbId, encoded, input.sourceType, input.title ?? input.source, Date.now())
    if (info.changes > 0) {
      return { doc: mustGet(() => this.get(id), '知识库文档'), created: true }
    }
    return { doc: mustGet(() => this.findBySource(input.kbId, input.source), '知识库文档'), created: false }
  },

  /**
   * 这批来源（本地文件路径 / URL）里，这个库**已经存在**的是哪些。
   * 重复入库的入口闸门用：库里没有任何唯一约束，同一路径再导一次就是两份文档、两遍 embedding。
   */
  existingSources(kbId: string, sources: string[]): Set<string> {
    if (sources.length === 0) return new Set()
    // 新库写 token，老库可能还是绝对路径：两种形态都查，再映射回调用方传进来的原始值
    const encoded = sources.map((s) => serializeSharedPath(s) ?? s)
    const decodedByValue = new Map<string, string>()
    sources.forEach((raw, i) => {
      decodedByValue.set(raw, raw)
      decodedByValue.set(encoded[i]!, raw)
    })
    const values = [...new Set([...sources, ...encoded])]
    const found = new Set<string>()
    // 分批查：SQLite 单条语句的绑定变量数有上限，超大文件夹一次拼几千个占位符会直接报 too many SQL variables
    for (let i = 0; i < values.length; i += IN_BATCH_SIZE) {
      const batch = values.slice(i, i + IN_BATCH_SIZE)
      const placeholders = batch.map(() => '?').join(',')
      const rows = dbService
        .getHandle()
        .prepare(`SELECT source FROM kb_documents WHERE kb_id=? AND source IN (${placeholders})`)
        .all(kbId, ...batch) as Array<{ source: string | null }>
      for (const r of rows) {
        const raw = r.source === null ? undefined : decodedByValue.get(r.source)
        if (raw) found.add(raw)
      }
    }
    return found
  },

  /** 这个库已经索引过的内容指纹（源文件被改名或复制成两份时靠它拦） */
  existingHashes(kbId: string, hashes: string[]): Set<string> {
    if (hashes.length === 0) return new Set()
    const found = new Set<string>()
    for (let i = 0; i < hashes.length; i += IN_BATCH_SIZE) {
      const batch = hashes.slice(i, i + IN_BATCH_SIZE)
      const placeholders = batch.map(() => '?').join(',')
      const rows = dbService
        .getHandle()
        .prepare(`SELECT content_hash FROM kb_documents WHERE kb_id=? AND content_hash IN (${placeholders})`)
        .all(kbId, ...batch) as Array<{ content_hash: string | null }>
      for (const r of rows) {
        if (r.content_hash) found.add(r.content_hash)
      }
    }
    return found
  },

  /** 按 (库, 来源) 取回已存在的那篇文档（重复添加时把它原样回给前端，不再建第二份） */
  findBySource(kbId: string, source: string): KbDocument | null {
    const encoded = serializeSharedPath(source) ?? source
    const row = dbService
      .getHandle()
      .prepare(
        'SELECT * FROM kb_documents WHERE kb_id=? AND source IN (?,?) ORDER BY created_at ASC LIMIT 1'
      )
      .get(kbId, source, encoded) as KbDocRow | undefined
    return row ? rowToRecord(row) : null
  },

  setStatus(id: string, status: KbDocStatus, error?: string | null): void {
    dbService
      .getHandle()
      .prepare('UPDATE kb_documents SET status=?, error=?, updated_at=? WHERE id=?')
      .run(status, error ?? null, Date.now(), id)
  },

  setChunkCount(id: string, count: number): void {
    dbService
      .getHandle()
      .prepare('UPDATE kb_documents SET chunk_count=? WHERE id=?')
      .run(count, id)
  },

  /** 记录 file 文档内容 hash（增量同步检测用；传 null 清除） */
  setContentHash(id: string, hash: string | null): void {
    dbService
      .getHandle()
      .prepare('UPDATE kb_documents SET content_hash=? WHERE id=?')
      .run(hash, id)
  },

  /** URL 文档的条件抓取元数据（etag / last-modified / 抓取时间）：304 时只刷新时间去重 */
  setSourceMeta(
    id: string,
    meta: { etag: string | null; lastModified: string | null; fetchedAt: number }
  ): void {
    dbService
      .getHandle()
      .prepare(
        'UPDATE kb_documents SET source_etag=?, source_last_modified=?, fetched_at=? WHERE id=?'
      )
      .run(meta.etag, meta.lastModified, meta.fetchedAt, id)
  },

  /**
   * 文本类文档原文（v42 起；手工录入/消息附件）。
   * 单独查询而非挂在 rowToRecord：list 全量携带大文本会拖垮库文档列表。
   * 文件/URL 类与 v42 前录入的文本返回 null。
   */
  getRawText(id: string): string | null {
    const row = dbService
      .getHandle()
      .prepare('SELECT raw_text AS rawText FROM kb_documents WHERE id=?')
      .get(id) as { rawText: string | null } | undefined
    return row?.rawText ?? null
  },

  /** 保存文本类文档原文（重建索引时复用，独立于 chunks 生命周期） */
  setRawText(id: string, text: string): void {
    dbService
      .getHandle()
      .prepare('UPDATE kb_documents SET raw_text=? WHERE id=?')
      .run(text, id)
  },

  /** 重命名文档标题（不触发重建：标题不进向量；source 保持不动，msg_* 级联清理依赖它） */
  rename(id: string, title: string): KbDocument | null {
    dbService
      .getHandle()
      .prepare('UPDATE kb_documents SET title=? WHERE id=?')
      .run(title, id)
    return this.get(id)
  },

  /** 文档级检索开关：enabled=false 临时排除出检索范围（不删除、不重索引） */
  setEnabled(id: string, enabled: boolean): void {
    dbService
      .getHandle()
      .prepare('UPDATE kb_documents SET enabled=? WHERE id=?')
      .run(enabled ? 1 : 0, id)
  },

  delete(id: string): void {
    // 收口清理：kb_vec_map/vec 表无 FK，若只删文档行，分块虽级联删除但 vectors.db 会残留孤儿向量
    // 两步写必须在同一事务里：中途失败只回滚一半会留下「文档还在、分块/向量已没」或反向的孤儿
    const db = dbService.getHandle()
    const tx = db.transaction(() => {
      kbChunkRepo.deleteByDoc(id)
      cachedPrepare(db, 'DELETE FROM kb_documents WHERE id=?').run(id)
    })
    tx()
  },

  deleteByKb(kbId: string): void {
    dbService.getHandle().prepare('DELETE FROM kb_documents WHERE kb_id=?').run(kbId)
  }
}

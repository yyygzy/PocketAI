// Message 数据访问
import { randomUUID } from 'node:crypto'
import { dbService } from '../database'
import type { MessageRecord, MessageRole, MessageStatus, ChatAttachment, StarredMessageItem } from '../../../shared/types'

interface MessageRow {
  id: string
  conversation_id: string
  role: string
  content: string | null
  provider: string | null
  model: string | null
  status: string | null
  parent_id: string | null
  created_at: number
  tool_calls: string | null
  attachments: string | null
  batch_id: string | null
  sources: string | null
  usage: string | null
  reply_to_id: string | null
  starred: number
  /** v40 新增；旧库迁移后必有列，NOT NULL DEFAULT 0 */
  pinned: number
}

/** 单条消息正文落库上限：模型/工具/KDF 异常输出不能无限灌进 app.db 与 IPC。 */
export const MAX_MESSAGE_CONTENT_CHARS = 1_000_000
const CONTENT_TRUNCATED_NOTE = '\n\n…[内容超过 1,000,000 字符，已截断]'

function capMessageContent(content: string | undefined): string {
  const text = content ?? ''
  return text.length <= MAX_MESSAGE_CONTENT_CHARS
    ? text
    : text.slice(0, MAX_MESSAGE_CONTENT_CHARS) + CONTENT_TRUNCATED_NOTE
}

export function rowToRecord(row: MessageRow): MessageRecord {
  let attachments: ChatAttachment[] | undefined
  if (row.attachments) {
    try { attachments = JSON.parse(row.attachments) } catch { /* ignore */ }
  }
  let sources: MessageRecord['sources'] = undefined
  let retrieval: MessageRecord['retrieval'] = undefined
  if (row.sources) {
    try {
      const parsed: unknown = JSON.parse(row.sources)
      if (Array.isArray(parsed)) {
        // 旧行：纯数组，没有检索事实可读
        sources = parsed as MessageRecord['sources']
      } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)) {
        // P0-2b envelope：sources 与该轮检索事实同列，不新增列/不迁移
        const env = parsed as { items: NonNullable<MessageRecord['sources']>; retrieval?: MessageRecord['retrieval'] }
        sources = env.items
        retrieval = env.retrieval ?? null
      }
    } catch { /* ignore */ }
  }
  let usage: MessageRecord['usage'] = undefined
  if (row.usage) {
    try { usage = JSON.parse(row.usage) } catch { /* ignore */ }
  }
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role as MessageRole,
    content: row.content ?? '',
    provider: row.provider,
    model: row.model,
    status: (row.status as MessageStatus) ?? 'done',
    parentId: row.parent_id,
    createdAt: row.created_at,
    toolCalls: row.tool_calls ?? null,
    attachments,
    batchId: row.batch_id,
    sources,
    retrieval,
    usage,
    replyToId: row.reply_to_id ?? null,
    starred: !!row.starred,
    pinned: !!row.pinned
  }
}

export const messageRepo = {
  /**
   * 按会话取消息。不传 opts 时保持旧行为（全量、ASC）——现有调用方（engine 历史聚合、
   * chat 上下文、导出）依赖全量语义。PERF-04：列表类调用方传 { limit } / { limit, beforeTs }
   * 走游标分页（WHERE created_at < ? + DESC LIMIT 后反转为 ASC，避免 OFFSET 深分页），
   * 命中 idx_messages_conv_created（database.ts v83）后排序不再走 TEMP B-TREE。
   */
  listByConversation(conversationId: string, opts?: { limit?: number; beforeTs?: number }): MessageRecord[] {
    if (opts?.limit === undefined) {
      const rows = dbService
        .getHandle()
        .prepare('SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at ASC, rowid ASC')
        .all(conversationId) as MessageRow[]
      return rows.map(rowToRecord)
    }
    const limit = Math.min(1000, Math.max(1, Math.floor(opts.limit)))
    const rows = (
      opts.beforeTs !== undefined
        ? dbService
            .getHandle()
            .prepare(
              'SELECT * FROM messages WHERE conversation_id=? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?'
            )
            .all(conversationId, opts.beforeTs, limit)
        : dbService
            .getHandle()
            .prepare(
              'SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?'
            )
            .all(conversationId, limit)
    ) as MessageRow[]
    // DESC 取「最近 N 条」，反转回 ASC 保持与全量路径相同的返回顺序契约
    return rows.reverse().map(rowToRecord)
  },

  getById(id: string): MessageRecord | null {
    const row = dbService
      .getHandle()
      .prepare('SELECT * FROM messages WHERE id=?')
      .get(id) as MessageRow | undefined
    return row ? rowToRecord(row) : null
  },

  insert(input: {
    conversationId: string
    role: MessageRole
    content?: string
    provider?: string | null
    model?: string | null
    status?: MessageStatus
    parentId?: string | null
    toolCalls?: string | null
    attachments?: ChatAttachment[]
    batchId?: string | null
    replyToId?: string | null
  }): MessageRecord {
    const id = randomUUID()
    const now = Date.now()
    const content = capMessageContent(input.content)
    const attachmentsJson = input.attachments && input.attachments.length > 0
      ? JSON.stringify(input.attachments)
      : null
    dbService
      .getHandle()
      .prepare(
        `INSERT INTO messages (id, conversation_id, role, content, provider, model, status, parent_id, created_at, tool_calls, attachments, batch_id, reply_to_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.conversationId,
        input.role,
        content,
        input.provider ?? null,
        input.model ?? null,
        input.status ?? 'done',
        input.parentId ?? null,
        now,
        input.toolCalls ?? null,
        attachmentsJson,
        input.batchId ?? null,
        input.replyToId ?? null
      )
    return {
      id,
      conversationId: input.conversationId,
      role: input.role,
      content,
      provider: input.provider ?? null,
      model: input.model ?? null,
      status: input.status ?? 'done',
      parentId: input.parentId ?? null,
      createdAt: now,
      toolCalls: input.toolCalls ?? null,
      attachments: input.attachments,
      batchId: input.batchId ?? null,
      replyToId: input.replyToId ?? null,
      starred: false
    }
  },

  updateContent(
    id: string,
    content: string,
    status: MessageStatus,
    sources?: MessageRecord['sources'],
    usage?: MessageRecord['usage'],
    retrieval?: MessageRecord['retrieval']
  ): void {
    // 带 retrieval ⇒ 存 envelope（0 命中也要落库存事实）；不带 ⇒ 维持旧纯数组/null 形状
    const sourcesJson = retrieval
      ? JSON.stringify({ items: sources ?? [], retrieval })
      : sources && sources.length > 0
        ? JSON.stringify(sources)
        : null
    const usageJson = usage ? JSON.stringify(usage) : null
    dbService
      .getHandle()
      .prepare('UPDATE messages SET content=?, status=?, sources=?, usage=? WHERE id=?')
      .run(capMessageContent(content), status, sourcesJson, usageJson, id)
  },

  /** 路线④阶段3：云端不可达回落本地后，把占位消息的实际产出模型改成真正作答的本地模型 */
  updateProviderModel(id: string, provider: string, model: string): void {
    dbService.getHandle().prepare('UPDATE messages SET provider=?, model=? WHERE id=?').run(provider, model, id)
  },

  updateToolCalls(id: string, toolCalls: string | null): void {
    dbService
      .getHandle()
      .prepare('UPDATE messages SET tool_calls=? WHERE id=?')
      .run(toolCalls, id)
  },

  delete(id: string): void {
    dbService.getHandle().prepare('DELETE FROM messages WHERE id=?').run(id)
  },

  /**
   * 批量删除：事务 + IN 占位符；FTS 触发器自动同步。
   * 去重防占位符膨胀；返回实际删除行数。
   * 上限 500 由 IPC schema 保证（SQLite 占位符默认上限 999）。
   */
  deleteBatch(ids: string[]): number {
    if (ids.length === 0) return 0
    const unique = Array.from(new Set(ids))
    const placeholders = unique.map(() => '?').join(',')
    const db = dbService.getHandle()
    const tx = db.transaction(() => {
      const res = db.prepare(`DELETE FROM messages WHERE id IN (${placeholders})`).run(...unique)
      return res.changes
    })
    return tx()
  },

  /**
   * 列出「从某消息起、同会话其后全部消息」的 id（截断重跑将删除的那些）。
   * 供删除前清理附件 KB 文档用——消息删了但附件入库的 kb_documents 还在会被继续检索。
   * 目标不存在时返回空数组；与 truncateFrom 同用 rowid 边界，口径一致。
   */
  listIdsFrom(messageId: string): string[] {
    const handle = dbService.getHandle()
    const target = handle
      .prepare('SELECT rowid AS rid, conversation_id FROM messages WHERE id=?')
      .get(messageId) as { rid: number; conversation_id: string } | undefined
    if (!target) return []
    const rows = handle
      .prepare('SELECT id FROM messages WHERE conversation_id=? AND rowid>=? ORDER BY rowid')
      .all(target.conversation_id, target.rid) as { id: string }[]
    return rows.map((r) => r.id)
  },

  /**
   * 截断重跑：删除目标消息及其在同一会话中之后插入的所有消息。
   * 以 rowid（插入顺序）为界，比 created_at 同毫秒歧义更精确；
   * 不影响其他会话。返回删除行数，目标不存在时返回 0。
   * FTS 索引由 messages_ad DELETE 触发器联动清理。
   */
  truncateFrom(messageId: string): number {
    const handle = dbService.getHandle()
    const target = handle
      .prepare('SELECT rowid AS rid, conversation_id FROM messages WHERE id=?')
      .get(messageId) as { rid: number; conversation_id: string } | undefined
    if (!target) return 0
    const res = handle
      .prepare('DELETE FROM messages WHERE conversation_id=? AND rowid>=?')
      .run(target.conversation_id, target.rid)
    return res.changes
  },

  /** 更新用户消息内容（编辑后重发） */
  updateUserContent(id: string, content: string): void {
    dbService
      .getHandle()
      .prepare('UPDATE messages SET content=? WHERE id=?')
      .run(content, id)
  },

  /** 收藏星标：标记/取消重要消息 */
  setStarred(id: string, starred: boolean): void {
    dbService
      .getHandle()
      .prepare('UPDATE messages SET starred=? WHERE id=?')
      .run(starred ? 1 : 0, id)
  },

  /** 置顶：会话内钉住关键消息（顶部横幅展示） */
  setPinned(id: string, pinned: boolean): void {
    dbService
      .getHandle()
      .prepare('UPDATE messages SET pinned=? WHERE id=?')
      .run(pinned ? 1 : 0, id)
  },

  /** 收藏列表：跨会话统一查看，时间倒序；会话已删除时标题兜底空串 */
  listStarred(limit = 200): StarredMessageItem[] {
    const rows = dbService
      .getHandle()
      .prepare(
        `SELECT m.id, m.conversation_id, c.title AS conversation_title, m.role, m.content, m.created_at
         FROM messages m LEFT JOIN conversations c ON c.id = m.conversation_id
         WHERE m.starred = 1
         ORDER BY m.created_at DESC, m.rowid DESC
         LIMIT ?`
      )
      .all(limit) as {
      id: string
      conversation_id: string
      conversation_title: string | null
      role: string
      content: string | null
      created_at: number
    }[]
    return rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      conversationTitle: r.conversation_title ?? '',
      role: r.role as MessageRole,
      content: r.content ?? '',
      createdAt: r.created_at
    }))
  }
}

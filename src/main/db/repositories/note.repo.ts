// 笔记数据访问
//
// notes 表结构（v11 迁移）：
//   id TEXT PK, title TEXT, content TEXT, tags TEXT,
//   pinned INTEGER DEFAULT 0, created_at INTEGER, updated_at INTEGER
// 标签以逗号分隔字符串存储（轻量，不建关联表）。
import { randomUUID } from 'node:crypto'
import { dbService } from '../database'
import { mustGet } from '../must-get'
import { IPC_NOTE_CONFLICT } from '../../../shared/schemas/notes'
import type { Note } from '../../../shared/types'

/** 乐观并发冲突：写前发现库里 updatedAt 已变，不覆写他处改动 */
export interface NoteConflict {
  ok: false
  error: string
  ipcCode: typeof IPC_NOTE_CONFLICT
}

export type NoteUpdateResult = Note | null | NoteConflict

/** LIKE 通配符与转义符转义，配合 `ESCAPE '\'` 让 % / _ 按字面匹配 */
export function escapeLike(kw: string): string {
  return kw.replace(/[\\%_]/g, '\\$&')
}

/** 仅 CJK 汉字/假名（cjk_spaced 会把它们逐个拆成独立 token） */
const CJK_LETTER_RE = /^[㐀-䶿一-鿿豈-﫿぀-ヿ]$/u

/**
 * 纯 CJK 查询的 FTS5 预筛表达式：单字 OR，绝不会漏掉包含整串关键词的笔记；
 * 含拉丁/数字/符号时返回 null，走转义 LIKE 全表（避免 FTS 整词切分漏掉词中子串）。
 * 精确语义始终由外层转义 LIKE 复核保证。
 */
export function buildNoteFtsMatch(kw: string, maxTerms = 32): string | null {
  const chars = [...kw]
  if (!chars.length || !chars.every((ch) => CJK_LETTER_RE.test(ch))) return null
  const terms = [...new Set(chars)].slice(0, maxTerms)
  return terms.map((ch) => `"${ch.replace(/"/g, '""')}"`).join(' OR ')
}

interface NoteRow {
  id: string
  title: string
  content: string
  tags: string
  pinned: number
  created_at: number
  updated_at: number
}

export function rowToNote(row: NoteRow): Note {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    tags: row.tags ? row.tags.split(',').map((s) => s.trim()).filter(Boolean) : [],
    pinned: row.pinned === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

export function tagsToStr(tags: string[] | undefined): string {
  if (!tags) return ''
  return tags.map((t) => t.trim()).filter(Boolean).join(',')
}

export const noteRepo = {
  /** 列表：置顶在前，其余按更新时间倒序 */
  list(): Note[] {
    const rows = dbService
      .getHandle()
      .prepare('SELECT * FROM notes ORDER BY pinned DESC, updated_at DESC')
      .all() as NoteRow[]
    return rows.map(rowToNote)
  },

  get(id: string): Note | null {
    const row = dbService
      .getHandle()
      .prepare('SELECT * FROM notes WHERE id=?')
      .get(id) as NoteRow | undefined
    return row ? rowToNote(row) : null
  },

  create(input: { title?: string; content?: string; tags?: string[] }): Note {
    const id = randomUUID()
    const now = Date.now()
    dbService
      .getHandle()
      .prepare(
        `INSERT INTO notes (id, title, content, tags, pinned, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        id,
        input.title ?? '',
        input.content ?? '',
        tagsToStr(input.tags),
        now,
        now
      )
    return mustGet(() => this.get(id), '笔记')
  },

  update(
    id: string,
    patch: Partial<Pick<Note, 'title' | 'content' | 'pinned'>> & {
      tags?: string[]
      expectedUpdatedAt?: number
    }
  ): NoteUpdateResult {
    const existing = this.get(id)
    if (!existing) return null
    // 乐观并发：他处（如另一窗口/合并服务）已改过这条笔记时不覆写，交由界面提示重新加载
    if (patch.expectedUpdatedAt !== undefined && existing.updatedAt !== patch.expectedUpdatedAt) {
      return {
        ok: false,
        error: '这条笔记已在其他位置更新，请重新加载',
        ipcCode: IPC_NOTE_CONFLICT
      }
    }
    const title = patch.title !== undefined ? patch.title : existing.title
    const content = patch.content !== undefined ? patch.content : existing.content
    const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned ? 1 : 0
    const tags = patch.tags !== undefined ? tagsToStr(patch.tags) : tagsToStr(existing.tags)
    dbService
      .getHandle()
      .prepare(
        `UPDATE notes SET title=?, content=?, tags=?, pinned=?, updated_at=? WHERE id=?`
      )
      .run(title, content, tags, pinned, Date.now(), id)
    return this.get(id)
  },

  delete(id: string): void {
    dbService.getHandle().prepare('DELETE FROM notes WHERE id=?').run(id)
  },

  /** 全文搜索：标题 / 内容 / 标签任意匹配；% 与 _ 按字面处理，纯中文走 FTS5 预筛 */
  search(keyword: string): Note[] {
    const kw = keyword.trim()
    if (!kw) return this.list()
    const like = `%${escapeLike(kw)}%`
    const db = dbService.getHandle()
    const where = `title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\'`
    const ftsMatch = buildNoteFtsMatch(kw)
    if (ftsMatch) {
      try {
        // FTS5 只做候选预筛，命中集仍由转义 LIKE 精确复核
        const rows = db
          .prepare(
            `SELECT * FROM notes
             WHERE rowid IN (SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?)
               AND (${where})
             ORDER BY pinned DESC, updated_at DESC`
          )
          .all(ftsMatch, like, like, like) as NoteRow[]
        return rows.map(rowToNote)
      } catch {
        // 旧库尚未建 notes_fts 时退回转义 LIKE 全表，不报错
      }
    }
    const rows = db
      .prepare(
        `SELECT * FROM notes WHERE ${where} ORDER BY pinned DESC, updated_at DESC`
      )
      .all(like, like, like) as NoteRow[]
    return rows.map(rowToNote)
  }
}

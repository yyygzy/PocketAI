// 笔记搜索与写入：真 sqlite(:memory:) 跑真 SQL
//
// 覆盖 note.repo.ts 本轮改动：
//   · LIKE 通配符 % / _ / \ 按字面匹配（改前 `%` 会匹配任意串、`_` 匹配任意单字）
//   · 纯中文走 notes_fts（FTS5 unicode61 + cjk_spaced 单字展开）预筛、转义 LIKE 复核
//   · 触发器随增删改同步 notes_fts；旧库没有 notes_fts 时退回转义 LIKE 不报错
//   · update 的 expectedUpdatedAt 乐观并发：不一致返回 IPC_NOTE_CONFLICT 且不覆写
import { describe, it, expect, vi, beforeEach } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { cjkSpacedText } from '../src/main/knowledge/fts-query'
import { IPC_NOTE_CONFLICT } from '../src/shared/schemas/notes'

const mocks = vi.hoisted(() => ({
  db: null as unknown as Database.Database
}))

vi.mock('../src/main/db/database', () => ({
  dbService: { getHandle: () => mocks.db }
}))
vi.mock('../src/main/db/must-get', () => ({
  mustGet: (fn: () => unknown) => fn()
}))

import { noteRepo } from '../src/main/db/repositories/note.repo'

const NOTES_DDL = `
  CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '',
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`

/** 与 database.ts 迁移 v106 同一份 DDL */
const NOTES_FTS_DDL = `
  CREATE VIRTUAL TABLE notes_fts USING fts5(body, tokenize='unicode61');
  CREATE TRIGGER notes_fts_ai AFTER INSERT ON notes BEGIN
    INSERT INTO notes_fts(rowid, body)
      VALUES (new.rowid, cjk_spaced(new.title || ' ' || new.content || ' ' || new.tags));
  END;
  CREATE TRIGGER notes_fts_ad AFTER DELETE ON notes BEGIN
    DELETE FROM notes_fts WHERE rowid = old.rowid;
  END;
  CREATE TRIGGER notes_fts_au AFTER UPDATE OF title, content, tags ON notes BEGIN
    DELETE FROM notes_fts WHERE rowid = old.rowid;
    INSERT INTO notes_fts(rowid, body)
      VALUES (new.rowid, cjk_spaced(new.title || ' ' || new.content || ' ' || new.tags));
  END;
`

beforeEach(() => {
  mocks.db = new Database(':memory:')
  mocks.db.function('cjk_spaced', { deterministic: true }, (text: string) => cjkSpacedText(text))
  mocks.db.exec(NOTES_DDL)
  mocks.db.exec(NOTES_FTS_DDL)
})

const ids = (keyword: string): string[] => noteRepo.search(keyword).map((n) => n.id)

describe('笔记搜索：转义 LIKE + FTS5 预筛', () => {
  it('% 按字面匹配（改前 `%` 是通配符，会把不含 % 的笔记也搜出来）', () => {
    const a = noteRepo.create({ title: '进度', content: '完成度 100% 了' })
    noteRepo.create({ title: '进度', content: '完成度 100 了' })
    expect(ids('100%')).toEqual([a.id])
  })

  it('_ 按字面匹配（改前 `_` 匹配任意单字）', () => {
    const a = noteRepo.create({ title: 'x_y', content: '' })
    noteRepo.create({ title: 'xAy', content: '' })
    expect(ids('x_y')).toEqual([a.id])
  })

  it('反斜杠本身按字面匹配', () => {
    const a = noteRepo.create({ title: '路径', content: 'C:\\temp\\a' })
    noteRepo.create({ title: '路径', content: 'C:temp' })
    expect(ids('C:\\temp')).toEqual([a.id])
  })

  it('纯中文子串：走 notes_fts 预筛后仍由 LIKE 精确复核', () => {
    const a = noteRepo.create({ title: '学习', content: '长期记忆法的要点' })
    noteRepo.create({ title: '学习', content: '长期笔记' })
    expect(ids('记忆')).toEqual([a.id])
    expect(ids('记忆法')).toEqual([a.id])
  })

  it('拉丁字母词中子串仍能命中（非纯 CJK 走 LIKE 全表）', () => {
    const a = noteRepo.create({ title: 'notes', content: 'about notes' })
    expect(ids('ote')).toEqual([a.id])
  })

  it('更新/删除后 notes_fts 触发器同步：旧词搜不到、新词搜得到', () => {
    const a = noteRepo.create({ title: '初稿', content: '苹果' })
    expect(ids('苹果')).toEqual([a.id])
    noteRepo.update(a.id, { content: '香蕉' })
    expect(ids('苹果')).toEqual([])
    expect(ids('香蕉')).toEqual([a.id])
    noteRepo.delete(a.id)
    expect(ids('香蕉')).toEqual([])
  })

  it('旧库没有 notes_fts 时退回转义 LIKE，不报错', () => {
    mocks.db.exec('DROP TRIGGER notes_fts_ai; DROP TRIGGER notes_fts_ad; DROP TRIGGER notes_fts_au; DROP TABLE notes_fts;')
    const a = noteRepo.create({ title: '中文', content: '没有 FTS 也要能搜' })
    expect(ids('没有')).toEqual([a.id])
  })
})

describe('笔记写入：expectedUpdatedAt 乐观并发', () => {
  it('expectedUpdatedAt 与库里一致 ⇒ 正常更新', () => {
    const a = noteRepo.create({ title: '标题', content: '正文' })
    const res = noteRepo.update(a.id, { content: '新正文', expectedUpdatedAt: a.updatedAt })
    expect(res && !('ok' in res) ? res.content : null).toBe('新正文')
  })

  it('expectedUpdatedAt 与库里不一致 ⇒ 返回 IPC_NOTE_CONFLICT 且不覆写', () => {
    const a = noteRepo.create({ title: '标题', content: '正文' })
    const res = noteRepo.update(a.id, { content: '别处的旧副本', expectedUpdatedAt: a.updatedAt - 1 })
    expect(res).toMatchObject({ ok: false, ipcCode: IPC_NOTE_CONFLICT })
    expect(noteRepo.get(a.id)?.content).toBe('正文')
  })

  it('笔记不存在 ⇒ 返回 null（与冲突形状可区分）', () => {
    expect(noteRepo.update('missing', { content: 'x' })).toBeNull()
  })
})

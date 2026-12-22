// 真库：连接级 PRAGMA 显式声明（审计 5 P2）
//
// 钉住的语义：
//  · WAL 模式照旧；
//  · synchronous 显式声明为 NORMAL（值 1），不再依赖 SQLite 默认 FULL 的隐式行为；
//  · foreign_keys 保持 ON。
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-pragma'
  return { dir, db: dir + sep + 'app.db' }
})

vi.mock('../src/main/portable', () => ({ DATA_DIR: P.dir, DB_PATH: P.db }))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { dbService } from '../src/main/db/database'

describe('DB 连接 PRAGMA（真库）', () => {
  beforeAll(() => {
    fs.rmSync(P.dir, { recursive: true, force: true })
    dbService.open()
    dbService.runMigrations()
  })

  afterAll(() => {
    try {
      dbService.close()
    } catch {
      /* ignore */
    }
    fs.rmSync(P.dir, { recursive: true, force: true })
  })

  it('synchronous 显式为 NORMAL（1），journal_mode 仍是 WAL，外键约束开启', () => {
    const db = dbService.getHandle()
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(db.pragma('synchronous', { simple: true })).toBe(1)
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
  })

  it('v104 部分索引就位：冷 blob 活引用查询走覆盖索引，不再全表扫 agent_traces', () => {
    const db = dbService.getHandle()
    const idx = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_agent_traces_cold_ref'")
      .get() as { name: string } | undefined
    expect(idx?.name).toBe('idx_agent_traces_cold_ref')

    // 与 agent-trace.repo.ts listLiveColdRefs 的 SQL 保持一致
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT DISTINCT t.cold_ref AS ref
         FROM agent_traces t
         JOIN messages m ON m.id = t.message_id
         WHERE t.cold_ref IS NOT NULL AND t.message_id IS NOT NULL`
      )
      .all() as Array<{ detail: string }>
    const details = plan.map((p) => p.detail)
    expect(details.some((d) => d.includes('idx_agent_traces_cold_ref'))).toBe(true)
    // 不允许退回无索引的全表扫
    expect(details.some((d) => /^SCAN (agent_traces|t)$/.test(d.trim()))).toBe(false)
  })

  it('v105：消息离开 done 状态后 FTS 同步清理，回到 done 再恢复', () => {
    const db = dbService.getHandle()
    db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?,?,?,?)').run(
      'c-fts',
      'fts 状态同步',
      1,
      1
    )
    db.prepare(
      'INSERT INTO messages (id, conversation_id, role, content, status, created_at) VALUES (?,?,?,?,?,?)'
    ).run('m-fts', 'c-fts', 'assistant', '流式完成后的内容', 'done', 1)
    const ftsRows = () =>
      (db.prepare('SELECT COUNT(*) AS n FROM messages_fts WHERE message_id = ?').get('m-fts') as { n: number }).n

    expect(ftsRows()).toBe(1)

    db.prepare('UPDATE messages SET status = ? WHERE id = ?').run('error', 'm-fts')
    expect(ftsRows()).toBe(0)

    db.prepare('UPDATE messages SET content = ?, status = ? WHERE id = ?').run('重新生成的内容', 'done', 'm-fts')
    expect(ftsRows()).toBe(1)
    const row = db.prepare('SELECT content FROM messages_fts WHERE message_id = ?').get('m-fts') as { content: string }
    expect(row.content).toBe('重新生成的内容')
  })
})

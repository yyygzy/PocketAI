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
})

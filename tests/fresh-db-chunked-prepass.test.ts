// 全新空库首启回归（f0251fc 引入，2026-12-03 真机探针发现）：
//
// boot 阶段 1（tryOpenDbNoPassword）在 runMigrations() **之前**先跑分块预迁移：
// hasPendingChunkedMigrations() → runChunkedMigrationsWithProgress()。
// 分块迁移（v18/v79/v84）全部以 kb_chunks 表为前提，而 kb_chunks 是迁移 v3 建的——
// 全新空库预跑会跳过 v3 直接执行 v18 的 `CREATE TRIGGER ... AFTER INSERT ON kb_chunks`，
// SQLite 报 "no such table: main.kb_chunks"，boot 落进 catch 弹「数据库损坏」并 exit(1)。
// 老库 v3 早已应用所以从未暴露；只有首装首启（默认 none 模式）当场炸。
//
// 修复：hasPendingChunkedMigrations 在 kb_chunks 不存在时返回 false，
// 让 runMigrations 从 v1 顺序应用（分块迁移在其内部到点照跑，0 行回填瞬时完成）。
// 本测试按 boot 的真实调用序列复现（@vitest-environment node）
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-fresh-db-chunked-prepass'
  return { dir, db: dir + sep + 'app.db' }
})

vi.mock('../src/main/portable', () => ({ DATA_DIR: P.dir, DB_PATH: P.db }))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { dbService } from '../src/main/db/database'

function db() {
  return dbService.getHandle()
}

function appliedVersions(): Set<number> {
  return new Set(
    (db().prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map(
      (r) => r.version
    )
  )
}

beforeAll(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.dir, { recursive: true })
})

afterAll(() => {
  try {
    dbService.close()
  } catch {
    /* 已关则忽略 */
  }
  fs.rmSync(P.dir, { recursive: true, force: true })
})

describe('全新空库首启：分块预迁移不得越过基础 schema（f0251fc 回归）', () => {
  it('kb_chunks 尚不存在时 hasPendingChunkedMigrations 返回 false（修复前这里返回 true 并炸 v18）', () => {
    dbService.open()
    expect(
      db()
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='kb_chunks'"
        )
        .get()
    ).toBeUndefined()
    expect(dbService.hasPendingChunkedMigrations()).toBe(false)
  })

  it('boot 序列复现：open → 预迁移判定 → runMigrations → 全链迁移应用、kb_chunks 存在、判定义回到 false', () => {
    // 修复后 boot 阶段 1 的实际走向：预迁移跳过，runMigrations 从 v1 顺序应用
    dbService.runMigrations()
    const applied = appliedVersions()
    // v3（kb_chunks）与三个分块迁移都必须在真库上应用成功
    expect(applied.has(3)).toBe(true)
    expect(applied.has(18)).toBe(true)
    expect(applied.has(79)).toBe(true)
    expect(applied.has(84)).toBe(true)
    expect(dbService.getHandle().prepare('SELECT COUNT(*) AS n FROM kb_chunks').get()).toEqual({ n: 0 })
    expect(dbService.hasPendingChunkedMigrations()).toBe(false)
  })

  it('老库语义不变：kb_chunks 已存在且有未应用分块迁移 ⇒ 仍返回 true（进度窗路径不误伤）', () => {
    // 造一个「老库 + 分块迁移待补」的状态：退掉 v18 的版本行（kb_chunks/v3 仍在）
    db().prepare('DELETE FROM schema_migrations WHERE version = 18').run()
    expect(dbService.hasPendingChunkedMigrations()).toBe(true)
  })
})

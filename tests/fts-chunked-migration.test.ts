// @vitest-environment node
// U-12④：FTS 大表回填分块迁移——真库 + 真 runMigrations()
//
// v18 / v79 / v84 三条大回填从「INSERT...SELECT 整表一个事务」改为「每批 500 行独立
// 事务 + app_config 断点」。这里用真库验证四件事：
//   ① 全新库跑完全部迁移：回填行数、rowid 映射（v84 语义）、断点清理、FTS 可检索；
//   ② 断点续跑：伪造「84 中断在半途」，重跑只补剩余部分且最终状态与一次跑完完全一致；
//   ③ 从头重来的清理语义：断点为 0 时 reset 清掉残留，不产生重复行；
//   ④ 触发器同步语义保持不变：chunk 插入/删除后两张 FTS 表同步增删。
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-fts-chunked'
  return { dir, db: dir + sep + 'app.db', data: dir + sep + 'data' }
})

vi.mock('../src/main/portable', () => ({
  DATA_DIR: P.data,
  DB_PATH: P.db
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { dbService, type DbMigrationProgress } from '../src/main/db/database'

function db() {
  return dbService.getHandle()
}

function seedKb(nChunks: number): void {
  const d = db()
  d.exec('DELETE FROM kb_chunks; DELETE FROM kb_documents; DELETE FROM knowledge_bases;')
  d.prepare(
    "INSERT INTO knowledge_bases (id, name, chunk_size, chunk_overlap, top_k, top_n, created_at) VALUES ('kb1', '测试库', 800, 200, 20, 5, strftime('%s','now') * 1000)"
  ).run()
  d.prepare(
    "INSERT INTO kb_documents (id, kb_id, status, created_at) VALUES ('doc1', 'kb1', 'ready', strftime('%s','now') * 1000)"
  ).run()
  const stmt = d.prepare(
    'INSERT INTO kb_chunks (id, doc_id, kb_id, sequence, content, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
  const tx = d.transaction(() => {
    for (let i = 0; i < nChunks; i++) {
      // 短中文（触发 cjk_spaced 路径）+ 英文词（trigram 路径）混排
      stmt.run(`chunk-${String(i).padStart(5, '0')}`, 'doc1', 'kb1', i, `段落${i} alpha${i} 内容文本`, Date.now())
    }
  })
  tx()
}

function appliedVersions(): number[] {
  return (db().prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>).map(
    (r) => r.version
  )
}

function resumeKeys(): string[] {
  return (
    db()
      .prepare("SELECT key FROM app_config WHERE key LIKE 'migration_resume:%'")
      .all() as Array<{ key: string }>
  ).map((r) => r.key)
}

function ftsCounts(): { trigram: number; short: number } {
  const d = db()
  return {
    trigram: (d.prepare('SELECT COUNT(*) AS n FROM kb_chunks_fts').get() as { n: number }).n,
    short: (d.prepare('SELECT COUNT(*) AS n FROM kb_chunks_fts_short').get() as { n: number }).n
  }
}

describe('U-12④ FTS 回填分块迁移（真库）', () => {
  beforeAll(() => {
    fs.rmSync(P.dir, { recursive: true, force: true })
    fs.mkdirSync(P.data, { recursive: true })
    dbService.open()
    dbService.runMigrations()
  })

  afterAll(() => {
    try {
      dbService.close()
    } catch {
      /* 已关则忽略 */
    }
    fs.rmSync(P.dir, { recursive: true, force: true })
  })

  it('① 全新库（含 1200 chunk，跨 3 个批次）跑完全部迁移：回填满、rowid 对齐、断点清空', () => {
    seedKb(1200)
    // 回填分块迁移支持「先播种、再补跑」：把三条大回填退回未应用状态重跑
    db().exec('DELETE FROM schema_migrations WHERE version IN (18, 79, 84)')
    dbService.runMigrations()

    expect(appliedVersions()).toContain(18)
    expect(appliedVersions()).toContain(79)
    expect(appliedVersions()).toContain(84)
    expect(ftsCounts()).toEqual({ trigram: 1200, short: 1200 })
    expect(resumeKeys()).toEqual([])
    // v84 语义：FTS 行 rowid = 源 chunk rowid（按 rowid 删除的触发器依赖这个映射）
    const src = db().prepare("SELECT rowid FROM kb_chunks WHERE id = 'chunk-00600'").get() as { rowid: number }
    const tgt = db()
      .prepare("SELECT rowid FROM kb_chunks_fts WHERE chunk_id = 'chunk-00600'")
      .get() as { rowid: number }
    expect(tgt.rowid).toBe(src.rowid)
  })

  it('② FTS 可检索：trigram 命中英文词，short 表命中短中文', () => {
    const trigramHit = db()
      .prepare("SELECT chunk_id FROM kb_chunks_fts WHERE kb_chunks_fts MATCH ? LIMIT 1")
      .get('alpha1199') as { chunk_id: string } | undefined
    expect(trigramHit?.chunk_id).toBe('chunk-01199')

    const shortHit = db()
      .prepare(
        "SELECT chunk_id FROM kb_chunks_fts_short WHERE kb_chunks_fts_short MATCH ? LIMIT 1"
      )
      .get('"段 落"') as { chunk_id: string } | undefined
    // cjk_spaced 单字展开 + 相邻短语 MATCH：应命中其中一段
    expect(shortHit?.chunk_id).toMatch(/^chunk-\d{5}$/)
  })

  it('③ 断点续跑：伪造 84 中断在半途，重跑只补剩余且终态与完整重灌一致', () => {
    seedKb(1200)
    db().exec('DELETE FROM schema_migrations WHERE version = 84')
    // 伪造中断：真实中断形态是「两表都停在断点处」——前 600 个源 rowid 已重灌、
    // 断点写在第 600 行，其余未处理（断点与批次同事务，不会出现两表错位）
    const mid = db().prepare(
      'SELECT rowid FROM kb_chunks WHERE id = ?'
    ).get('chunk-00599') as { rowid: number }
    db().prepare('DELETE FROM kb_chunks_fts WHERE rowid > ?').run(mid.rowid)
    db().prepare('DELETE FROM kb_chunks_fts_short WHERE rowid > ?').run(mid.rowid)
    db()
      .prepare(
        'INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES (?, ?, ?)'
      )
      .run('migration_resume:84', String(mid.rowid), Date.now())

    dbService.runMigrations()

    expect(appliedVersions()).toContain(84)
    expect(ftsCounts()).toEqual({ trigram: 1200, short: 1200 })
    expect(resumeKeys()).toEqual([])
    // 续跑没有重复行：每个 chunk_id 在两表里恰好各一行
    const dupTrigram = (
      db()
        .prepare('SELECT COUNT(*) AS n FROM (SELECT chunk_id FROM kb_chunks_fts GROUP BY chunk_id HAVING COUNT(*) > 1)')
        .get() as { n: number }
    ).n
    const dupShort = (
      db()
        .prepare('SELECT COUNT(*) AS n FROM (SELECT chunk_id FROM kb_chunks_fts_short GROUP BY chunk_id HAVING COUNT(*) > 1)')
        .get() as { n: number }
    ).n
    expect(dupTrigram).toBe(0)
    expect(dupShort).toBe(0)
  })

  it('④ 断点为 0 的重跑：reset 清残留，不产生重复行', () => {
    seedKb(1100)
    db().exec('DELETE FROM schema_migrations WHERE version = 79')
    // 伪造「回填写了一半、断点还没来得及写」：表里有部分行 + 断点缺失
    db()
      .prepare(
        'INSERT INTO kb_chunks_fts_short(content, doc_id, kb_id, chunk_id) SELECT cjk_spaced(content), doc_id, kb_id, id FROM kb_chunks WHERE rowid <= 300'
      )
      .run()
    dbService.runMigrations()

    expect(appliedVersions()).toContain(79)
    expect(ftsCounts().short).toBe(1100)
    const dup = (
      db()
        .prepare('SELECT COUNT(*) AS n FROM (SELECT chunk_id FROM kb_chunks_fts_short GROUP BY chunk_id HAVING COUNT(*) > 1)')
        .get() as { n: number }
    ).n
    expect(dup).toBe(0)
    expect(resumeKeys()).toEqual([])
  })

  it('⑤ 触发器同步语义保持：插入/删除 chunk 两张 FTS 表同步增删（rowid 映射删除）', () => {
    const before = ftsCounts()
    db().prepare(
      "INSERT INTO kb_chunks (id, doc_id, kb_id, sequence, content, created_at) VALUES ('chunk-new', 'doc1', 'kb1', 99999, '新增段落 newcontent', ?)"
    ).run(Date.now())
    const afterInsert = ftsCounts()
    expect(afterInsert.trigram).toBe(before.trigram + 1)
    expect(afterInsert.short).toBe(before.short + 1)

    const srcRowid = (db().prepare("SELECT rowid FROM kb_chunks WHERE id = 'chunk-new'").get() as { rowid: number }).rowid
    const ftsRowid = (db().prepare("SELECT rowid FROM kb_chunks_fts WHERE chunk_id = 'chunk-new'").get() as { rowid: number }).rowid
    expect(ftsRowid).toBe(srcRowid)

    db().prepare("DELETE FROM kb_chunks WHERE id = 'chunk-new'").run()
    expect(ftsCounts()).toEqual(before)
  })

  it('⑥ U-12④ boot 进度路径：分块迁移逐批上报 version/label/done/total，终态与同步路径一致', async () => {
    seedKb(1100)
    db().exec('DELETE FROM schema_migrations WHERE version IN (18, 79, 84)')
    expect(dbService.hasPendingChunkedMigrations()).toBe(true)

    const events: DbMigrationProgress[] = []
    await dbService.runChunkedMigrationsWithProgress((p) => events.push(p))

    // 三条回填各跨 3 批（500/批）⇒ 每版至少 3 条进度；逐版终值必须等于全量行数
    expect(new Set(events.map((e) => e.version))).toEqual(new Set([18, 79, 84]))
    for (const version of [18, 79, 84]) {
      const forVersion = events.filter((e) => e.version === version)
      expect(forVersion.length).toBeGreaterThanOrEqual(3)
      expect(forVersion.at(-1)!.done).toBe(1100)
    }
    expect(events.every((e) => e.total === 1100 && e.done > 0 && e.done <= e.total && e.label.length > 0)).toBe(true)
    expect(appliedVersions()).toEqual(expect.arrayContaining([18, 79, 84]))
    expect(resumeKeys()).toEqual([])
    expect(ftsCounts()).toEqual({ trigram: 1100, short: 1100 })
    expect(dbService.hasPendingChunkedMigrations()).toBe(false)
  })
})

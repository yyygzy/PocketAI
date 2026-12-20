// 检索日志真库往返：不 mock 数据库，临时 SQLite 文件走完写入→关库→重开→读出
//
// 钉四件事：
//  ① 落盘前脱敏：查询原文/假密钥/磁盘路径都不出现在磁盘字节里，只留指纹；
//  ② 跨重启仍可读，且按 kbId 过滤、limit 截断口径正确；
//  ③ 全局环形裁剪生效（最多 KEEP_RETRIEVAL_LOGS 条，留最新丢最旧）；
//  ④ 按库清空只删涉及该库的记录，全部清空才清干净。
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-kb-retrieval-log-db'
  return { dir, db: dir + sep + 'app.db', ext: dir + sep + 'ext' }
})

vi.mock('../src/main/portable', () => ({
  DATA_DIR: P.dir,
  DB_PATH: P.db,
  MCP_EXTENSIONS_DIR: P.ext,
  isPortable: () => false,
  portableDataDir: () => P.dir
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { dbService } from '../src/main/db/database'
import { kbRetrievalLogRepo } from '../src/main/db/repositories/kb-retrieval-log.repo'
import { recordRetrievalLog, queryDigest, setRetrievalLogSink } from '../src/main/knowledge/retrieval-log'
import { KEEP_RETRIEVAL_LOGS } from '../src/shared/types'

const FAKE_KEY = 'sk-abcdefghijklmnop1234567890'
const RAW_QUERY = '我的退款政策原始问题-不该落盘'

beforeAll(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.dir, { recursive: true })
  // 生产里这行在 registerKnowledgeHandlers 里接；单测直接接真 repo
  setRetrievalLogSink((evt) => kbRetrievalLogRepo.append(evt))
})

afterAll(() => {
  setRetrievalLogSink(null)
  try {
    dbService.close()
  } catch {
    /* 已关则忽略 */
  }
  fs.rmSync(P.dir, { recursive: true, force: true })
})

describe('检索日志真库往返', () => {
  it('查询原文/密钥/路径先脱敏摘要再落盘；关库重开仍读得到', () => {
    dbService.open()
    dbService.runMigrations()

    recordRetrievalLog({
      source: 'chat',
      kbIds: ['kb-real-1'],
      query: `${RAW_QUERY} ${FAKE_KEY}`,
      ok: true,
      durationMs: 37.6,
      chunkCount: 3,
      topScore: 0.812,
      degradations: [
        {
          stage: 'vector',
          kbId: 'kb-real-1',
          reason: `向量失败 ${FAKE_KEY} at C:\\Users\\alice\\secret.md`
        }
      ],
      error: null
    })

    dbService.getHandle().pragma('wal_checkpoint(TRUNCATE)')
    const raw = fs.readFileSync(P.db).toString('latin1')
    expect(raw).toContain('kb-real-1') // 反向确认：行确实在这个文件里
    expect(raw).toContain(queryDigest(`${RAW_QUERY} ${FAKE_KEY}`))
    expect(raw).not.toContain('退款政策原始问题')
    expect(raw).not.toContain(FAKE_KEY)
    expect(raw).not.toContain('C:\\Users')

    dbService.close()
    dbService.open()
    dbService.runMigrations()

    const rows = kbRetrievalLogRepo.list('kb-real-1', 10)
    expect(rows).toHaveLength(1)
    const rec = rows[0]!
    expect(rec.source).toBe('chat')
    expect(rec.kbIds).toEqual(['kb-real-1'])
    expect(rec.queryDigest).toBe(queryDigest(`${RAW_QUERY} ${FAKE_KEY}`))
    expect(rec.queryChars).toBe(`${RAW_QUERY} ${FAKE_KEY}`.length)
    expect(rec.ok).toBe(true)
    expect(rec.durationMs).toBe(38)
    expect(rec.chunkCount).toBe(3)
    expect(rec.topScore).toBeCloseTo(0.812)
    expect(rec.degradedCount).toBe(1)
    expect(rec.degradations[0]!.reason).not.toContain(FAKE_KEY)
    expect(rec.degradations[0]!.reason).not.toContain('C:\\Users')
    expect(rec.error).toBeNull()
    expect(rec.createdAt).toBeGreaterThan(0)
  })

  it('失败记录：ok=false 且错误摘要脱敏截断', () => {
    dbService.open()
    dbService.runMigrations()
    recordRetrievalLog({
      source: 'agent',
      kbIds: ['kb-real-2'],
      query: 'q-fail',
      ok: false,
      durationMs: 5,
      chunkCount: 0,
      topScore: null,
      degradations: [],
      error: `provider 500 ${FAKE_KEY} /home/alice/kb.db`
    })
    const rec = kbRetrievalLogRepo.list('kb-real-2', 10)[0]!
    expect(rec.ok).toBe(false)
    expect(rec.topScore).toBeNull()
    expect(rec.error).not.toBeNull()
    expect(rec.error).not.toContain(FAKE_KEY)
    expect(rec.error).not.toContain('/home/alice')
    expect(rec.error).toContain('<path>')
  })

  it('按 kbId 过滤 + limit 截断；未知库返回空', () => {
    dbService.open()
    dbService.runMigrations()
    for (let i = 0; i < 3; i++) {
      recordRetrievalLog({
        source: 'chat',
        kbIds: ['kb-a', 'kb-shared'],
        query: `qa-${i}`,
        ok: true,
        durationMs: 1,
        chunkCount: 1,
        topScore: 0.5,
        degradations: [],
        error: null
      })
    }
    recordRetrievalLog({
      source: 'tool',
      kbIds: ['kb-b'],
      query: 'qb',
      ok: true,
      durationMs: 1,
      chunkCount: 1,
      topScore: 0.5,
      degradations: [],
      error: null
    })

    expect(kbRetrievalLogRepo.list('kb-a', 10)).toHaveLength(3)
    expect(kbRetrievalLogRepo.list('kb-shared', 10)).toHaveLength(3)
    expect(kbRetrievalLogRepo.list('kb-b', 10)).toHaveLength(1)
    expect(kbRetrievalLogRepo.list('kb-a', 2)).toHaveLength(2)
    expect(kbRetrievalLogRepo.list('kb-not-exist', 10)).toEqual([])
    // 非法 limit 回落默认条数而不是夹成 1 条
    expect(kbRetrievalLogRepo.list('kb-a', 0)).toHaveLength(3)
    expect(kbRetrievalLogRepo.list('kb-a', Number.NaN)).toHaveLength(3)
  })

  it('环形裁剪：最多保留 KEEP_RETRIEVAL_LOGS 条，留最新丢最旧', () => {
    dbService.open()
    dbService.runMigrations()
    kbRetrievalLogRepo.clear()
    for (let i = 0; i < KEEP_RETRIEVAL_LOGS + 5; i++) {
      recordRetrievalLog({
        source: 'debug',
        kbIds: ['kb-ring'],
        query: `ring-${i}`,
        ok: true,
        durationMs: 1,
        chunkCount: 0,
        topScore: null,
        degradations: [],
        error: null
      })
    }
    const all = kbRetrievalLogRepo.list(null, 1000)
    expect(all.length).toBeLessThanOrEqual(KEEP_RETRIEVAL_LOGS)
    const digests = all.map((r) => r.queryDigest)
    expect(digests).toContain(queryDigest(`ring-${KEEP_RETRIEVAL_LOGS + 4}`))
    expect(digests).not.toContain(queryDigest('ring-0'))
  })

  it('按库清空只删涉及该库的记录；全部清空才清干净', () => {
    dbService.open()
    dbService.runMigrations()
    kbRetrievalLogRepo.clear()
    recordRetrievalLog({
      source: 'chat',
      kbIds: ['kb-x'],
      query: 'x1',
      ok: true,
      durationMs: 1,
      chunkCount: 0,
      topScore: null,
      degradations: [],
      error: null
    })
    recordRetrievalLog({
      source: 'chat',
      kbIds: ['kb-x', 'kb-y'],
      query: 'xy',
      ok: true,
      durationMs: 1,
      chunkCount: 0,
      topScore: null,
      degradations: [],
      error: null
    })
    recordRetrievalLog({
      source: 'chat',
      kbIds: ['kb-y'],
      query: 'y1',
      ok: true,
      durationMs: 1,
      chunkCount: 0,
      topScore: null,
      degradations: [],
      error: null
    })

    expect(kbRetrievalLogRepo.clear('kb-x')).toBe(2)
    expect(kbRetrievalLogRepo.list('kb-x', 10)).toEqual([])
    // 反向对照：涉及 kb-x 的共享记录也被清掉，但只涉及 kb-y 的 y1 仍在
    expect(kbRetrievalLogRepo.list('kb-y', 10)).toHaveLength(1)
    expect(kbRetrievalLogRepo.clear()).toBe(1)
    expect(kbRetrievalLogRepo.list(null, 10)).toEqual([])
  })
})

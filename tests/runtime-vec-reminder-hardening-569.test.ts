// V4-Iter-569 加固回归：
// 1) node-runtime downloadPortableNode：下载/校验失败不再先删掉旧的可运行便携 Node（改为校验通过后才替换目录）；
// 2) kb-vec search：topK 为 NaN 时回落默认 10，不再把 NaN 绑进 `k = ?` 抛 datatype mismatch 被吞成 0 命中；
// 3) reminder.repo listHistoryPage：limit/offset 为 NaN 时回落 20/0，不再把 NaN 绑定进 LIMIT/OFFSET。
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { load as loadVec } from 'sqlite-vec'

const RUNTIME = vi.hoisted(
  () => (process.env.TEMP || '/tmp').replace(/\\/g, '/') + '/pocketai-iter569-' + Date.now() + '/runtime'
)

const h = vi.hoisted(() => ({
  reminderAll: vi.fn(),
  reminderAllParams: [] as unknown[][],
  safeFetch: vi.fn()
}))

const realDb = new Database(':memory:')
loadVec(realDb)

vi.mock('../src/main/db/database', () => ({
  dbService: {
    isVecEnabled: () => true,
    getHandle: () =>
      new Proxy(realDb, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql: string) => {
              if (sql.includes('FROM reminders')) {
                return {
                  all: (...params: unknown[]) => {
                    h.reminderAllParams.push(params)
                    return h.reminderAll(...params)
                  },
                  get: () => undefined,
                  run: () => ({ changes: 1 })
                }
              }
              return target.prepare(sql)
            }
          }
          const v = Reflect.get(target, prop)
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
        }
      })
  }
}))
vi.mock('../src/main/portable', () => ({ RUNTIME_DIR: RUNTIME }))
vi.mock('../src/main/net/safe-fetch', () => ({ safeFetch: h.safeFetch }))
vi.mock('../src/main/hash-file', () => ({ sha256File: vi.fn() }))
vi.mock('../src/main/python-runtime', () => ({ extractTarGz: vi.fn() }))

import { downloadPortableNode } from '../src/main/node-runtime'
import { kbVecRepo } from '../src/main/db/repositories/kb-vec.repo'
import { reminderRepo } from '../src/main/db/repositories/reminder.repo'

afterAll(() => {
  try {
    fs.rmSync(path.dirname(RUNTIME), { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

describe('downloadPortableNode 下载失败保留旧便携 Node', () => {
  const dir = path.join(RUNTIME, `node-${process.platform}-${process.arch}`)
  const tmpArchive = path.join(
    RUNTIME,
    process.platform === 'win32' ? 'node-runtime-download.zip' : 'node-runtime-download.tar.gz'
  )

  it('三次下载失败后：旧目录与旧 node.exe 原样保留，临时包不残留', async () => {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'node.exe'), 'old-runtime')
    h.safeFetch.mockReset()
    h.safeFetch.mockRejectedValue(new Error('offline'))
    vi.useFakeTimers()
    try {
      const p = downloadPortableNode().catch((e) => e)
      await vi.advanceTimersByTimeAsync(10_000)
      const err = await p
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toContain('便携 Node 下载失败')
      expect(h.safeFetch).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
    expect(fs.readFileSync(path.join(dir, 'node.exe'), 'utf8')).toBe('old-runtime')
    expect(fs.existsSync(tmpArchive)).toBe(false)
  })
})

describe('kbVecRepo.search topK 非有限数兜底', () => {
  it('topK=NaN 不再抛 datatype mismatch，按默认 10 正常返回命中', () => {
    realDb.exec(`
      CREATE TABLE IF NOT EXISTS kb_documents (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS kb_chunks (id TEXT PRIMARY KEY, doc_id TEXT, kb_id TEXT, sequence INTEGER, content TEXT);
    `)
    realDb.prepare('INSERT OR REPLACE INTO kb_documents (id, enabled) VALUES (?, 1)').run('d1')
    realDb
      .prepare('INSERT OR REPLACE INTO kb_chunks (id, doc_id, kb_id, sequence, content) VALUES (?,?,?,?,?)')
      .run('c1', 'd1', 'kb1', 0, '退款流程说明')
    kbVecRepo.insert('c1', new Float32Array([1, 0, 0]), 3)

    const hits = kbVecRepo.search(new Float32Array([1, 0, 0]), ['kb1'], 3, Number.NaN)
    expect(hits).toHaveLength(1)
    expect(hits[0]!.chunkId).toBe('c1')
    expect(Number.isFinite(hits[0]!.score)).toBe(true)
  })

  it('小数/0/越界 topK 仍按原口径夹逼', () => {
    expect(kbVecRepo.search(new Float32Array([1, 0, 0]), ['kb1'], 3, 2.9)).toHaveLength(1)
    expect(kbVecRepo.search(new Float32Array([1, 0, 0]), ['kb1'], 3, 0)).toHaveLength(1)
    expect(kbVecRepo.search(new Float32Array([1, 0, 0]), ['kb1'], 3, 99999)).toHaveLength(1)
  })
})

describe('reminderRepo.listHistoryPage 非有限数兜底', () => {
  beforeEach(() => {
    h.reminderAll.mockReset()
    h.reminderAll.mockImplementation(() => [])
    h.reminderAllParams.length = 0
  })

  it('limit/offset 为 NaN 时回落 20/0，绑定参数为 [21, 0]', () => {
    const page = reminderRepo.listHistoryPage({ limit: Number.NaN, offset: Number.NaN })
    expect(page.limit).toBe(20)
    expect(page.offset).toBe(0)
    expect(page.items).toEqual([])
    expect(page.hasMore).toBe(false)
    expect(h.reminderAllParams.at(-1)).toEqual([21, 0])
  })

  it('有限值夹逼保持原口径：999→200、0→1、offset -5→0、不传→20/0', () => {
    expect(reminderRepo.listHistoryPage({ limit: 999 }).limit).toBe(200)
    expect(reminderRepo.listHistoryPage({ limit: 0 }).limit).toBe(1)
    expect(reminderRepo.listHistoryPage({ offset: -5 }).offset).toBe(0)
    const d = reminderRepo.listHistoryPage({})
    expect(d.limit).toBe(20)
    expect(d.offset).toBe(0)
  })
})

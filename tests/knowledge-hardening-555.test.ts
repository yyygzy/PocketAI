// V4-Iter-555 加固回归：跨批同内容去重 / MMR 非有限分数与计数兜底
//
// 1. planFileIngest 共享 seenHash：分页多批调用时，上一批刚放行的内容在下一批不再被放行；
// 2. refreshFolderSource：跨 500 篇批次边界的同内容文件被当作重复跳过，不再建第二份文档；
// 3. mmrSelect：候选分数含 NaN 不再退化成只返回 1 条；count 取整、NaN 返回空；向量含 NaN 不吞候选。
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-hardening-555'
  return { dir, db: dir + sep + 'app.db', ext: dir + sep + 'ext', files: dir + sep + 'files' }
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

const H = vi.hoisted(() => ({
  enqueued: [] as Array<{ kbId: string; docId: string; kind: string }>
}))

vi.mock('../src/main/knowledge/index-queue', () => ({
  indexQueue: {
    enqueue: (t: { kbId: string; docId: string; kind: string }) => {
      H.enqueued.push(t)
      return { id: 'task' }
    },
    onTaskDone: () => () => {},
    isIdle: () => true,
    size: () => 0
  }
}))

import { dbService } from '../src/main/db/database'
import { kbRepo } from '../src/main/db/repositories/kb.repo'
import { kbDocRepo } from '../src/main/db/repositories/kb-doc.repo'
import { kbSourceRepo } from '../src/main/db/repositories/kb-source.repo'
import { planFileIngest } from '../src/main/knowledge/dedupe'
import { refreshFolderSource } from '../src/main/knowledge/folder-source'
import { KB_MAX_FILES_PER_IMPORT } from '../src/main/knowledge/folder-scan'
import { mmrSelect } from '../src/main/knowledge/mmr'
import type { RetrievedChunk } from '../src/shared/types'

const OLD = 1_700_000_000_000

function writeFile(name: string, content: string, mtimeMs: number): string {
  const p = path.join(P.files, name)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content, 'utf8')
  const t = new Date(mtimeMs)
  fs.utimesSync(p, t, t)
  return p
}

beforeAll(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.files, { recursive: true })
  dbService.open()
  dbService.runMigrations()
  kbRepo.save({
    id: 'kb1',
    name: 'kb1',
    embeddingProviderId: 'p1',
    embeddingModel: 'm1',
    chunkSize: 800,
    chunkOverlap: 200,
    topK: 10,
    topN: 5,
    minScore: 0
  })
})

afterAll(() => {
  dbService.close()
  fs.rmSync(P.dir, { recursive: true, force: true })
})

beforeEach(() => {
  H.enqueued.length = 0
  const db = dbService.getHandle()
  db.prepare('DELETE FROM kb_documents').run()
  db.prepare('DELETE FROM kb_sources').run()
})

describe('planFileIngest：跨批共享 seenHash', () => {
  it('同一内容分两批调用：第二批被当作重复跳过', async () => {
    const a = writeFile('unit/a.md', '同一份正文', OLD)
    const b = writeFile('unit/b.md', '同一份正文', OLD)
    const shared = new Set<string>()
    const p1 = await planFileIngest('kb1', [a], shared)
    expect(p1.accepted).toEqual([a])
    const p2 = await planFileIngest('kb1', [b], shared)
    expect(p2.accepted).toEqual([])
    expect(p2.skippedSameContent).toBe(1)
    // 不传共享集合时各自独立（保持原有单批语义）
    const p3 = await planFileIngest('kb1', [b])
    expect(p3.accepted).toEqual([b])
  })
})

describe('refreshFolderSource：跨 500 篇分页批次同内容去重', () => {
  it('第一批放行的内容在第二批再次出现时不建第二份文档', async () => {
    const dir = path.join(P.files, 'cross-batch')
    const total = KB_MAX_FILES_PER_IMPORT + 1
    for (let i = 0; i < total; i++) {
      // f0000 与 f0001 同内容（批内重复，第一批只放行 499 篇 ⇒ 预算还剩 1）；
      // f0500 落在第二批，内容仍与 f0000 相同 ⇒ 必须按跨批重复跳过
      const content = i === 0 || i === 1 || i === total - 1 ? 'DUP' : `doc ${i}`
      writeFile(`cross-batch/f${String(i).padStart(4, '0')}.md`, content, OLD + i)
    }
    const source = kbSourceRepo.upsert('kb1', dir, 0)

    const r = await refreshFolderSource(source)
    expect(r.added).toBe(KB_MAX_FILES_PER_IMPORT - 1)
    expect(r.skippedSameContent).toBe(2)
    expect(H.enqueued).toHaveLength(KB_MAX_FILES_PER_IMPORT - 1)
    // 第二批那个同内容文件没有建出第二份文档
    expect(kbDocRepo.findBySource('kb1', path.join(dir, 'f0500.md'))).toBeNull()
    expect(kbDocRepo.list('kb1')).toHaveLength(KB_MAX_FILES_PER_IMPORT - 1)
    // 没有截断 ⇒ 水位线推进
    expect(kbSourceRepo.get(source.id)!.lastScannedAt).toBeGreaterThan(0)
  }, 30_000)
})

function chunk(id: string, score: number): RetrievedChunk {
  return { chunkId: id, docId: `doc-${id}`, kbId: 'kb1', seq: 0, docTitle: '', content: `content-${id}`, score }
}

describe('mmrSelect：非有限分数 / 计数兜底', () => {
  it('候选分数含 NaN 时仍按 count 返回，不塌成 1 条', () => {
    const c = [chunk('a', Number.NaN), chunk('b', 0.8), chunk('c', 0.6), chunk('d', 0.4)]
    const picked = mmrSelect(c, new Map(), 3)
    expect(picked).toHaveLength(3)
    expect(new Set(picked.map((x) => x.chunkId)).size).toBe(3)
  })

  it('count 非整数向下取整；count 为 NaN 返回空', () => {
    const c = [chunk('a', 0.9), chunk('b', 0.8), chunk('c', 0.7)]
    expect(mmrSelect(c, new Map(), 2.7)).toHaveLength(2)
    expect(mmrSelect(c, new Map(), Number.NaN)).toEqual([])
  })

  it('向量分量含 NaN 时相似度按 0 计，候选不被整批吞掉', () => {
    const c = [chunk('a', 1), chunk('b', 0.9), chunk('c', 0.8)]
    const vecs = new Map<string, Float32Array>([
      ['a', new Float32Array([Number.NaN, 0])],
      ['b', new Float32Array([1, 0])],
      ['c', new Float32Array([0, 1])]
    ])
    const picked = mmrSelect(c, vecs, 2, 0.5)
    expect(picked.map((x) => x.chunkId)).toEqual(['a', 'b'])
  })
})

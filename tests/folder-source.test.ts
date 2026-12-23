// 文件夹来源增量刷新（folder-source.ts）：真临时库 + 真磁盘文件
// 覆盖：新增入队 / 修改重建 / 未变跳过 / 在途跳过 / 超过单轮上限分页与水位线 / 错误隔离
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-folder-source'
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
import {
  refreshFolderSource,
  refreshKbFolderSources,
  refreshAllFolderSources
} from '../src/main/knowledge/folder-source'
import { hashFile } from '../src/main/knowledge/sync-check'
import { KB_MAX_FILES_PER_IMPORT } from '../src/main/knowledge/folder-scan'

const OLD = 1_700_000_000_000

/** 写文件并把 mtime 固定到指定时刻（避免依赖真实时钟与文件系统精度） */
function writeFile(name: string, content: string, mtimeMs: number): string {
  const p = path.join(P.files, name)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content, 'utf8')
  const t = new Date(mtimeMs)
  fs.utimesSync(p, t, t)
  return p
}

function touch(p: string, mtimeMs: number): void {
  const t = new Date(mtimeMs)
  fs.utimesSync(p, t, t)
}

function makeKb(id: string, withEmbedding: boolean): void {
  kbRepo.save({
    id,
    name: id,
    embeddingProviderId: withEmbedding ? 'p1' : null,
    embeddingModel: withEmbedding ? 'm1' : null,
    chunkSize: 800,
    chunkOverlap: 200,
    topK: 10,
    topN: 5,
    minScore: 0
  })
}

beforeAll(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.files, { recursive: true })
  dbService.open()
  dbService.runMigrations()
  makeKb('kb1', true)
  makeKb('kb2', false)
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

describe('refreshFolderSource', () => {
  it('新增文件按 file 入队，水位线推进到扫描开始时刻；无改动再刷新不重复入队', async () => {
    const dir = path.join(P.files, 't1')
    writeFile('t1/a.md', '# a', OLD)
    const source = kbSourceRepo.upsert('kb1', dir, 0)

    const before = Date.now()
    const r = await refreshFolderSource(source)
    const after = Date.now()

    expect(r).toMatchObject({
      sourceId: source.id,
      path: dir,
      scanned: 1,
      changed: 1,
      added: 1,
      updated: 0,
      skippedSameSource: 0,
      skippedSameContent: 0
    })
    expect(H.enqueued).toEqual([{ kbId: 'kb1', docId: expect.any(String), kind: 'file' }])
    const doc = kbDocRepo.findBySource('kb1', path.join(dir, 'a.md'))!
    expect(doc.status).toBe('pending')

    const wm = kbSourceRepo.get(source.id)!.lastScannedAt!
    expect(wm).toBeGreaterThanOrEqual(before)
    expect(wm).toBeLessThanOrEqual(after)

    // 水位线之后没改动 ⇒ 扫描阶段就过滤掉，不重复入队
    H.enqueued.length = 0
    const r2 = await refreshFolderSource(kbSourceRepo.get(source.id)!)
    expect(r2).toMatchObject({ changed: 0, added: 0, updated: 0 })
    expect(H.enqueued).toEqual([])
  })

  it('已有文件内容被修改：按 reindex 重建，不会因为同路径被跳过', async () => {
    const dir = path.join(P.files, 't2')
    const file = writeFile('t2/a.md', 'v1 旧内容', OLD)
    const doc = kbDocRepo.insert({ kbId: 'kb1', source: file, sourceType: 'txt', title: file })
    kbDocRepo.setContentHash(doc.id, await hashFile(file))
    kbDocRepo.setStatus(doc.id, 'ready')
    const source = kbSourceRepo.upsert('kb1', dir, OLD + 1000)

    // 水位线之后内容变了
    fs.writeFileSync(file, 'v2 修改后的正文', 'utf8')
    touch(file, OLD + 5000)

    const r = await refreshFolderSource(source)
    expect(r).toMatchObject({ changed: 1, added: 0, updated: 1, skippedSameContent: 0 })
    expect(H.enqueued).toEqual([{ kbId: 'kb1', docId: doc.id, kind: 'reindex' }])
    expect(kbDocRepo.get(doc.id)!.status).toBe('pending')
  })

  it('已有文件只改了 mtime、内容未变：跳过且不重建', async () => {
    const dir = path.join(P.files, 't3')
    const file = writeFile('t3/a.md', '内容没变', OLD)
    const doc = kbDocRepo.insert({ kbId: 'kb1', source: file, sourceType: 'txt', title: file })
    kbDocRepo.setContentHash(doc.id, await hashFile(file))
    kbDocRepo.setStatus(doc.id, 'ready')
    const source = kbSourceRepo.upsert('kb1', dir, OLD + 1000)

    touch(file, OLD + 5000)

    const r = await refreshFolderSource(source)
    expect(r).toMatchObject({ changed: 1, added: 0, updated: 0, skippedSameContent: 1 })
    expect(H.enqueued).toEqual([])
    expect(kbDocRepo.get(doc.id)!.status).toBe('ready')
  })

  it('已有文档正在入库中（pending/parsing/indexing）：不重复排队', async () => {
    const dir = path.join(P.files, 't4')
    const file = writeFile('t4/a.md', '在途文档', OLD)
    const doc = kbDocRepo.insert({ kbId: 'kb1', source: file, sourceType: 'txt', title: file })
    kbDocRepo.setStatus(doc.id, 'parsing')
    const source = kbSourceRepo.upsert('kb1', dir, OLD + 1000)

    touch(file, OLD + 5000)

    const r = await refreshFolderSource(source)
    expect(r).toMatchObject({ changed: 1, added: 0, updated: 0, skippedSameSource: 1 })
    expect(H.enqueued).toEqual([])
  })

  it(`超过单轮上限 ${KB_MAX_FILES_PER_IMPORT} 篇时分页：截断不推进水位线，下一轮接着导入剩余文件`, async () => {
    const dir = path.join(P.files, 't5')
    const total = KB_MAX_FILES_PER_IMPORT + 1
    for (let i = 0; i < total; i++) {
      writeFile(`t5/f${String(i).padStart(4, '0')}.md`, `doc ${i}`, OLD + i)
    }
    const source = kbSourceRepo.upsert('kb1', dir, 0)

    const r1 = await refreshFolderSource(source)
    expect(r1.added).toBe(KB_MAX_FILES_PER_IMPORT)
    expect(H.enqueued).toHaveLength(KB_MAX_FILES_PER_IMPORT)
    // 有剩余文件 ⇒ 水位线保持不动，下一轮还能扫到排在后面的文件
    expect(kbSourceRepo.get(source.id)!.lastScannedAt).toBe(0)

    // 模拟前 500 篇还在入库中（pending）：下一轮跳过在途的，接着导入第 501 篇
    H.enqueued.length = 0
    const r2 = await refreshFolderSource(kbSourceRepo.get(source.id)!)
    expect(r2.added).toBe(1)
    expect(r2.updated).toBe(0)
    expect(r2.skippedSameSource).toBe(KB_MAX_FILES_PER_IMPORT)
    expect(H.enqueued).toHaveLength(1)
    // 已无剩余 ⇒ 水位线推进
    expect(kbSourceRepo.get(source.id)!.lastScannedAt).toBeGreaterThan(0)
  }, 30_000)

  it('知识库不存在 / 未配置 Embedding 时抛错', async () => {
    const source = kbSourceRepo.upsert('kb2', path.join(P.files, 't6'), 0)
    await expect(refreshFolderSource(source)).rejects.toThrow(/Embedding/)
    await expect(
      refreshFolderSource({ ...source, kbId: 'no-such-kb' })
    ).rejects.toThrow('知识库不存在')
  })
})

describe('refreshKbFolderSources / refreshAllFolderSources', () => {
  it('refreshKbFolderSources 可刷新指定来源；指定不存在的来源抛错', async () => {
    const dir = path.join(P.files, 't7')
    writeFile('t7/a.md', 'hello', OLD)
    const source = kbSourceRepo.upsert('kb1', dir, 0)

    const list = await refreshKbFolderSources('kb1', source.id)
    expect(list).toHaveLength(1)
    expect(list[0]!.added).toBe(1)
    await expect(refreshKbFolderSources('kb1', 'no-such-source')).rejects.toThrow(
      '文件夹来源不存在'
    )
  })

  it('refreshAllFolderSources 单条失败不影响其他来源，并汇总 added/updated', async () => {
    const goodDir = path.join(P.files, 't8-good')
    writeFile('t8-good/a.md', 'hello', OLD)
    kbSourceRepo.upsert('kb1', goodDir, 0)
    kbSourceRepo.upsert('kb1', path.join(P.files, 't8-missing'), 0)

    const r = await refreshAllFolderSources()
    expect(r).toMatchObject({ sources: 2, added: 1, updated: 0, failed: 1 })
    expect(H.enqueued).toHaveLength(1)
  })
})

describe('kbDocRepo.existingSources / existingHashes：超单批取值数分批查询', () => {
  it('850 个来源与指纹跨多批仍全部命中，未入库的不误报', () => {
    const db = dbService.getHandle()
    const sources: string[] = []
    const hashes: string[] = []
    const ids: string[] = []
    db.exec('BEGIN')
    try {
      for (let i = 0; i < 850; i++) {
        const source = path.join(P.files, 'bulk', `f${i}.md`)
        sources.push(source)
        hashes.push(`hash-${i}`)
        ids.push(kbDocRepo.insert({ kbId: 'kb1', source, sourceType: 'md' }).id)
      }
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    const upd = db.prepare('UPDATE kb_documents SET content_hash=? WHERE id=?')
    db.exec('BEGIN')
    try {
      ids.forEach((id, i) => upd.run(hashes[i]!, id))
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }

    const missingSource = path.join(P.files, 'bulk', 'missing.md')
    const found = kbDocRepo.existingSources('kb1', [...sources, missingSource])
    expect(found.size).toBe(850)
    for (const s of sources) expect(found.has(s)).toBe(true)
    expect(found.has(missingSource)).toBe(false)

    const foundHashes = kbDocRepo.existingHashes('kb1', [...hashes, 'hash-missing'])
    expect(foundHashes.size).toBe(850)
    expect(foundHashes.has('hash-missing')).toBe(false)
  })
})

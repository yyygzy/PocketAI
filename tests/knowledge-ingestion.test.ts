// 入库流水线编排测试：解析 → 分块 → 向量化 → 状态推进 → 存储，以及异常路径
// 通过 mock 三个 repo 与 embedding 模块（真实 chunker + 真实 parser 跑临时文件），
// 验证 IngestionService 的状态机、重新索引清理、错误不抛出而落库等关键行为。
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { KnowledgeBase, KbDocument } from '../src/shared/types'

// mock 共享状态（必须用 vi.hoisted，工厂不能引用普通顶层变量）
const mocks = vi.hoisted(() => ({
  kb: null as KnowledgeBase | null,
  doc: null as (KbDocument & { status: string; error: string | null }) | null,
  statuses: [] as string[],
  errors: [] as (string | null)[],
  deletedByDoc: [] as string[],
  inserted: [] as Array<{ docId: string; kbId: string; sequence: number; content: string; embedding: Float32Array }>,
  dimSet: [] as Array<{ id: string; dim: number }>,
  chunkCounts: [] as Array<{ id: string; n: number }>,
  embedCalls: [] as number[],
  embedError: null as Error | null,
  rawTexts: {} as Record<string, string>,
  oldChunkCount: 0,
  stageNo: 0,
  stages: {} as Record<string, Record<number, Float32Array>>,
  droppedStages: [] as string[],
  // 路线④深化：隐私开关（知识库 embedding 门禁）
  privacyOn: false,
  reset() {
    this.kb = null
    this.doc = null
    this.statuses = []
    this.errors = []
    this.deletedByDoc = []
    this.inserted = []
    this.dimSet = []
    this.chunkCounts = []
    this.embedCalls = []
    this.embedError = null
    this.rawTexts = {}
    this.oldChunkCount = 0
    this.stageNo = 0
    this.stages = {}
    this.droppedStages = []
    this.privacyOn = false
  }
}))

vi.mock('../src/main/db/repositories/kb.repo', () => ({
  kbRepo: {
    get: (id: string) => (mocks.kb && mocks.kb.id === id ? mocks.kb : null),
    setEmbeddingDim: (id: string, dim: number) => mocks.dimSet.push({ id, dim })
  }
}))
vi.mock('../src/main/db/repositories/kb-doc.repo', () => ({
  kbDocRepo: {
    get: () => mocks.doc,
    setStatus: (_id: string, status: string, error?: string) => {
      mocks.statuses.push(status)
      mocks.errors.push(error ?? null)
      if (mocks.doc) {
        mocks.doc.status = status as KbDocument['status']
        mocks.doc.error = error ?? null
      }
    },
    setChunkCount: (id: string, n: number) => mocks.chunkCounts.push({ id, n }),
    setContentHash: () => {},
    getRawText: (id: string) => mocks.rawTexts[id] ?? null,
    setRawText: (id: string, text: string) => {
      mocks.rawTexts[id] = text
    }
  }
}))
vi.mock('../src/main/db/repositories/kb-chunk.repo', () => ({
  kbChunkRepo: {
    countByDoc: () => mocks.oldChunkCount,
    deleteByDoc: (docId: string) => mocks.deletedByDoc.push(docId),
    insertMany: (chunks: typeof mocks.inserted) => {
      mocks.inserted.push(...chunks)
    },
    createVectorStage: () => {
      const id = `kb_stage_${String(++mocks.stageNo).padStart(32, '0')}`
      mocks.stages[id] = {}
      return id
    },
    appendStageVectors: (stageId: string, items: Array<{ sequence: number; embedding: Float32Array }>) => {
      for (const it of items) mocks.stages[stageId]![it.sequence] = it.embedding
    },
    dropVectorStage: (stageId: string) => {
      mocks.droppedStages.push(stageId)
      delete mocks.stages[stageId]
    },
    replaceDocChunksAtomically: (args: {
      docId: string
      kbId: string
      stageId: string
      chunks: Array<{ sequence: number; content: string }>
      updateDoc: () => void
    }) => {
      mocks.deletedByDoc.push(args.docId)
      const vectors = mocks.stages[args.stageId] ?? {}
      mocks.inserted.push(
        ...args.chunks.map((c) => ({
          docId: args.docId,
          kbId: args.kbId,
          sequence: c.sequence,
          content: c.content,
          embedding: vectors[c.sequence]!
        }))
      )
      args.updateDoc()
    }
  }
}))
// ingestion.deleteKb 级联删除问答留痕（repo 顶部 import database → electron，须隔离）
vi.mock('../src/main/db/repositories/kb-ask-session.repo', () => ({
  kbAskSessionRepo: { deleteByKb: () => {} }
}))
vi.mock('../src/main/knowledge/embedding', () => ({
  embedTexts: vi.fn(async (_providerId: string, _model: string, texts: string[]) => {
    mocks.embedCalls.push(texts.length)
    if (mocks.embedError) throw mocks.embedError
    return texts.map(() => Float32Array.from([0.1, 0.2, 0.3]))
  })
}))
// ingestion 间接 import ocr → providerManager → database/portable（electron）链路，隔离之
vi.mock('../src/main/providers/manager', () => ({
  providerManager: { getAdapter: () => null }
}))
// 路线④深化：隐私开关可操控（真实实现要读 DB 配置）
vi.mock('../src/main/agent/privacy-divert-lazy', () => ({
  tryIsPrivacyLocalEnabled: async () => mocks.privacyOn,
  tryResolvePrivacyLocalTarget: async () => null,
  tryResolvePrivacyImageLocalTarget: async () => null
}))

import { IngestionService } from '../src/main/knowledge/ingestion'

// ---------- 构造夹具 ----------
function makeKb(over: Partial<KnowledgeBase> = {}): KnowledgeBase {
  return {
    id: 'kb1',
    name: '测试库',
    description: '',
    embeddingProviderId: 'p1',
    embeddingModel: 'text-embedding-3-small',
    embeddingDim: null,
    chunkSize: 50,
    chunkOverlap: 10,
    topK: 20,
    minScore: 0,
    topN: 5,
    rerankProviderId: null,
    rerankModel: null,
    hydeProviderId: null,
    hydeModel: null,
    multiQueryProviderId: null,
    multiQueryModel: null,
    ocrProviderId: null,
    ocrModel: null,
    documentCount: 0,
    chunkCount: 0,
    createdAt: 0,
    ...over
  }
}
function makeDoc(source: string, sourceType: KbDocument['sourceType'] = 'txt'): KbDocument & { status: string; error: string | null } {
  return {
    id: 'doc1',
    kbId: 'kb1',
    title: 'doc.txt',
    source,
    sourceType,
    status: 'pending',
    chunkCount: 0,
    error: null,
    contentHash: null,
    enabled: true,
    createdAt: 0
  }
}
/** 真 parser 要读真文件：每个用例开一个临时目录，跑完由文件末尾的 afterAll 统一删 */
const tmpDirs: string[] = []
function writeTmp(content: string, name = 'doc.txt'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-ingest-'))
  tmpDirs.push(dir)
  const p = path.join(dir, name)
  fs.writeFileSync(p, content, 'utf8')
  return p
}

describe('IngestionService.ingestDocument — 入库状态机', () => {
  beforeEach(() => mocks.reset())

  it('知识库不存在 → 直接抛错（不落 error 状态）', async () => {
    mocks.kb = null
    const svc = new IngestionService()
    await expect(svc.ingestDocument('nope', 'doc1')).rejects.toThrow('知识库不存在')
    expect(mocks.statuses).toEqual([])
  })

  it('知识库未配置 Embedding → 抛配置错误', async () => {
    mocks.kb = makeKb({ embeddingProviderId: null, embeddingModel: null })
    mocks.doc = makeDoc('')
    const svc = new IngestionService()
    await expect(svc.ingestDocument('kb1', 'doc1')).rejects.toThrow('未配置 Embedding')
  })

  it('隐私开启 + 云端 embedding ⇒ 拒绝入库，不发任何 embedding 请求', async () => {
    mocks.privacyOn = true
    mocks.kb = makeKb()
    mocks.doc = makeDoc(writeTmp('字'.repeat(200), 'doc.md'), 'md')
    const svc = new IngestionService()

    const result = await svc.ingestDocument('kb1', 'doc1')

    expect(result.status).toBe('error')
    expect(mocks.embedCalls, '文档内容不得发往云端 embedding').toEqual([])
    expect(mocks.inserted).toEqual([])
    expect(String(result.error)).toContain('拒绝把文档内容发往云端 embedding')
  })

  it('完整 happy path：parsing→indexing→ready，分块/向量/维度/计数全部落库', async () => {
    mocks.kb = makeKb()
    mocks.doc = makeDoc(writeTmp('字'.repeat(200), 'doc.md'), 'md')
    const svc = new IngestionService()
    const result = await svc.ingestDocument('kb1', 'doc1')

    expect(result.status).toBe('ready')
    expect(mocks.statuses).toEqual(['parsing', 'indexing', 'ready'])

    // 重新索引前先清旧分块
    expect(mocks.deletedByDoc).toEqual(['doc1'])

    // 200 字 / 50 块 → 多块；序号连续；每块带 3 维向量
    expect(mocks.inserted.length).toBeGreaterThan(1)
    mocks.inserted.forEach((c, i) => {
      expect(c.sequence).toBe(i)
      expect(c.docId).toBe('doc1')
      expect(c.kbId).toBe('kb1')
      expect(c.embedding).toBeInstanceOf(Float32Array)
      expect(c.embedding.length).toBe(3)
    })

    // 首次入库写回维度
    expect(mocks.dimSet).toEqual([{ id: 'kb1', dim: 3 }])
    expect(mocks.chunkCounts[mocks.chunkCounts.length - 1]).toEqual({
      id: 'doc1',
      n: mocks.inserted.length
    })
  })

  it('已有维度与实际向量维度不一致时写回实际维度（换模型重建后必须自愈）', async () => {
    mocks.kb = makeKb({ embeddingDim: 1536 })
    mocks.doc = makeDoc(writeTmp('x'.repeat(200), 'doc.md'), 'md')
    const svc = new IngestionService()
    await svc.ingestDocument('kb1', 'doc1')
    expect(mocks.dimSet).toEqual([{ id: 'kb1', dim: 3 }])
  })

  it('已有维度与实际向量维度一致时不重复写回', async () => {
    mocks.kb = makeKb({ embeddingDim: 3 })
    mocks.doc = makeDoc(writeTmp('x'.repeat(200), 'doc.md'), 'md')
    const svc = new IngestionService()
    await svc.ingestDocument('kb1', 'doc1')
    expect(mocks.dimSet).toEqual([])
  })

  it('解析后内容为空 → error 状态且消息落库，不调用向量化', async () => {
    mocks.kb = makeKb()
    mocks.doc = makeDoc(writeTmp('   \n\t  ', 'doc.md'), 'md')
    const svc = new IngestionService()
    const result = await svc.ingestDocument('kb1', 'doc1')

    expect(result.status).toBe('error')
    expect(result.error).toContain('内容为空')
    expect(mocks.embedCalls).toEqual([])
    expect(mocks.inserted).toEqual([])
  })

  it('向量化失败 → 错误被吞并落 error 状态，不写 ready（单文档失败不炸整库）', async () => {
    mocks.kb = makeKb()
    mocks.doc = makeDoc(writeTmp('y'.repeat(200), 'doc.md'), 'md')
    mocks.embedError = new Error('Embedding API 503')
    const svc = new IngestionService()
    const result = await svc.ingestDocument('kb1', 'doc1')

    expect(result.status).toBe('error')
    expect(result.error).toContain('503')
    expect(mocks.statuses).not.toContain('ready')
    expect(mocks.inserted).toEqual([])
  })

  it('有旧索引时重建失败：不删旧块、状态 ready + 明确说明旧索引保留，且能再次重建', async () => {
    mocks.kb = makeKb()
    mocks.doc = makeDoc(writeTmp('z'.repeat(200), 'doc.md'), 'md')
    mocks.oldChunkCount = 3
    mocks.embedError = new Error('Embedding API 503')
    const svc = new IngestionService()
    const result = await svc.ingestDocument('kb1', 'doc1')

    // 旧索引仍在 ⇒ 不能写笼统的 error，也不能在嵌入成功前删块
    expect(result.status).toBe('ready')
    expect(result.error).toContain('旧索引已保留（3 块）')
    expect(result.error).toContain('503')
    expect(mocks.deletedByDoc).toEqual([])
    expect(mocks.inserted).toEqual([])
    expect(mocks.chunkCounts).toContainEqual({ id: 'doc1', n: 3 })
    // 暂存表无论成败都要丢弃
    expect(mocks.droppedStages.length).toBe(1)

    // 再次重建可正常替换（失败不会把文档锁死）
    mocks.embedError = null
    const again = await svc.ingestDocument('kb1', 'doc1')
    expect(again.status).toBe('ready')
    expect(again.error).toBeNull()
    expect(mocks.deletedByDoc).toEqual(['doc1'])
  })

  it('有旧索引时源文件丢失：同样保留旧索引并如实说明', async () => {
    mocks.kb = makeKb()
    mocks.doc = makeDoc(writeTmp('w'.repeat(200), 'doc.md'), 'md')
    // 源文件在首次入库后被删除
    fs.rmSync(mocks.doc.source, { force: true })
    mocks.oldChunkCount = 2
    const svc = new IngestionService()
    const result = await svc.ingestDocument('kb1', 'doc1')

    expect(result.status).toBe('ready')
    expect(result.error).toContain('旧索引已保留（2 块）')
    expect(mocks.deletedByDoc).toEqual([])
    expect(mocks.inserted).toEqual([])
  })
})

describe('IngestionService.ingestText / ingestDocuments', () => {
  beforeEach(() => mocks.reset())

  it('ingestText：手工文本跳过解析直接索引到 ready，并留存原文供重建', async () => {
    mocks.kb = makeKb()
    mocks.doc = makeDoc('manual://text')
    const svc = new IngestionService()
    const text = '手'.repeat(120)
    const result = await svc.ingestText('kb1', 'doc1', text, '手工文档')

    expect(result.status).toBe('ready')
    // 直接文本不经过 parsing 状态
    expect(mocks.statuses).toEqual(['indexing', 'ready'])
    expect(mocks.inserted.length).toBeGreaterThan(1)
    // 原文独立留存（重建索引分流用）
    expect(mocks.rawTexts.doc1).toBe(text)
  })

  it('txt 文档重建索引：raw_text 存在时分流到 ingestText（不读 source 路径，无 parsing）', async () => {
    mocks.kb = makeKb()
    // source 是标题而非路径——若走 parseDocument 读文件必 ENOENT
    mocks.doc = makeDoc('这是一条消息附件')
    mocks.rawTexts.doc1 = '留存原文'.repeat(30)
    const svc = new IngestionService()
    const result = await svc.ingestDocument('kb1', 'doc1')

    expect(result.status).toBe('ready')
    expect(mocks.statuses).toEqual(['indexing', 'ready'])
    expect(mocks.inserted.length).toBeGreaterThan(0)
  })

  it('txt 文档重建索引：v42 前存量无 raw_text → 落 error 引导文案，不抛错不向量化', async () => {
    mocks.kb = makeKb()
    mocks.doc = makeDoc('旧版手工文本')
    const svc = new IngestionService()
    const result = await svc.ingestDocument('kb1', 'doc1')

    expect(result.status).toBe('error')
    expect(result.error).toContain('旧版本')
    expect(mocks.embedCalls).toEqual([])
    expect(mocks.inserted).toEqual([])
    expect(mocks.statuses).toEqual(['error'])
  })

  it('ingestDocuments：多文档顺序执行，结果顺序与入参一致', async () => {
    mocks.kb = makeKb()
    const docs = ['doc-a', 'doc-b', 'doc-c'].map((id, i) => ({
      ...makeDoc(writeTmp(`文档${i}内容`.repeat(20), 'doc.md'), 'md'),
      id
    }))
    const svc = new IngestionService()
    const results = []
    // 顺序切换当前夹具 doc（kbDocRepo.get 始终返回 mocks.doc）
    for (const d of docs) {
      mocks.doc = d
      // eslint-disable-next-line no-await-in-loop
      results.push(await svc.ingestDocument('kb1', d.id))
    }

    expect(results.map((r) => r.id)).toEqual(['doc-a', 'doc-b', 'doc-c'])
    expect(results.every((r) => r.status === 'ready')).toBe(true)
    // 每份文档都先清理旧分块
    expect(mocks.deletedByDoc).toEqual(['doc-a', 'doc-b', 'doc-c'])
  })
})

afterAll(() => {
  // 以前这些临时目录没人删：全量跑一次就在 %TEMP% 留几十个（2026-10-13 实测累计 4697 个
  // pocketai-ingest-*）。用例本身不读它们的内容，跨用例也无共享，删掉不影响任何断言。
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

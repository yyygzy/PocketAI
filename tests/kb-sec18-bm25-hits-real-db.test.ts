// SEC-18 / 清单 C3：真库跑那 10 条中文查询，钉住诊断里的 bm25Hits > 0
//
// 为什么用真库：SEC-18 那次「BM25 恒 0 命中」是 FTS 表/触发器在迁移层静默失效，
// 桩掉 kbChunkRepo 就等于用桩证明桩是对的。这里除 embedQuery（要远程 API）外全真：
// 临时 SQLite、真迁移、真 FTS 表、真 ragService.retrieveWithDiagnostics。
// 该库不配 embeddingProviderId/Model，向量路按设计跳过，只留 BM25 一路。
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'

const P = vi.hoisted(() => {
  const base = process.env.TEMP || process.env.TMP || '/tmp'
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  const dir = base + sep + 'pocketai-sec18-bm25-hits'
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

vi.mock('../src/main/knowledge/embedding', () => ({
  embedQuery: async () => new Float32Array([1, 0, 0]),
  embedTexts: async () => []
}))

import { dbService } from '../src/main/db/database'
import { kbRepo } from '../src/main/db/repositories/kb.repo'
import { kbDocRepo } from '../src/main/db/repositories/kb-doc.repo'
import { kbChunkRepo } from '../src/main/db/repositories/kb-chunk.repo'
import { ragService } from '../src/main/knowledge/rag'

const KB = 'kb-sec18'
const CASES: Array<[string, string]> = [
  ['预算审批', 'c-budget'],
  ['会议室预订', 'c-meeting'],
  ['报销单据', 'c-expense'],
  ['请假申请', 'c-leave'],
  ['设备领用', 'c-device'],
  ['项目立项', 'c-project'],
  ['客户拜访', 'c-customer'],
  ['合同条款', 'c-contract'],
  ['数据备份', 'c-backup'],
  ['安全事件', 'c-security']
]
const TEXTS: Record<string, string> = {
  'c-budget': '预算审批流程说明：先填预算表再送财务复核',
  'c-meeting': '会议室预订办法：按人数选择房间并登记使用时段',
  'c-expense': '报销单据填写规范：票据按类别粘贴并附审批单',
  'c-leave': '员工请假申请步骤：提交后由直属主管确认',
  'c-device': '设备领用登记制度：领用人签字并注明归还日期',
  'c-project': '项目立项评审要点：目标、预算与风险逐项过会',
  'c-customer': '客户拜访记录模板：时间、对象与结论三项必填',
  'c-contract': '合同条款审核清单：付款、交付与违约条款逐条核对',
  'c-backup': '数据备份操作手册：每日增量、每周全量并校验哈希',
  'c-security': '安全事件上报流程：发现即报、留痕并按需升级'
}

beforeAll(() => {
  fs.rmSync(P.dir, { recursive: true, force: true })
  fs.mkdirSync(P.dir, { recursive: true })
  dbService.open()
  dbService.runMigrations()
  kbRepo.save({
    id: KB,
    name: 'SEC-18 中文语料',
    embeddingProviderId: '',
    embeddingModel: '',
    chunkSize: 800,
    chunkOverlap: 200,
    topK: 5,
    topN: 5,
    minScore: 0
  })
  const doc = kbDocRepo.insert({ kbId: KB, source: 'sec18.txt', sourceType: 'txt', title: '十条中文语料' })
  kbChunkRepo.insertMany(
    CASES.map(([, id], i) => ({
      id,
      docId: doc.id,
      kbId: KB,
      sequence: i,
      content: TEXTS[id]!,
      embedding: new Float32Array([1, 0, 0])
    }))
  )
})

afterAll(() => {
  try { dbService.close() } catch { /* 已关则忽略 */ }
  fs.rmSync(P.dir, { recursive: true, force: true })
})

describe('SEC-18 / C3 真库中文召回', () => {
  it('10 条中文查询的诊断 bm25Hits 全部 > 0，并命中对应 chunk', async () => {
    const hits: string[] = []
    for (const [query, expected] of CASES) {
      const { diagnostics } = await ragService.retrieveWithDiagnostics([KB], query)
      expect(diagnostics.bm25Hits, `${query} 的 bm25Hits 必须 > 0`).toBeGreaterThan(0)
      expect(diagnostics.degradations.some((d) => d.stage === 'bm25'), `${query} 不应有 bm25 降级`).toBe(false)
      const found = kbChunkRepo.bm25Search(query, [KB], 5).map((r) => r.chunkId)
      expect(found, `${query} 应命中 ${expected}`).toContain(expected)
      hits.push(`${query}:${diagnostics.bm25Hits}`)
    }
    expect(hits).toHaveLength(10)
  })

  it('反面对照：不存在的词不让 bm25Hits 凭空为正', async () => {
    const { diagnostics } = await ragService.retrieveWithDiagnostics([KB], '量子火锅洗衣机')
    expect(diagnostics.bm25Hits).toBe(0)
  })
})

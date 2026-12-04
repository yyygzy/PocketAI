// U-12② B 档验收：固定中文 FAQ 卷子 + 真 Ollama embedding + 真库检索。
// 默认整组 skip，避免 CI 无 Ollama / 无目标 KB 时假绿。用法见 scripts/u12-embedding-eval.mjs。
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const E = vi.hoisted(() => ({
  kbId: process.env.U12_EVAL_KB_ID || '',
  dataDir: process.env.U12_EVAL_DATA_DIR || '',
  ollama: process.env.U12_EVAL_OLLAMA === '1',
  model: process.env.U12_EVAL_MODEL || 'bge-m3',
  minRecall: Number(process.env.U12_EVAL_MIN_RECALL || 0.9),
  minMrr: Number(process.env.U12_EVAL_MIN_MRR || 0.85)
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => E.dataDir }
}))

vi.mock('../src/main/portable', () => ({
  DATA_DIR: E.dataDir,
  DB_PATH: E.dataDir + '/app.db',
  MCP_EXTENSIONS_DIR: E.dataDir + '/mcp-extensions',
  isPortable: () => false,
  portableDataDir: () => E.dataDir
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { dbService } from '../src/main/db/database'
import { kbRepo } from '../src/main/db/repositories/kb.repo'
import { kbDocRepo } from '../src/main/db/repositories/kb-doc.repo'
import { runKbEvalSet } from '../src/main/knowledge/kb-eval-runner'
import { parseKbEvalSet, stringifyKbEvalSet } from '../src/shared/kb-eval'

const FIXTURE = path.resolve(__dirname, 'fixtures/kb-eval-u12-embedding.json')
const TMP_SET = path.join(os.tmpdir(), 'u12-embedding-eval-set.json')
const READY = Boolean(E.kbId && E.dataDir && E.ollama)
const suite = READY ? describe : describe.skip

suite('U-12② B 档验收（Ollama embedding）', () => {
  let metrics: { recallAtK: number; mrr: number; k: number; cases: number; missedCases: number }

  beforeAll(async () => {
    dbService.open()
    const kb = kbRepo.get(E.kbId)
    if (!kb) throw new Error(`U12_EVAL_KB_ID=${E.kbId} 对应的知识库不存在`)
    expect(kb.embeddingProviderId).toBe('ollama')
    expect(kb.embeddingModel).toBe(E.model)

    const set = parseKbEvalSet(fs.readFileSync(FIXTURE, 'utf8'))
    const docIds = new Set(kbDocRepo.list(E.kbId).map((d) => d.id))
    const missing = Array.from(new Set(set.cases.flatMap((c) => c.expected.map((t) => t.docId))))
      .filter((id) => !docIds.has(id))
    if (missing.length > 0) {
      throw new Error(`评测卷子期望的文档不存在（需先按固定 docId 建库并全量重嵌）：${missing.join(', ')}`)
    }

    fs.writeFileSync(TMP_SET, stringifyKbEvalSet({ ...set, kbId: E.kbId }), 'utf8')
    const result = await runKbEvalSet({ kbId: E.kbId, filePath: TMP_SET, k: 5 })
    metrics = result.metrics
    console.log('[U-12② B 档]', JSON.stringify(metrics))
  })

  afterAll(() => {
    dbService.close()
    try { fs.unlinkSync(TMP_SET) } catch { /* 临时卷子清理失败不影响验收结论 */ }
  })

  it(`recall@5 ≥ ${E.minRecall}`, () => {
    expect(metrics.recallAtK).toBeGreaterThanOrEqual(E.minRecall)
  })

  it(`MRR ≥ ${E.minMrr}`, () => {
    expect(metrics.mrr).toBeGreaterThanOrEqual(E.minMrr)
  })

  it('没有漏召回用例', () => {
    expect(metrics.missedCases).toBe(0)
  })
})

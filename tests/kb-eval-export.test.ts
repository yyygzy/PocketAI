// 评测结果导出纯函数：JSON 完整落盘、CSV 指标段 + 逐题明细、CSV 转义与文件名
import { describe, it, expect } from 'vitest'
import {
  formatKbEvalExportJson,
  formatKbEvalExportCsv,
  kbEvalExportFileName
} from '../src/shared/kb-eval-export'
import type { KbEvalRunResult } from '../src/shared/kb-eval'

const sample = (): KbEvalRunResult => ({
  name: '退款政策评测',
  kbId: 'kbE',
  fileName: 'set.json',
  metrics: {
    k: 2,
    cases: 2,
    missedCases: 1,
    recallAtK: 0.5,
    ndcgAtK: 0.666,
    contextPrecisionAtK: 0.75,
    mrr: 0.5,
    medianRank: 1.5,
    sourceCoverageAtK: 0.75,
    missingSourceCount: 1
  },
  rows: [
    {
      caseId: 'c1',
      query: '退款额, 含"引号"',
      expected: 1,
      matched: 1,
      firstRank: 1,
      recallAtK: 1,
      ndcgAtK: 1,
      contextPrecisionAtK: 1,
      latencyMs: 3,
      missing: [],
      returned: [{ docId: 'dx', seq: 0, title: '退款主文' }]
    },
    {
      caseId: 'c3',
      query: '多行\n查询',
      expected: 2,
      matched: 0,
      firstRank: null,
      recallAtK: 0,
      ndcgAtK: 0,
      contextPrecisionAtK: 0,
      latencyMs: 2,
      missing: [{ docId: 'dz' }, { docId: 'dy', seq: 1 }],
      returned: []
    }
  ],
  missingSources: [
    { caseId: 'c3', docId: 'dz' },
    { caseId: 'c3', docId: 'dy', seq: 1 }
  ],
  stale: [{ caseId: 'c4', docId: 'ghost' }],
  disabledTargets: [{ caseId: 'c3', docId: 'dz', title: '已停用' }],
  warnings: ['没有 embedding'],
  elapsedMs: 5
})

describe('评测结果导出', () => {
  it('JSON：完整保留指标、逐题明细、漏召回与异常清单，可原样解析回来', () => {
    const r = sample()
    const text = formatKbEvalExportJson(r)
    expect(JSON.parse(text)).toEqual(r)
    expect(text.endsWith('\n')).toBe(true)
  })

  it('CSV：带 BOM、指标段与逐题明细段都在，缺失名次留空', () => {
    const csv = formatKbEvalExportCsv(sample())
    expect(csv.startsWith('\uFEFF')).toBe(true)
    const lines = csv.slice(1).split('\r\n')
    expect(lines).toContain('recallAtK,0.5')
    expect(lines).toContain('missingSourceCount,1')
    expect(lines).toContain('失效目标,c4→ghost')
    expect(lines).toContain('停用目标,c3→dz')
    expect(lines).toContain('警告,没有 embedding')
    expect(lines).toContain(
      'caseId,query,expected,matched,firstRank,recallAtK,ndcgAtK,contextPrecisionAtK,latencyMs,missing,returned'
    )
    // 含逗号/引号的查询被转义；空 firstRank 留空；缺失与返回用 ; 连接
    expect(lines).toContain('c1,"退款额, 含""引号""",1,1,1,1,1,1,3,,dx#0(退款主文)')
    // 含换行的查询整体加引号（跨行，按 \r\n 切开后分处两段，这里断言片段存在）
    expect(csv).toContain('c3,"多行\n查询",2,0,,0,0,0,2,dz;dy#1,')
  })

  it('文件名：kb-eval-<kbId>-<时间戳>.<格式>，非法字符被替换', () => {
    const d = new Date(2026, 11, 18, 9, 5, 7)
    expect(kbEvalExportFileName(sample(), 'json', d)).toBe('kb-eval-kbE-20261218-090507.json')
    expect(kbEvalExportFileName({ ...sample(), kbId: 'a/b c' }, 'csv', d)).toBe(
      'kb-eval-a_b_c-20261218-090507.csv'
    )
  })
})

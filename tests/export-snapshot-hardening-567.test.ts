// V4-Iter-567 加固回归：
// 1) usage-csv / kb-eval-export 的 CSV 导出同样防公式注入（与 564 审批导出口径一致）；
// 2) context-snapshot 历史附件估算：坏附件条目（null）不再让整次估算抛 TypeError；
// 3) run-tests parseFiles：非字符串元素不再被 String() 隐式转成路径通过；`..` 按段判断不误杀 foo..bar.test.ts。
import { describe, it, expect, vi } from 'vitest'
import { csvCell, buildUsageCsv, type UsageCsvHeader } from '../src/renderer/src/utils/usage-csv'
import { formatKbEvalExportCsv } from '../src/shared/kb-eval-export'
import { estimateHistoryAttachmentTokens } from '../src/main/agent/context-snapshot'
import { IMAGE_ROUTE_TOKEN_ESTIMATE } from '../src/main/agent/token-estimate'
import type { KbEvalRunResult } from '../src/shared/kb-eval'
import type { ChatAttachment } from '../src/shared/types'

const WS = (process.env.TEMP || '/tmp').replace(/\\/g, '/') + '/pocketai-run-tests-567-missing'
vi.mock('../src/main/tools/fs-tools', () => ({
  resolveWorkspacePath: () => WS
}))

import { getRunTestsTools } from '../src/main/tools/run-tests'

// ---------- 1) CSV 公式注入 ----------

describe('usage-csv csvCell 公式注入防护', () => {
  it('= + - @ / 制表 / 回车 开头的字符串加前导单引号', () => {
    expect(csvCell('=1+1')).toBe("'=1+1")
    expect(csvCell('+SUM(A1:A2)')).toBe("'+SUM(A1:A2)")
    expect(csvCell('-2+3')).toBe("'-2+3")
    expect(csvCell('@cmd')).toBe("'@cmd")
    expect(csvCell('\t=1')).toBe("'\t=1")
    expect(csvCell('\r=1')).toBe("\"'\r=1\"")
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe("\"'=HYPERLINK(\"\"http://x\"\",\"\"y\"\")\"")
  })

  it('普通字符串、数字与含换行但非危险前缀的字符串不受影响', () => {
    expect(csvCell('openai')).toBe('openai')
    expect(csvCell('a\rb')).toBe('"a\rb"')
    expect(csvCell(-5)).toBe('-5')
    expect(csvCell(150)).toBe('150')
  })

  it('buildUsageCsv：会话标题/模型名以危险字符开头时文本化落地', () => {
    const h: UsageCsvHeader = {
      time: 't', category: 'c', conversation: 'cv', assistant: 'a', provider: 'p',
      model: 'm', prompt: 'p', completion: 'c', cached: 'ca', total: 'to', cost: 'co'
    }
    const csv = buildUsageCsv(
      [
        {
          kind: 'chat',
          createdAt: 0,
          conversationTitle: '=HYPERLINK("http://x","y")',
          assistantId: null,
          assistantName: '@evil',
          provider: 'openai',
          model: '=1+1',
          promptTokens: 1,
          completionTokens: 2,
          cachedTokens: 0,
          totalTokens: 3,
          cost: null,
          messageId: 'm1'
        } as unknown as Parameters<typeof buildUsageCsv>[0][number]
      ],
      h
    )
    expect(csv).toContain("'=HYPERLINK(")
    expect(csv).toContain(",'@evil,")
    expect(csv).toContain(",'=1+1,")
  })
})

describe('kb-eval-export CSV 公式注入防护', () => {
  const result = {
    name: '=sheet',
    kbId: 'kb1',
    fileName: 'set.json',
    elapsedMs: 12,
    metrics: {
      k: 3, cases: 1, missedCases: 0, recallAtK: 1, ndcgAtK: 1, contextPrecisionAtK: 1,
      mrr: 1, medianRank: 1, sourceCoverageAtK: 1, missingSourceCount: 0
    },
    stale: [],
    disabledTargets: [],
    warnings: ['=warn'],
    rows: [
      {
        caseId: 'c1',
        query: '=cmd|calc',
        expected: ['d1'],
        matched: true,
        firstRank: 1,
        recallAtK: 1,
        ndcgAtK: 1,
        contextPrecisionAtK: 1,
        latencyMs: 5,
        missing: [],
        returned: [{ docId: 'd1', seq: 0, title: 'ok' }]
      }
    ]
  } as unknown as KbEvalRunResult

  it('卷名 / query / 警告 以危险字符开头时文本化落地，数字指标保持原样', () => {
    const csv = formatKbEvalExportCsv(result)
    expect(csv).toContain("卷子,'=sheet")
    expect(csv).toContain(",'=cmd|calc,")
    expect(csv).toContain("警告,'=warn")
    expect(csv).toContain('k,3')
  })
})

// ---------- 2) 坏附件条目不崩 ----------

describe('estimateHistoryAttachmentTokens 坏附件条目容错', () => {
  const img: ChatAttachment = {
    type: 'image', name: 'a.png', mimeType: 'image/png', size: 1, data: 'data:a'
  }
  const txt: ChatAttachment = {
    type: 'text', name: 'n.txt', mimeType: 'text/plain', size: 1, data: 'hello'
  }

  it('attachments 里混入 null 不再抛 TypeError，结果与干净数据一致', () => {
    const clean = estimateHistoryAttachmentTokens([{ role: 'user', attachments: [img] }])
    expect(clean).toBe(IMAGE_ROUTE_TOKEN_ESTIMATE)
    const dirty = estimateHistoryAttachmentTokens([
      { role: 'user', attachments: [null as unknown as ChatAttachment, img] }
    ])
    expect(dirty).toBe(clean)
  })

  it('文本附件与 null 混合时仍正常计入文本 token', () => {
    const withText = estimateHistoryAttachmentTokens([
      { role: 'user', attachments: [null as unknown as ChatAttachment, txt] }
    ])
    const cleanText = estimateHistoryAttachmentTokens([{ role: 'user', attachments: [txt] }])
    expect(withText).toBe(cleanText)
    expect(withText).toBeGreaterThan(0)
  })
})

// ---------- 3) run_tests parseFiles ----------

describe('run_tests parseFiles 路径校验', () => {
  const tool = () => getRunTestsTools()[0]!

  it('foo..bar.test.ts 不再被误杀（通过路径校验后走到未安装 vitest 提示）', async () => {
    await expect(tool().execute({ files: ['a..b.test.ts'] })).rejects.toThrow('[VITEST_NOT_INSTALLED]')
    await expect(tool().execute({ files: ['tests/foo..bar.spec.ts'] })).rejects.toThrow('[VITEST_NOT_INSTALLED]')
  })

  it('真正的越界路径仍被拒', async () => {
    await expect(tool().execute({ files: ['../x.test.ts'] })).rejects.toThrow('必须是工作目录内的相对路径')
    await expect(tool().execute({ files: ['a/../b.test.ts'] })).rejects.toThrow('必须是工作目录内的相对路径')
    await expect(tool().execute({ files: ['/abs/x.test.ts'] })).rejects.toThrow('必须是工作目录内的相对路径')
  })

  it('非字符串元素不再被 String() 隐式转换通过', async () => {
    await expect(
      tool().execute({ files: [['tests/a.test.ts'] as unknown as string] })
    ).rejects.toThrow('测试文件路径必须是字符串')
    await expect(tool().execute({ files: [123 as unknown as string] })).rejects.toThrow(
      '测试文件路径必须是字符串'
    )
  })
})

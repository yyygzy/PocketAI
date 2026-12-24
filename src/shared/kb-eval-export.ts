// 检索评测结果的离线导出：纯函数，方便单测与跨版本 diff。
// JSON 保留完整运行结果（指标 + 逐题明细 + 漏召回 + 失效/停用/警告）；
// CSV 供表格软件查看：上半段指标、空行、下半段逐题明细（含未召回期望与实际返回）。
import type { KbEvalRunResult } from './kb-eval'

/** 完整结果原样落盘（键序稳定，2 空格缩进） */
export function formatKbEvalExportJson(result: KbEvalRunResult): string {
  return JSON.stringify(result, null, 2) + '\n'
}

/** CSV 公式注入前缀（OWASP）：表格软件把以这些字符开头的单元格当公式执行 */
const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/

function csvCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return ''
  const raw = String(v)
  // 评测 query / 文档标题等含外部内容：危险前缀加单引号按文本落地，数字不受影响
  const s = typeof v === 'string' && FORMULA_INJECTION_PREFIX.test(raw) ? `'${raw}` : raw
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function csvRow(cells: Array<string | number | null | undefined>): string {
  return cells.map(csvCell).join(',')
}

const targetText = (t: { docId: string; seq?: number }): string =>
  t.seq === undefined ? t.docId : `${t.docId}#${t.seq}`

/**
 * CSV 导出：带 BOM（Excel 直接打开中文不乱码）。
 * 上半段为指标与异常清单，下半段为逐题明细；列名用英文键名，便于程序再处理。
 */
export function formatKbEvalExportCsv(result: KbEvalRunResult): string {
  const m = result.metrics
  const lines: string[] = []
  lines.push(csvRow(['指标', '值']))
  lines.push(csvRow(['卷子', result.name]))
  lines.push(csvRow(['知识库', result.kbId]))
  lines.push(csvRow(['评测集文件', result.fileName]))
  lines.push(csvRow(['k', m.k]))
  lines.push(csvRow(['cases', m.cases]))
  lines.push(csvRow(['missedCases', m.missedCases]))
  lines.push(csvRow(['recallAtK', m.recallAtK]))
  lines.push(csvRow(['ndcgAtK', m.ndcgAtK]))
  lines.push(csvRow(['contextPrecisionAtK', m.contextPrecisionAtK]))
  lines.push(csvRow(['mrr', m.mrr]))
  lines.push(csvRow(['medianRank', m.medianRank ?? '']))
  lines.push(csvRow(['sourceCoverageAtK', m.sourceCoverageAtK]))
  lines.push(csvRow(['missingSourceCount', m.missingSourceCount]))
  lines.push(csvRow(['elapsedMs', result.elapsedMs]))
  lines.push(csvRow(['失效目标', result.stale.map((s) => `${s.caseId}→${s.docId}`).join(';')]))
  lines.push(csvRow(['停用目标', result.disabledTargets.map((d) => `${d.caseId}→${d.docId}`).join(';')]))
  lines.push(csvRow(['警告', result.warnings.join(';')]))
  lines.push('')
  lines.push(
    csvRow([
      'caseId',
      'query',
      'expected',
      'matched',
      'firstRank',
      'recallAtK',
      'ndcgAtK',
      'contextPrecisionAtK',
      'latencyMs',
      'missing',
      'returned'
    ])
  )
  for (const r of result.rows) {
    lines.push(
      csvRow([
        r.caseId,
        r.query,
        r.expected,
        r.matched,
        r.firstRank ?? '',
        r.recallAtK,
        r.ndcgAtK,
        r.contextPrecisionAtK,
        r.latencyMs,
        r.missing.map(targetText).join(';'),
        r.returned.map((x) => `${x.docId}#${x.seq}${x.title ? `(${x.title})` : ''}`).join(';')
      ])
    )
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}

/** 导出文件名：kb-eval-<kbId>-<YYYYMMDD-HHmmss>.<json|csv> */
export function kbEvalExportFileName(
  result: KbEvalRunResult,
  format: 'json' | 'csv',
  now: Date = new Date()
): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  const safeKb = result.kbId.replace(/[^\w.-]+/g, '_') || 'kb'
  return `kb-eval-${safeKb}-${stamp}.${format}`
}

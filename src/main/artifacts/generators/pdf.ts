// PDF 生成器：结构化 spec → 自包含 HTML → Electron printToPDF → .pdf 字节
//
// 为什么走 printToPDF 而不是 pdfkit / fpdf：
//   - Electron 自带 Chromium 渲染，中文/表格/分页全免费；
//   - 零额外依赖（pdfkit 缺中文字体，fpdf2 是 Python）；
//   - 已有成熟的 htmlToPdf 队列（src/main/export/pdf.ts）：单窗口串行、60s 超时、临时文件自动清理。
//
// 设计口径（与 docx 对齐）：
//   - spec 结构与 docx 相同（sections + title + subtitle），LLM 复用 docx 的经验；
//   - 上限也沿用 docx（30 章 / 每章 6 段 / 全文 4 万字），避免长文被打印成烂糊；
//   - 不支持图片（与 docx 同一理由：模型给的图片路径既不可信也常不存在）；
//   - 页眉/页脚/页码由 htmlToPdf 的 printToPDF options 控制（见 src/main/export/pdf.ts）；
//   - 默认页码开，pageNumbers:false 才关。
import { z } from 'zod'

// 与 docx 生成器一致的上限参数（避免不同生成器口径不一致）
const MAX_TITLE_CHARS = 120
const MAX_SUBTITLE_CHARS = 200
const MAX_SECTIONS = 30
const MAX_HEADING_CHARS = 120
const MAX_PARAGRAPHS = 6
const MAX_PARAGRAPH_CHARS = 600
const MAX_LIST_ITEMS = 10
const MAX_LIST_ITEM_CHARS = 160
const MAX_TABLE_COLS = 5
const MAX_TABLE_ROWS = 15
const MAX_CELL_CHARS = 80
/** 全文合计字数上限（与 docx 相同，4 万字） */
const MAX_TOTAL_CHARS = 40_000

const pdfTableSchema = z
  .strictObject({
    headers: z.array(z.string().trim().min(1).max(MAX_CELL_CHARS)).min(1).max(MAX_TABLE_COLS),
    rows: z
      .array(z.array(z.string().max(MAX_CELL_CHARS)).min(1).max(MAX_TABLE_COLS))
      .min(1)
      .max(MAX_TABLE_ROWS)
  })
  .refine((t) => t.rows.every((r) => r.length === t.headers.length), {
    message: '表格每一行的列数必须与表头一致'
  })

const pdfSectionSchema = z
  .strictObject({
    heading: z.string().trim().min(1).max(MAX_HEADING_CHARS),
    level: z.number().int().min(1).max(3).optional(),
    paragraphs: z.array(z.string().trim().min(1).max(MAX_PARAGRAPH_CHARS)).max(MAX_PARAGRAPHS).optional(),
    bullets: z.array(z.string().trim().min(1).max(MAX_LIST_ITEM_CHARS)).max(MAX_LIST_ITEMS).optional(),
    numbered: z.array(z.string().trim().min(1).max(MAX_LIST_ITEM_CHARS)).max(MAX_LIST_ITEMS).optional(),
    table: pdfTableSchema.optional()
  })
  .refine(
    (s) =>
      (s.paragraphs?.length ?? 0) > 0 ||
      (s.bullets?.length ?? 0) > 0 ||
      (s.numbered?.length ?? 0) > 0 ||
      Boolean(s.table),
    { message: '每一章至少要有 paragraphs / bullets / numbered / table 之一' }
  )

export const pdfSpecSchema = z.strictObject({
  title: z.string().trim().min(1).max(MAX_TITLE_CHARS),
  subtitle: z.string().trim().max(MAX_SUBTITLE_CHARS).optional(),
  /** 页码：默认开；显式 false 才关 */
  pageNumbers: z.boolean().optional(),
  sections: z.array(pdfSectionSchema).min(1).max(MAX_SECTIONS)
})

export type PdfSpec = z.infer<typeof pdfSpecSchema>

/** zod 错误 → 模型能看懂的单行定位 */
function formatSpecError(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues
      .slice(0, 5)
      .map((i) => `${i.path.length ? i.path.join('.') : '(根)'}: ${i.message}`)
      .join('；')
  }
  return err instanceof Error ? err.message : String(err)
}

function countChars(spec: PdfSpec): number {
  let n = Array.from(spec.title).length
  n += Array.from(spec.subtitle ?? '').length
  for (const s of spec.sections) {
    n += Array.from(s.heading).length
    for (const p of s.paragraphs ?? []) n += Array.from(p).length
    for (const b of s.bullets ?? []) n += Array.from(b).length
    for (const b of s.numbered ?? []) n += Array.from(b).length
    if (s.table) {
      for (const h of s.table.headers) n += Array.from(h).length
      for (const row of s.table.rows) for (const c of row) n += Array.from(c).length
    }
  }
  return n
}

/** 把 HTML 里的 < & > & " 转义掉，避免 spec 里的特殊字符破坏 HTML 结构 */
function h(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 章节 → HTML 片段 */
function sectionHtml(section: PdfSpec['sections'][number]): string {
  const level = section.level ?? 1
  const headingTag = `h${Math.min(level, 3)}`
  let html = `<${headingTag}>${h(section.heading)}</${headingTag}>`

  for (const p of section.paragraphs ?? []) {
    html += `<p>${h(p)}</p>`
  }
  if (section.bullets?.length) {
    html += `<ul>${section.bullets.map((b) => `<li>${h(b)}</li>`).join('')}</ul>`
  }
  if (section.numbered?.length) {
    html += `<ol>${section.numbered.map((b) => `<li>${h(b)}</li>`).join('')}</ol>`
  }
  if (section.table) {
    html += '<table><thead><tr>'
    for (const header of section.table.headers) {
      html += `<th>${h(header)}</th>`
    }
    html += '</tr></thead><tbody>'
    section.table.rows.forEach((row, ri) => {
      html += `<tr${ri % 2 === 0 ? ' class="zebra"' : ''}>`
      for (const cell of row) {
        html += `<td>${h(cell)}</td>`
      }
      html += '</tr>'
    })
    html += '</tbody></table>'
  }
  return html
}

/** spec → 自包含 HTML（内联 CSS，printToPDF 专用） */
function buildHtml(spec: PdfSpec, showPageNumbers: boolean): string {
  // 中文字体 stack：Windows (Microsoft YaHei) → macOS (PingFang SC) → Linux (Noto Sans CJK SC) → sans-serif
  const FONT_STACK =
    '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Source Han Sans CN", sans-serif'

  const css = `
@page { size: A4; margin: 16mm; }
body {
  font-family: ${FONT_STACK};
  font-size: 14px;
  line-height: 1.7;
  color: #1f2937;
  max-width: none;
  padding: 0;
  margin: 0;
}
h1, h2, h3 {
  color: #111827;
  margin: 1.4em 0 0.6em;
  font-weight: bold;
}
h1 { font-size: 22px; border-bottom: 2px solid #e5e7eb; padding-bottom: 6px; }
h2 { font-size: 18px; border-bottom: 1px solid #f3f4f6; padding-bottom: 4px; }
h3 { font-size: 16px; }
p { margin: 0.6em 0; }
ul, ol { margin: 0.6em 0; padding-left: 1.6em; }
li { margin: 0.3em 0; }
table {
  border-collapse: collapse;
  width: 100%;
  margin: 1em 0;
  font-size: 13px;
  page-break-inside: avoid;
}
th, td {
  border: 1px solid #d1d5db;
  padding: 8px 10px;
  text-align: left;
  vertical-align: top;
  word-break: break-word;
}
th { background: #2563eb; color: #fff; font-weight: bold; }
tr.zebra td { background: #f9fafb; }
.doc-title {
  font-size: 28px;
  font-weight: bold;
  color: #111827;
  text-align: center;
  margin: 0 0 4px;
}
.doc-subtitle {
  font-size: 16px;
  color: #6b7280;
  text-align: center;
  margin: 0 0 2em;
}
.heading-level-1 { margin-top: 2em; }
.heading-level-2 { margin-top: 1.6em; }
`
  // 页码由 printToPDF 的 footerTemplate 控制（不在这里写）
  void showPageNumbers

  let body = ''
  body += `<div class="doc-title">${h(spec.title)}</div>`
  if (spec.subtitle) {
    body += `<div class="doc-subtitle">${h(spec.subtitle)}</div>`
  }
  for (const s of spec.sections) {
    body += sectionHtml(s)
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8"/>
  <title>${h(spec.title)}</title>
  <style>${css}</style>
</head>
<body>${body}</body>
</html>`
}

/**
 * 结构化 spec → PDF 字节（Buffer）
 *
 * 注意：内部动态 import htmlToPdf（来自 src/main/export/pdf.ts），
 * 避免顶层 import 把 BrowserWindow 副作用带进纯 node 单测（与 artifact-service 同一口径）。
 */
export async function buildPdf(spec: unknown): Promise<Buffer> {
  const parsed = pdfSpecSchema.safeParse(spec)
  if (!parsed.success) {
    throw new Error(`[ARTIFACT_INVALID_SPEC] ${formatSpecError(parsed.error)}`)
  }
  const data = parsed.data

  const total = countChars(data)
  if (total > MAX_TOTAL_CHARS) {
    throw new Error(
      `[ARTIFACT_INVALID_SPEC] 全文合计 ${total} 字，超过 ${MAX_TOTAL_CHARS} 字上限；请拆分成多份文档`
    )
  }

  const showPageNumbers = data.pageNumbers !== false
  const html = buildHtml(data, showPageNumbers)

  // 动态 import：htmlToPdf 在 src/main/export/pdf.ts，依赖 electron 模块
  const { htmlToPdf } = await import('../../export/pdf')
  const pdfUint8 = await htmlToPdf(html)
  return Buffer.from(pdfUint8)
}

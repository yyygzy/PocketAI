// 产物预览：md 给正文；pptx 只提取**文字大纲**（不还原版式）；docx 用 mammoth 转只读 HTML；
// xlsx 用 SheetJS 读回单元格文本（按行列上限截断，不还原列宽/合并/样式）。
//
// 为什么不做 pptx 视觉预览：离线产品里没有可靠的纯 JS pptx 渲染器，LibreOffice/Office 又不能随包。
// 与其画一张假的"预览图"，不如老实给大纲，并在界面文案里写明"不还原版式"。
// docx 的 HTML 由 mammoth 从 document.xml 转出：**仅供无脚本沙箱 iframe 渲染**，
// 渲染端不许把它直接注入主文档（见 ArtifactActions）。
import { Open } from 'unzipper'
import mammoth from 'mammoth'
import * as XLSX from 'xlsx'
import { getArtifact, readArtifact } from './artifact-service'
import { createLogger } from '../logger'
import type { ArtifactMeta, ArtifactPreview, ArtifactXlsxSheetPreview } from '../../shared/types'

const log = createLogger('artifacts')

const MAX_MD_CHARS = 200_000
const MAX_SLIDES = 60
const MAX_LINES_PER_SLIDE = 12
const MAX_LINE_CHARS = 200
/** docx 预览 HTML 上限：再长也没人会在卡片里读完，截断并如实标注 */
const MAX_DOCX_HTML_CHARS = 300_000
/** xlsx 预览的展示上限：界面只读文本，不还原版式 */
const MAX_XLSX_SHEETS = 10
const MAX_XLSX_ROWS = 200
const MAX_XLSX_COLS = 30
const MAX_XLSX_CELL_CHARS = 200

function xmlCodePoint(code: number): string {
  // XML 1.0 合法字符：制表/换行/回车 + 0x20..0xD7FF + 0xE000..0xFFFD + 0x10000..0x10FFFF。
  // 非法数值实体（越界、代理区、NUL、控制字符）直接丢弃，避免 String.fromCodePoint
  // 抛 RangeError 把整份 PPTX 大纲打成空数组，也避免 NUL 污染预览文本。
  const valid =
    Number.isInteger(code) &&
    (code === 0x9 || code === 0xa || code === 0xd ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff))
  return valid ? String.fromCodePoint(code) : ''
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => xmlCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => xmlCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
}

function slideIndex(filePath: string): number {
  const n = /slide(\d+)\.xml$/.exec(filePath)?.[1]
  return n ? Number.parseInt(n, 10) : Number.MAX_SAFE_INTEGER
}

/** 从 slideN.xml 里按出现顺序取文字；剔除页脚页码（末尾的 1~3 位纯数字） */
function extractSlideText(xml: string): { title: string; lines: string[] } {
  const texts = [...xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g)]
    .map((m) => decodeXmlEntities(m[1] ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  const last = texts[texts.length - 1]
  if (last && /^\d{1,3}$/.test(last)) texts.pop()
  const title = (texts[0] ?? '').slice(0, MAX_LINE_CHARS)
  const lines = texts.slice(1, 1 + MAX_LINES_PER_SLIDE).map((t) => t.slice(0, MAX_LINE_CHARS))
  return { title, lines }
}

async function readPptxOutline(meta: ArtifactMeta): Promise<ArtifactPreview> {
  const bytes = readArtifact(meta.id)?.bytes
  if (!bytes) return { id: meta.id, kind: 'pptx', missing: true }
  try {
    const dir = await Open.buffer(bytes)
    const slideFiles = dir.files
      .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f.path))
      .sort((a, b) => slideIndex(a.path) - slideIndex(b.path))
      .slice(0, MAX_SLIDES)
    const slides: Array<{ title: string; lines: string[] }> = []
    for (const f of slideFiles) {
      slides.push(extractSlideText((await f.buffer()).toString('utf8')))
    }
    return { id: meta.id, kind: 'pptx', missing: false, slides }
  } catch {
    // 包损坏/被占用：如实给空大纲，不假装成功
    return { id: meta.id, kind: 'pptx', missing: false, slides: [] }
  }
}

async function readDocxHtml(meta: ArtifactMeta): Promise<ArtifactPreview> {
  const bytes = readArtifact(meta.id)?.bytes
  if (!bytes) return { id: meta.id, kind: 'docx', missing: true }
  try {
    const { value } = await mammoth.convertToHtml({ buffer: bytes })
    const truncated = value.length > MAX_DOCX_HTML_CHARS
    return {
      id: meta.id,
      kind: 'docx',
      missing: false,
      html: truncated ? value.slice(0, MAX_DOCX_HTML_CHARS) : value,
      ...(truncated ? { truncated: true } : {})
    }
  } catch {
    // 包损坏/被占用：html 给空串，界面如实说"渲染失败"，不假装预览成功
    return { id: meta.id, kind: 'docx', missing: false, html: '' }
  }
}

async function readXlsxSheets(meta: ArtifactMeta): Promise<ArtifactPreview> {
  const bytes = readArtifact(meta.id)?.bytes
  if (!bytes) return { id: meta.id, kind: 'xlsx', missing: true }
  try {
    const wb = XLSX.read(bytes, {
      type: 'buffer',
      cellFormula: true,
      cellHTML: false,
      cellNF: false,
      cellStyles: false,
      sheetStubs: true
    })
    const sheets: ArtifactXlsxSheetPreview[] = []
    let truncated = false
    for (const name of wb.SheetNames.slice(0, MAX_XLSX_SHEETS)) {
      const ws = wb.Sheets[name]
      if (!ws) continue
      const ref = ws['!ref']
      const range = ref ? XLSX.utils.decode_range(ref) : { s: { r: 0, c: 0 }, e: { r: 0, c: 0 } }
      const totalRows = range.e.r - range.s.r + 1
      const totalCols = range.e.c - range.s.c + 1
      const rows: string[][] = []
      const shownRows = Math.min(totalRows, MAX_XLSX_ROWS)
      const shownCols = Math.min(totalCols, MAX_XLSX_COLS)
      for (let r = 0; r < shownRows; r++) {
        const line: string[] = []
        for (let c = 0; c < shownCols; c++) {
          const cell = ws[XLSX.utils.encode_cell({ r: range.s.r + r, c: range.s.c + c })] as
            | XLSX.CellObject
            | undefined
          const text = cell ? (cell.f ? `=${cell.f}` : cell.v == null ? '' : String(cell.v)) : ''
          line.push(text.length > MAX_XLSX_CELL_CHARS ? text.slice(0, MAX_XLSX_CELL_CHARS) : text)
        }
        rows.push(line)
      }
      const sheetTruncated = shownRows < totalRows || shownCols < totalCols
      if (sheetTruncated) truncated = true
      sheets.push({ name, rows, totalRows, totalCols, truncated: sheetTruncated })
    }
    if (wb.SheetNames.length > MAX_XLSX_SHEETS) truncated = true
    return {
      id: meta.id,
      kind: 'xlsx',
      missing: false,
      sheets,
      ...(truncated ? { truncated: true } : {})
    }
  } catch (e) {
    // 包损坏/被占用：给空表 + 可见错误，界面如实说「读取失败」，不假装预览成功
    log.warn(`xlsx 预览读取失败 ${meta.fileName}:`, e)
    return {
      id: meta.id,
      kind: 'xlsx',
      missing: false,
      sheets: [],
      error: e instanceof Error ? e.message : String(e)
    }
  }
}

export async function buildArtifactPreview(id: string): Promise<ArtifactPreview | null> {
  const meta = getArtifact(id)
  if (!meta) return null
  if (meta.kind === 'pptx') return readPptxOutline(meta)
  if (meta.kind === 'docx') return readDocxHtml(meta)
  if (meta.kind === 'xlsx') return readXlsxSheets(meta)
  // PDF 是二进制成品，主进程不做文本抽取；返回明确的不支持提示，不让 UI 把 PDF 当 md 读。
  if (meta.kind === 'pdf') return { id: meta.id, kind: 'pdf', missing: false, error: 'PDF 暂不支持内容预览' }

  const read = readArtifact(meta.id)
  if (!read) return { id: meta.id, kind: 'md', missing: true }
  const text = read.bytes.toString('utf8')
  const truncated = text.length > MAX_MD_CHARS
  return {
    id: meta.id,
    kind: 'md',
    missing: false,
    markdown: truncated ? text.slice(0, MAX_MD_CHARS) : text,
    ...(truncated ? { truncated: true } : {})
  }
}

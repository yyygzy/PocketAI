// 文档解析：按 sourceType 分派到对应解析器，统一返回纯文本
// 支持格式：pdf / docx / xlsx / html / url / txt / md（image 由 OCR 链路处理，见 ../ocr.ts）
import fs from 'node:fs'
import path from 'node:path'
import { safeFetch } from '../../net/safe-fetch'
import type { KbSourceType } from '../../../shared/types'

export interface ParseResult {
  text: string
  title: string
  /** 解码兜底提示（如「按 GB18030 解码」）：入库后挂到文档上，让用户知道为什么不是 UTF-8 */
  notice?: string
  /** URL 文档：服务端返回的 ETag / Last-Modified（下次刷新带条件请求） */
  etag?: string
  lastModified?: string
  /** URL 条件请求命中 304：内容未变化，调用方只更新抓取时间、不重建索引 */
  notModified?: boolean
}

/** URL 条件抓取的请求头（来自上次抓取记录的 etag / last-modified） */
export interface UrlConditionalHeaders {
  etag?: string | null
  lastModified?: string | null
}

const TEXT_EXTS = new Set(['.txt', '.md', '.markdown', '.log', '.json'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

/**
 * 按路径/URL 推断源类型；**不认识的扩展名返回 null（不支持）**。
 * 以前这里兜底成 'txt'，于是 `.doc/.ppt/.zip` 会被当文本读成乱码、还标成 ready 进检索；
 * 无扩展名的路径仍按文本处理（README、无后缀日志很常见），其可解码性由 parseText 的二进制检测兜住。
 */
export function detectSourceType(filePathOrUrl: string): KbSourceType | null {
  const lower = filePathOrUrl.toLowerCase()
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    return 'url'
  }
  const ext = path.extname(lower)
  if (!ext) return 'txt'
  if (ext === '.pdf') return 'pdf'
  if (ext === '.docx') return 'docx'
  if (ext === '.xlsx' || ext === '.xls') return 'xlsx'
  if (ext === '.csv') return 'csv'
  if (ext === '.html' || ext === '.htm') return 'html'
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (TEXT_EXTS.has(ext)) return ext === '.md' || ext === '.markdown' ? 'md' : 'txt'
  return null
}

/** 可解码性检测的取样上限：只读头部 8KB 足够判断二进制（NUL 占比 + 非法 UTF-8） */
const BINARY_SNIFF_BYTES = 8192

/**
 * 能否按 UTF-8 纯文本处理。任一命中即判为二进制（拒绝入库）：
 * - NUL 字节占比 > 0.5%：文本文件几乎不含 NUL（UTF-16 存盘也不该按 UTF-8 读）；
 * - 解码后替换字符 U+FFFD 占比 > 2%：多字节序列断裂（GBK 文档会大量出现）。
 * `.doc/.ppt/.zip` 这类容器/二进制格式必然命中，避免被当文本读出乱码入库。
 */
export function isProbablyBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, BINARY_SNIFF_BYTES)
  if (sample.length === 0) return false
  let nul = 0
  for (const b of sample) if (b === 0) nul++
  if (nul / sample.length > 0.005) return true
  // V4-Iter-601：先按 UTF-8 解码并回落 GB18030，再用「解码后」的替换字符占比判二进制。
  // 旧实现直接按 UTF-8 判，纯 GB18030 中文文本几乎全是 U+FFFD，会在 GB18030 兜底前被误拒。
  const { text } = decodeTextWithNotice(sample)
  let bad = 0
  for (const ch of text) if (ch === '\uFFFD') bad++
  // 取样尾部可能切断多字节字符（只丢出 1 个替换字符），所以用比例判断
  return bad > 0 && bad / text.length > 0.02
}

/** 按 UTF-8 解码后替换字符占比超过它，就认为文件不是 UTF-8（中文 Windows 导出的 txt/csv 多为 GB18030） */
const NON_UTF8_SNIFF_RATIO = 0.005

function countReplacementChars(text: string): number {
  let bad = 0
  for (const ch of text) if (ch === '\uFFFD') bad++
  return bad
}

/**
 * 解 UTF-8 文本；替换字符过多时回落 GB18030，并回报一条提示。
 *
 * 为什么必须有：中文 Windows 的记事本/Excel 导出默认 GB18030，按 UTF-8 硬读会得到整篇 U+FFFD，
 * 入库后既不报错也检索不到——比拒绝入库更糟。GB18030 也解不出（二进制）时保持 UTF-8 原样，
 * 交给上层的二进制检测拒绝。
 */
export function decodeTextWithNotice(bytes: Uint8Array): { text: string; notice?: string } {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const utf8 = buf.toString('utf8')
  const badUtf8 = countReplacementChars(utf8)
  if (utf8.length === 0 || badUtf8 / utf8.length <= NON_UTF8_SNIFF_RATIO) return { text: utf8 }

  let gb: string
  try {
    gb = new TextDecoder('gb18030').decode(buf)
  } catch {
    return { text: utf8 } // 运行时不带该编码表：保持原样，别吞错
  }
  if (countReplacementChars(gb) >= badUtf8) return { text: utf8 }
  return {
    text: gb.replace(/^\uFEFF/, ''),
    notice: '该文件不是 UTF-8 编码，已按 GB18030 解码入库（若仍有乱码，请另存为 UTF-8 后重新导入）'
  }
}

/** 主入口：按类型解析 */
export async function parseDocument(
  source: string,
  sourceType: KbSourceType,
  conditional?: UrlConditionalHeaders
): Promise<ParseResult> {
  switch (sourceType) {
    case 'pdf':
      return parsePdf(source)
    case 'docx':
      return parseDocx(source)
    case 'xlsx':
      return parseXlsx(source)
    case 'csv':
      return parseCsv(source)
    case 'html': {
      // 与 txt 同口径：GB18030 的本地 HTML 按 UTF-8 硬读会整篇乱码
      const { text, notice } = decodeTextWithNotice(await fs.promises.readFile(source))
      const parsed = await parseHtml(text, path.basename(source))
      return notice ? { ...parsed, notice } : parsed
    }
    case 'url':
      return parseUrl(source, conditional)
    case 'image':
      // 防御：图片不在此解析（default 分支会把二进制当文本读出乱码），必须走 OCR 链路
      throw new Error('图片文档需通过 OCR 链路解析（知识库需配置 OCR 视觉模型）')
    case 'md':
    case 'txt':
    default:
      return parseText(source)
  }
}

/** 纯文本 / Markdown */
async function parseText(filePath: string): Promise<ParseResult> {
  const buf = await fs.promises.readFile(filePath)
  // 二进制/无法按 UTF-8 解码的文件不硬读：旧版 Office（.doc/.ppt）、压缩包等会被读成乱码入库并标 ready
  if (isProbablyBinary(buf)) {
    throw new Error(
      `「${path.basename(filePath)}」不像 UTF-8 纯文本（可能是旧版 Office 文档、压缩包或其他二进制格式），已拒绝入库。请另存为 PDF 或 DOCX 后再导入`
    )
  }
  const { text, notice } = decodeTextWithNotice(buf)
  return { text, title: path.basename(filePath), ...(notice ? { notice } : {}) }
}

/** PDF → 文本（pdf-parse v2）；知识库走文件路径，聊天附件走同一份字节实现 */
async function parsePdfBytes(data: Uint8Array, fallbackTitle: string): Promise<ParseResult> {
  const { PDFParse } = await import('pdf-parse')
  const parser = new PDFParse({ data })
  try {
    const textResult = await parser.getText()
    let title = fallbackTitle
    try {
      const info = await parser.getInfo() as { info?: { Title?: unknown } } | null | undefined
      const t = info?.info?.Title
      if (typeof t === 'string' && t) title = t
    } catch {
      // 元信息读取失败不影响正文
    }
    return { text: (textResult.text ?? '').trim(), title }
  } finally {
    await parser.destroy()
  }
}

async function parsePdf(filePath: string): Promise<ParseResult> {
  return parsePdfBytes(new Uint8Array(await fs.promises.readFile(filePath)), path.basename(filePath))
}

/** DOCX → 文本（mammoth 转 HTML 再去标签）；buffer 版供聊天附件复用 */
async function parseDocxBytes(bytes: Uint8Array, fallbackTitle: string): Promise<ParseResult> {
  const mammoth = await import('mammoth')
  const result = await mammoth.extractRawText({ buffer: Buffer.from(bytes) })
  return { text: (result.value ?? '').trim(), title: fallbackTitle }
}

async function parseDocx(filePath: string): Promise<ParseResult> {
  return parseDocxBytes(new Uint8Array(await fs.promises.readFile(filePath)), path.basename(filePath))
}

/** XLSX/XLS → 行式「列名: 值」文本（每 sheet 带 # 标题）；字节版供聊天附件复用 */
async function parseXlsxBytes(bytes: Uint8Array, fallbackTitle: string): Promise<ParseResult> {
  const XLSX = await import('xlsx')
  const wb = XLSX.read(Buffer.from(bytes), { type: 'buffer' })
  const parts: string[] = []
  for (const name of wb.SheetNames) {
    const sheet = wb.Sheets[name]
    if (!sheet) continue
    const rows = XLSX.utils.sheet_to_json(sheet, {
      header: 1,
      defval: '',
      blankrows: false
    }) as string[][]
    // 无表头/无数据行 ⇒ 保留平铺 CSV 纯文本回退，不让结构化格式吞掉内容
    parts.push(rowsToStructuredText(rows, name) ?? `# ${name}\n${XLSX.utils.sheet_to_csv(sheet)}`)
  }
  return { text: parts.join('\n\n'), title: fallbackTitle }
}

async function parseXlsx(filePath: string): Promise<ParseResult> {
  return parseXlsxBytes(new Uint8Array(await fs.promises.readFile(filePath)), path.basename(filePath))
}

/**
 * CSV → 行式「列名: 值」文本（文件名作 # 标题，让 chunkMarkdown 的标题节机制带上来源）。
 * 只做 UTF-8 + BOM 剥离 + 引号转义，不猜 GBK：读不出的字节宁可交给用户另存为 UTF-8。
 */
async function parseCsvBytes(bytes: Uint8Array, fallbackTitle: string): Promise<ParseResult> {
  const { text, notice } = decodeTextWithNotice(bytes)
  const raw = text.replace(/^\uFEFF/, '')
  return {
    text: rowsToStructuredText(parseCsvRows(raw), fallbackTitle) ?? raw.trim(),
    title: fallbackTitle,
    ...(notice ? { notice } : {})
  }
}

async function parseCsv(filePath: string): Promise<ParseResult> {
  return parseCsvBytes(new Uint8Array(await fs.promises.readFile(filePath)), path.basename(filePath))
}

/** 支持引号包裹、引号内逗号与双引号转义的 CSV 行解析；空行丢弃 */
function parseCsvRows(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += ch
      continue
    }
    if (ch === '"') {
      // 只有字段开头的引号才算 quoting：字段中段的裸引号（如 `27" 屏`）按普通字符收下，
      // 否则会从中间吃掉后续逗号/换行，把后面几行并成一个字段
      if (field === '') quoted = true
      else field += ch
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (ch !== '\r') field += ch
  }
  if (quoted) {
    throw new Error('[CSV_UNTERMINATED_QUOTE] CSV 中存在未闭合的双引号；请补全引号后重试')
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((r) => r.some((c) => String(c ?? '').trim()))
}

/**
 * 表头 + 数据行 → 每行「列名: 值 | 列名: 值」。
 * 表头重复进每个数据行，保证「关键词 + 表头」落在同一分块；无有效数据行时返回 null 走纯文本回退。
 */
function rowsToStructuredText(rows: string[][], label?: string): string | null {
  if (rows.length < 2) return null
  const header = (rows[0] ?? []).map((c) => String(c ?? '').trim())
  const lines: string[] = []
  if (label) lines.push(`# ${label}`)
  let dataRows = 0
  for (let i = 1; i < rows.length; i++) {
    const cells = rows[i] ?? []
    const pairs: string[] = []
    for (let j = 0; j < header.length; j++) {
      const key = header[j]!
      if (!key) continue
      const val = String(cells[j] ?? '').trim()
      if (val) pairs.push(`${key}: ${val}`)
    }
    if (pairs.length) {
      lines.push(pairs.join(' | '))
      dataRows++
    }
  }
  return dataRows > 0 ? lines.join('\n') : null
}

/**
 * 聊天附件用：不落临时文件，直接按文件名判定类型并从字节提取纯文本。
 * 图片/URL 不走这里（图片直接作为视觉附件，URL 不是本地文件）。
 */
export async function parseDocumentBytes(fileName: string, bytes: Uint8Array): Promise<ParseResult> {
  const type = detectSourceType(fileName)
  const title = path.basename(fileName)
  if (type === null) {
    throw new Error(
      `不支持的文件类型「${path.extname(fileName) || fileName}」：请另存为 PDF 或 DOCX 后再发送`
    )
  }
  if (type === 'image' || type === 'url') throw new Error('该格式不支持作为聊天文档附件解析')
  if (type === 'pdf') return parsePdfBytes(bytes, title)
  if (type === 'docx') return parseDocxBytes(bytes, title)
  if (type === 'xlsx') return parseXlsxBytes(bytes, title)
  if (type === 'csv') return parseCsvBytes(bytes, title)
  const buf = Buffer.from(bytes)
  if (isProbablyBinary(buf)) {
    throw new Error('该文件不像 UTF-8 纯文本（可能是旧版 Office 文档或二进制格式），请另存为 PDF 或 DOCX 后再发送')
  }
  // 与 KB 文件入库同口径：轻度非 UTF-8（如大部分 ASCII + 少量 GBK 中文）的 txt/md/html
  // 按 UTF-8 硬读会静默变成 U+FFFD 乱码附件，走同一套 GB18030 兜底并带上提示
  const { text, notice } = decodeTextWithNotice(buf)
  if (type === 'html') {
    const parsed = await parseHtml(text, title)
    return notice ? { ...parsed, notice } : parsed
  }
  return { text, title, ...(notice ? { notice } : {}) }
}

/** HTML → 文本（cheerio 去标签） */
async function parseHtml(html: string, fallbackTitle: string): Promise<ParseResult> {
  const cheerio = await import('cheerio')
  const $ = cheerio.load(html)
  // 移除脚本/样式/导航等噪声
  $('script,style,nav,footer,header,aside').remove()
  const title = $('title').text().trim() || $('h1').first().text().trim() || fallbackTitle
  const text = $('body').text().replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return { text, title }
}

/** URL → 抓取 HTML → 文本（带上次的 etag / last-modified 时走条件请求） */
async function parseUrl(url: string, conditional?: UrlConditionalHeaders): Promise<ParseResult> {
  // 知识库导入 URL 可由 Agent/外部内容触发，必须走 safeFetch：
  // 拦截内网/环回/云元数据地址（SSRF）、手动逐跳跟随重定向、限制体积与时长
  const headers: Record<string, string> = { 'User-Agent': 'PocketAI/0.1 (knowledge-base)' }
  if (conditional?.etag) headers['If-None-Match'] = conditional.etag
  if (conditional?.lastModified) headers['If-Modified-Since'] = conditional.lastModified
  const res = await safeFetch(url, {
    timeoutMs: 30_000,
    maxBytes: 10 * 1024 * 1024,
    headers
  })
  // 304：内容未变化（只有带了条件头才会出现），把仍有效的 etag/last-modified 回传
  if (res.status === 304) {
    return {
      text: '',
      title: url,
      notModified: true,
      ...(res.headers['etag'] ?? conditional?.etag
        ? { etag: res.headers['etag'] ?? conditional!.etag! }
        : {}),
      ...(res.headers['last-modified'] ?? conditional?.lastModified
        ? { lastModified: res.headers['last-modified'] ?? conditional!.lastModified! }
        : {})
    }
  }
  if (res.status < 200 || res.status >= 300) throw new Error(`抓取 URL 失败: HTTP ${res.status}`)
  const parsed = await parseHtml(res.body.toString('utf8'), res.finalUrl)
  return {
    ...parsed,
    ...(res.headers['etag'] ? { etag: res.headers['etag'] } : {}),
    ...(res.headers['last-modified'] ? { lastModified: res.headers['last-modified'] } : {})
  }
}

// PDF 本地处理工具：合并 / 拆分
//
// 设计口径：
//   - 纯本地处理（pdf-lib，纯 JS），零网络依赖，permission='auto'；
//   - 输入输出都是本地文件路径；
//   - 安全上限：单文件 100MB、合并 20 文件、拆分输出 50 文件；
//   - 默认不覆盖源文件。

import { PDFDocument } from 'pdf-lib'
import * as fs from 'node:fs'
import * as path from 'node:path'

const MAX_INPUT_BYTES = 100 * 1024 * 1024
const MAX_MERGE_FILES = 20
const MAX_SPLIT_OUTPUT = 50
const MAX_TIMEOUT_MS = 60_000

// ─── 合并 ──────────────────────────────────────────────────────

export interface PdfMergeInput {
  /** 要合并的 PDF 文件绝对路径数组（按顺序合并） */
  inputs: string[]
  /** 输出文件绝对路径；省略则用第一个输入的目录，文件名 _merged.pdf */
  output?: string
}

export interface PdfMergeResult {
  ok: true
  output: string
  totalPages: number
  sources: Array<{ file: string; pages: number }>
}

export interface PdfMergeError {
  ok: false
  error: string
}

async function normalizePdfInput(p: string): Promise<string> {
  if (!p || typeof p !== 'string') throw new Error(`无效路径: ${String(p)}`)
  const abs = path.isAbsolute(p) ? p : path.resolve(p)
  const st = await fs.promises.stat(abs).catch(() => null)
  if (!st) throw new Error(`文件不存在: ${abs}`)
  if (!st.isFile()) throw new Error(`不是文件: ${abs}`)
  if (st.size > MAX_INPUT_BYTES) throw new Error(`文件过大 (>100MB): ${abs}`)
  if (!abs.toLowerCase().endsWith('.pdf')) throw new Error(`不是 PDF: ${abs}`)
  return abs
}

export async function mergePdf(input: PdfMergeInput): Promise<PdfMergeResult | PdfMergeError> {
  try {
    if (!input.inputs || input.inputs.length === 0) {
      return { ok: false, error: '至少传入一个 PDF 文件' }
    }
    if (input.inputs.length > MAX_MERGE_FILES) {
      return { ok: false, error: `最多合并 ${MAX_MERGE_FILES} 个文件` }
    }

    const validated = await Promise.all(input.inputs.map(normalizePdfInput))
    const output = input.output
      ? path.isAbsolute(input.output) ? input.output : path.resolve(input.output)
      : path.join(path.dirname(validated[0]!), '_merged.pdf')

    // 用超时守护（pdf-lib 大文件 CPU 密集）
    const timeout = new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error(`PDF 合并超时 (${MAX_TIMEOUT_MS}ms)`)), MAX_TIMEOUT_MS)
    )

    const merged = await Promise.race([doMerge(validated, output), timeout])
    return merged
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

async function doMerge(inputs: string[], output: string): Promise<PdfMergeResult> {
  const doc = await PDFDocument.create()
  const sources: Array<{ file: string; pages: number }> = []
  let totalPages = 0

  for (const file of inputs) {
    const bytes = await fs.promises.readFile(file)
    const src = await PDFDocument.load(bytes)
    const pageCount = src.getPageCount()
    if (pageCount === 0) continue
    const indices = Array.from({ length: pageCount }, (_, i) => i)
    const copied = await doc.copyPages(src, indices)
    for (const page of copied) doc.addPage(page)
    sources.push({ file, pages: pageCount })
    totalPages += pageCount
  }

  const outBytes = await doc.save()
  await fs.promises.mkdir(path.dirname(output), { recursive: true })
  await fs.promises.writeFile(output, outBytes)

  return { ok: true, output, totalPages, sources }
}

// ─── 拆分 ──────────────────────────────────────────────────────

export interface PdfSplitInput {
  /** 输入 PDF 绝对路径 */
  input: string
  /** 页码范围，比如 "1-3" / "5" / "7-" / "1-3, 5, 7-"；1-based */
  range: string
  /** 输出目录；省略则用输入目录，生成 split_*.pdf */
  outputDir?: string
}

export interface PdfSplitResult {
  ok: true
  outputs: Array<{ file: string; pages: number[] }>
  totalInputPages: number
}

export interface PdfSplitError {
  ok: false
  error: string
}

/** 解析 "1-3, 5, 7-" → 多组页码（1-based，含首尾） */
function parseRange(range: string, maxPage: number): number[][] {
  const groups: number[][] = []
  const parts = range.split(',').map(s => s.trim()).filter(Boolean)
  for (const part of parts) {
    const m = part.match(/^(\d+)\s*-\s*(\d*)$/)
    if (m) {
      const start = parseInt(m[1]!, 10)
      const endStr = m[2] ?? ''
      const end = endStr ? parseInt(endStr, 10) : maxPage
      const s = Math.max(1, start)
      const e = Math.min(maxPage, end)
      if (s > e) throw new Error(`无效范围: ${part}`)
      groups.push(Array.from({ length: e - s + 1 }, (_, i) => s + i))
    } else {
      const n = parseInt(part, 10)
      if (!isNaN(n) && n >= 1 && n <= maxPage) groups.push([n])
      else if (!isNaN(n)) throw new Error(`页码越界: ${n} (共 ${maxPage} 页)`)
      else throw new Error(`无效范围: ${part}`)
    }
  }
  return groups
}

export async function splitPdf(input: PdfSplitInput): Promise<PdfSplitResult | PdfSplitError> {
  try {
    const file = await normalizePdfInput(input.input)
    const outDir = input.outputDir
      ? path.isAbsolute(input.outputDir) ? input.outputDir : path.resolve(input.outputDir)
      : path.dirname(file)

    const bytes = await fs.promises.readFile(file)
    const src = await PDFDocument.load(bytes)
    const maxPage = src.getPageCount()
    const groups = parseRange(input.range, maxPage)

    if (groups.length === 0) return { ok: false, error: 'range 未匹配到任何页' }
    if (groups.length > MAX_SPLIT_OUTPUT) {
      return { ok: false, error: `最多拆出 ${MAX_SPLIT_OUTPUT} 个文件` }
    }

    await fs.promises.mkdir(outDir, { recursive: true })
    const outputs: Array<{ file: string; pages: number[] }> = []
    const baseName = path.basename(file, path.extname(file))

    for (let i = 0; i < groups.length; i++) {
      const pageNums = groups[i]!
      const indices = pageNums.map(n => n - 1) // 转 0-based
      const outDoc = await PDFDocument.create()
      const copied = await outDoc.copyPages(src, indices)
      for (const page of copied) outDoc.addPage(page)
      const outBytes = await outDoc.save()
      const outPath = path.join(outDir, `${baseName}_split_${i + 1}.pdf`)
      await fs.promises.writeFile(outPath, outBytes)
      outputs.push({ file: outPath, pages: pageNums })
    }

    return { ok: true, outputs, totalInputPages: maxPage }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

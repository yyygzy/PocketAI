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

/** Windows 路径大小写不敏感，比较"是否同一文件"时统一小写 */
function pathKey(p: string): string {
  const abs = path.resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

const MAX_WRITE_CANDIDATES = 1000

/**
 * 体检第三批 E5：输出绝不静默覆盖——既不覆盖任何输入文件，也不覆盖已存在的输出。
 * 用 `wx` 独占创建做原子占位：撞名就换 `_1` / `_2` / … 后缀再试，拿到占位才写字节。
 * 返回最终实际落盘路径（调用方要把它回给模型，不能谎报成 desired 名）。
 */
async function writeUniquePdf(desired: string, bytes: Uint8Array, forbidden: Set<string>): Promise<string> {
  const ext = path.extname(desired)
  const stem = desired.slice(0, desired.length - ext.length)
  for (let i = 0; i < MAX_WRITE_CANDIDATES; i++) {
    const candidate = i === 0 ? desired : `${stem}_${i}${ext}`
    if (forbidden.has(pathKey(candidate))) continue
    let handle: fs.promises.FileHandle | undefined
    try {
      handle = await fs.promises.open(candidate, 'wx')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw e
    }
    try {
      await handle.writeFile(bytes)
      await handle.close()
    } catch (e) {
      // 独占占位已创建：写失败（如 ENOSPC）不能留下 0 字节/半截输出文件
      try { await handle.close() } catch {}
      try { await fs.promises.unlink(candidate) } catch {}
      throw e
    }
    return path.resolve(candidate)
  }
  throw new Error(`输出路径冲突过多，无法为 ${desired} 找到可用文件名`)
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

    // 用超时守护（pdf-lib 大文件 CPU 密集）；无论成功还是失败都要清掉定时器，
    // 否则合完还会挂一个 60s 的 timer 占着事件循环（超时那次则由 finally 兜底）。
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error(`PDF 合并超时 (${MAX_TIMEOUT_MS}ms)`)), MAX_TIMEOUT_MS)
    })

    try {
      return await Promise.race([doMerge(validated, output), timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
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
  const forbidden = new Set(inputs.map(pathKey))
  const finalOutput = await writeUniquePdf(output, outBytes, forbidden)

  return { ok: true, output: finalOutput, totalPages, sources }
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
      // 页码 1-based：0-3 不能静默当成 1-3（与单页 "0" 报越界保持一致）
      if (start < 1) throw new Error(`无效范围: ${part}`)
      const endStr = m[2] ?? ''
      const end = endStr ? parseInt(endStr, 10) : maxPage
      const s = start
      const e = Math.min(maxPage, end)
      if (s > e) throw new Error(`无效范围: ${part}`)
      groups.push(Array.from({ length: e - s + 1 }, (_, i) => s + i))
    } else {
      // 单页必须是纯数字：2abc / 1-3-5 之类残渣不能靠 parseInt 前缀悄悄吞掉
      if (!/^\d+$/.test(part)) throw new Error(`无效范围: ${part}`)
      const n = parseInt(part, 10)
      if (n >= 1 && n <= maxPage) groups.push([n])
      else throw new Error(`页码越界: ${n} (共 ${maxPage} 页)`)
    }
  }
  return groups
}

export async function splitPdf(input: PdfSplitInput): Promise<PdfSplitResult | PdfSplitError> {
  const written: string[] = []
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
    // 体检第三批 E5：拆分输出绝不能覆盖输入源（同名 baseName 恰好撞上 input 的情况）
    const forbidden = new Set([pathKey(file)])

    for (let i = 0; i < groups.length; i++) {
      const pageNums = groups[i]!
      const indices = pageNums.map(n => n - 1) // 转 0-based
      const outDoc = await PDFDocument.create()
      const copied = await outDoc.copyPages(src, indices)
      for (const page of copied) outDoc.addPage(page)
      const outBytes = await outDoc.save()
      const desired = path.join(outDir, `${baseName}_split_${i + 1}.pdf`)
      const outPath = await writeUniquePdf(desired, outBytes, forbidden)
      written.push(outPath)
      forbidden.add(pathKey(outPath))
      outputs.push({ file: outPath, pages: pageNums })
    }

    return { ok: true, outputs, totalInputPages: maxPage }
  } catch (e) {
    // 中途失败不留半截拆分结果：否则重试会生成 _2 副本，用户分不清哪份完整
    for (const p of written) {
      try { await fs.promises.unlink(p) } catch {}
    }
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

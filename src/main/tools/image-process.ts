// 图片本地处理工具：压缩 / 缩放 / 格式互转 / 批量
//
// 设计口径：
//   - 纯本地处理（sharp，原生模块），零网络依赖，permission='auto'；
//   - 输入输出都是本地文件路径，不返回 base64（避免占内存）；
//   - 默认**不覆盖**源文件，生成新文件（文件名自动加后缀）；
//   - 安全上限：单图 50MB 输入、输出 30MB、像素 4096×4096；
//   - 支持格式：JPG / PNG / WebP / HEIF / TIFF / GIF（sharp 原生覆盖）。
import sharp from 'sharp'
import * as path from 'node:path'
import * as fs from 'node:fs'

const MAX_INPUT_BYTES = 50 * 1024 * 1024
const MAX_OUTPUT_BYTES = 30 * 1024 * 1024
const MAX_DIM = 4096
const MAX_BATCH_ITEMS = 20
const MAX_BATCH_CONCURRENCY = 2
const SUPPORTED_FORMATS = new Set(['jpeg', 'jpg', 'png', 'webp', 'heif', 'tiff', 'gif', 'avif'])
const EXT_TO_FMT: Record<string, string> = {
  '.jpg': 'jpeg', '.jpeg': 'jpeg', '.png': 'png',
  '.webp': 'webp', '.heif': 'heif', '.heic': 'heif',
  '.tiff': 'tiff', '.tif': 'tiff', '.gif': 'gif', '.avif': 'avif'
}

interface ResizeOp {
  type: 'resize'
  /** 目标宽度（像素），undefined 则按高度等比 */
  width?: number
  /** 目标高度（像素），undefined 则按宽度等比 */
  height?: number
  /** 缩放下限策略：不放大、cover 裁剪、contain 留边 */
  fit?: 'inside' | 'cover' | 'contain'
}
interface CompressOp {
  type: 'compress'
  /** 目标质量 1-100，默认 80 */
  quality?: number
  /** 输出格式，省略则保持原格式 */
  format?: 'jpeg' | 'png' | 'webp' | 'avif'
}
interface ConvertOp {
  type: 'convert'
  /** 目标格式（jpg 为 jpeg 别名） */
  format: 'jpeg' | 'jpg' | 'png' | 'webp' | 'heif' | 'tiff' | 'gif' | 'avif'
  /** 可选质量参数 1-100 */
  quality?: number
}
type Op = ResizeOp | CompressOp | ConvertOp

export interface ImageProcessInput {
  /** 输入文件的绝对路径 */
  input: string
  /** 可选输出路径；省略则在源文件旁生成加后缀的新文件 */
  output?: string
  /** 要执行的操作链，按顺序依次应用 */
  operations: Op[]
  /** 批量：多文件数组（每个元素结构同单文件） */
  batch?: Array<{ input: string; output?: string; operations: Op[] }>
}

export interface ImageProcessResult {
  ok: true
  output: string
  /** 处理后图片宽高（像素） */
  width: number
  height: number
  /** 输出文件大小（字节） */
  sizeBytes: number
  /** 从源文件到输出的压缩比（outputSize / inputSize） */
  ratio: number
  /** 实际应用的格式 */
  format: string
}

function bad(msg: string): Error {
  return new Error(`[IMAGE_INVALID] ${msg}`)
}

function safeExt(p: string): string {
  return EXT_TO_FMT[path.extname(p).toLowerCase()] ?? ''
}

function validateFile(p: string): void {
  if (!p) throw bad('input 不能为空')
  if (!path.isAbsolute(p)) throw bad(`input 必须是绝对路径：${p}`)
  if (!fs.existsSync(p)) throw bad(`文件不存在：${p}`)
  const stat = fs.statSync(p)
  if (!stat.isFile()) throw bad(`不是文件：${p}`)
  if (stat.size > MAX_INPUT_BYTES) {
    throw bad(`输入文件 ${Math.ceil(stat.size / 1024 / 1024)}MB 超过 ${MAX_INPUT_BYTES / 1024 / 1024}MB 上限`)
  }
  const fmt = safeExt(p)
  if (!fmt) throw bad(`不支持的图片格式：${path.extname(p)}`)
}

function validateOps(ops: Op[]): void {
  if (!Array.isArray(ops) || ops.length === 0) throw bad('operations 不能为空数组')
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!
    if (!op || typeof op !== 'object' || !('type' in op)) throw bad(`operations[${i}] 缺少 type`)
    switch (op.type) {
      case 'resize': {
        if (op.width === undefined && op.height === undefined) throw bad(`operations[${i}]: resize 需要 width 或 height 至少一项`)
        if (op.width !== undefined && (!Number.isInteger(op.width) || op.width < 1 || op.width > MAX_DIM)) throw bad(`operations[${i}]: width 超出 1-${MAX_DIM}`)
        if (op.height !== undefined && (!Number.isInteger(op.height) || op.height < 1 || op.height > MAX_DIM)) throw bad(`operations[${i}]: height 超出 1-${MAX_DIM}`)
        if (op.fit && !['inside', 'cover', 'contain'].includes(op.fit)) {
          throw bad(`operations[${i}]: fit 必须是 inside/cover/contain`)
        }
        break
      }
      case 'compress': {
        if (op.quality !== undefined && (!Number.isInteger(op.quality) || op.quality < 1 || op.quality > 100)) {
          throw bad(`operations[${i}]: quality 超出 1-100`)
        }
        if (op.format && !SUPPORTED_FORMATS.has(op.format)) {
          throw bad(`operations[${i}]: 不支持的格式 ${op.format}`)
        }
        break
      }
      case 'convert': {
        if (!SUPPORTED_FORMATS.has(op.format)) throw bad(`operations[${i}]: 不支持的格式 ${op.format}`)
        // convert 的 quality 与 compress 同口径校验（convert 也会覆盖后续 encode 的质量）
        if (op.quality !== undefined && (!Number.isInteger(op.quality) || op.quality < 1 || op.quality > 100)) {
          throw bad(`operations[${i}]: quality 超出 1-100`)
        }
        break
      }
      default:
        throw bad(`operations[${i}]: 未知 type ${(op as { type: string }).type}`)
    }
  }
}

/** 给源文件生成加后缀的输出路径，源.jpg → 源_optimized.jpg */
function deriveOutputPath(input: string, finalFmt: string): string {
  const extMap: Record<string, string> = {
    jpeg: '.jpg', png: '.png', webp: '.webp', heif: '.heif',
    tiff: '.tiff', gif: '.gif', avif: '.avif'
  }
  const ext = extMap[finalFmt] ?? path.extname(input)
  const dir = path.dirname(input)
  const base = path.basename(input, path.extname(input))
  let suffix = 1
  let candidate = path.join(dir, `${base}_optimized${ext}`)
  while (fs.existsSync(candidate)) {
    // 与 writeUniqueImage 同口径：碰撞过多直接报错，不能在同步主进程里无限循环
    if (suffix > MAX_WRITE_CANDIDATES) {
      throw bad(`输出路径冲突过多，无法为 ${input} 找到可用文件名`)
    }
    candidate = path.join(dir, `${base}_optimized_${suffix}${ext}`)
    suffix++
  }
  return candidate
}

/** Windows 路径大小写不敏感，比较"是否同一文件"时统一小写 */
function pathKey(p: string): string {
  const abs = path.resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

const MAX_WRITE_CANDIDATES = 1000

/**
 * 与 PDF 工具（E5）同口径：输出绝不静默覆盖——既不覆盖输入源，也不覆盖已存在的文件。
 * 用 `wx` 独占创建做原子占位，撞名就换 `_1` / `_2` … 后缀再试。
 */
function writeUniqueImage(desired: string, bytes: Buffer, forbidden: Set<string>): string {
  fs.mkdirSync(path.dirname(desired), { recursive: true })
  const ext = path.extname(desired)
  const stem = desired.slice(0, desired.length - ext.length)
  for (let i = 0; i < MAX_WRITE_CANDIDATES; i++) {
    const candidate = i === 0 ? desired : `${stem}_${i}${ext}`
    if (forbidden.has(pathKey(candidate))) continue
    let fd: number
    try {
      fd = fs.openSync(candidate, 'wx')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw e
    }
    try {
      fs.writeFileSync(fd, bytes)
      fs.closeSync(fd)
    } catch (e) {
      // `wx` 占位已创建：写失败不能留下 0 字节/半截输出文件
      try { fs.closeSync(fd) } catch {}
      try { fs.unlinkSync(candidate) } catch {}
      throw e
    }
    return path.resolve(candidate)
  }
  throw bad(`输出路径冲突过多，无法为 ${desired} 找到可用文件名`)
}

async function processOne(input: string, operations: Op[], output?: string): Promise<ImageProcessResult> {
  validateFile(input)
  validateOps(operations)
  const inputSize = fs.statSync(input).size

  // 最后一个 convert / compress 决定输出格式，否则用输入格式；jpg 归一化为 jpeg
  // （extMap 与终态 encode 只认 jpeg，否则用户显式要求 jpg 会被静默忽略并按输入格式输出）
  let finalFmt = safeExt(input)
  const normalizeFmt = (fmt: string): string => (fmt === 'jpg' ? 'jpeg' : fmt)
  for (const op of operations) {
    if (op.type === 'convert') finalFmt = normalizeFmt(op.format)
    else if (op.type === 'compress' && op.format) finalFmt = normalizeFmt(op.format)
  }

  const outPath = output ?? deriveOutputPath(input, finalFmt)

  // sharp 链式管道
  let pipe = sharp(input)

  let compressQuality = 80
  for (const op of operations) {
    switch (op.type) {
      case 'resize': {
        pipe = pipe.resize({
          width: op.width,
          height: op.height,
          fit: op.fit ?? 'inside',
          withoutEnlargement: true,
          kernel: 'mitchell' as const
        })
        break
      }
      case 'compress': {
        compressQuality = op.quality ?? compressQuality
        break
      }
      case 'convert': {
        compressQuality = op.quality ?? compressQuality
        break
      }
    }
  }

  // 终态 encode
  switch (finalFmt) {
    case 'jpeg': pipe = pipe.jpeg({ quality: compressQuality, mozjpeg: true }); break
    case 'png': pipe = pipe.png({ quality: compressQuality, palette: compressQuality < 95 }); break
    case 'webp': pipe = pipe.webp({ quality: compressQuality }); break
    case 'avif': pipe = pipe.avif({ quality: compressQuality }); break
    case 'heif': pipe = pipe.heif({ quality: compressQuality, compression: 'hevc' }); break
    case 'tiff': pipe = pipe.tiff({ quality: compressQuality }); break
    case 'gif': pipe = pipe.gif(); break
    default: break // 未知格式，让 sharp 按输入格式输出
  }

  const outBuf = await pipe.toBuffer()
  if (outBuf.length > MAX_OUTPUT_BYTES) {
    throw bad(`输出文件 ${Math.ceil(outBuf.length / 1024 / 1024)}MB 超过 ${MAX_OUTPUT_BYTES / 1024 / 1024}MB 上限（原文件 ${Math.ceil(inputSize / 1024)}KB，可能是输入本来就已优化过，再压意义不大）`)
  }

  const finalOutPath = writeUniqueImage(outPath, outBuf, new Set([pathKey(input)]))

  const meta = await sharp(outBuf).metadata()
  return {
    ok: true,
    output: finalOutPath,
    width: meta.width ?? 0,
    height: meta.height ?? 0,
    sizeBytes: outBuf.length,
    ratio: inputSize > 0 ? +(outBuf.length / inputSize).toFixed(3) : 1,
    format: meta.format ?? finalFmt
  }
}

/** 有界并发执行，结果按输入顺序回填；任一失败则整体拒绝（与 Promise.all 口径一致）。 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++
      if (index >= items.length) break
      results[index] = await worker(items[index]!, index)
    }
  })
  await Promise.all(runners)
  return results
}

export async function runImageProcess(input: ImageProcessInput): Promise<ImageProcessResult | ImageProcessResult[]> {
  if (input.batch && Array.isArray(input.batch) && input.batch.length > 0) {
    // 体检第三批 E6：单图输出可能到 30MB，无限并发会把所有 outBuf 同时驻留内存。
    // 先卡死条目数，再用小并发池顺序回填结果，避免批量入口把内存打爆。
    if (input.batch.length > MAX_BATCH_ITEMS) {
      throw bad(`batch 最多 ${MAX_BATCH_ITEMS} 项，当前 ${input.batch.length} 项`)
    }
    return mapWithConcurrency(input.batch, MAX_BATCH_CONCURRENCY, (b) =>
      processOne(b.input, b.operations, b.output)
    )
  }
  return processOne(input.input, input.operations, input.output)
}

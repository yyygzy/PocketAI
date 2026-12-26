// ZIP 本地处理工具：打包 / 解压
//
// 设计口径：
//   - 纯本地（archiver ^6 + unzipper ^0.12，均已装），零网络依赖，permission='auto'
//   - 输入输出都是本地文件路径
//   - 安全上限：打包 100 文件 / 200MB；解压单文件 200MB / 防 zip bomb
//   - 默认不覆盖；同名输出文件自动加 .1 / .2 后缀

// archiver v6 是纯 CJS：module.exports = create（callable function + .create 方法）。
// Node ESM 加载 CJS 时，import * as 拿到的是 namespace object：
//   archiverModule.default = CJS 的 module.exports（callable function）
//   archiverModule.create  = undefined（ESM 不复制 function 自身属性）
// 所以必须用 archiverModule.default（或者 archiverModule.default.create）。
// @types/archiver v8 声明残缺（没 default export、没 callable、没 create），用 any cast。
import * as archiverModule from 'archiver'
import unzipper from 'unzipper'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Transform } from 'node:stream'

const archiverFn: any = (archiverModule as any).default || archiverModule
const createArchiver: any = archiverFn.create || archiverFn

const MAX_CREATE_FILES = 100
const MAX_CREATE_TOTAL_BYTES = 200 * 1024 * 1024 // 200 MB
const MAX_EXTRACT_BYTES_PER_FILE = 200 * 1024 * 1024
const MAX_EXTRACT_TOTAL_BYTES = 500 * 1024 * 1024 // 解压总上限 500MB

// ─── 打包 ──────────────────────────────────────────────────────

export interface ArchiveCreateInput {
  /** 要打包的文件/目录绝对路径数组。目录会递归加入其全部内容。 */
  inputs: string[]
  /** 输出 .zip 绝对路径。省略则在第一个输入文件旁生成 archive_<timestamp>.zip */
  output?: string
  /** 可选，归档内的根目录名（默认直接将文件平铺进 zip 根） */
  rootName?: string
}

export interface ArchiveCreateResult {
  ok: true
  output: string
  totalFiles: number
  totalBytes: number
  sources: Array<{ path: string; files: number; bytes: number }>
}

export interface ArchiveCreateError {
  ok: false
  error: string
}

function resolveOutputZip(p: string | undefined, firstInput: string): string {
  if (p) return p
  const dir = path.dirname(path.resolve(firstInput))
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  return path.join(dir, `archive_${ts}.zip`)
}

function findNonConflictingOutput(output: string): string {
  if (!fs.existsSync(output)) return output
  const ext = path.extname(output) // .zip
  const base = output.slice(0, -ext.length)
  for (let i = 1; i <= 100; i++) {
    const candidate = `${base}.${i}${ext}`
    if (!fs.existsSync(candidate)) return candidate
  }
  throw new Error(`无法为输出文件找到可用名字：${output}`)
}

interface WalkResult {
  files: Array<{ abs: string; arcname: string; bytes: number }>
  totalBytes: number
}

function walkTree(absPath: string, arcPrefix: string): WalkResult {
  const stat = fs.statSync(absPath)
  const files: WalkResult['files'] = []
  let totalBytes = 0

  if (stat.isFile()) {
    files.push({ abs: absPath, arcname: path.posix.join(arcPrefix, path.basename(absPath)), bytes: stat.size })
    totalBytes += stat.size
    return { files, totalBytes }
  }

  if (stat.isDirectory()) {
    const stack: Array<{ abs: string; arc: string }> = [{ abs: absPath, arc: arcPrefix }]
    while (stack.length > 0) {
      const cur = stack.pop()!
      const entries = fs.readdirSync(cur.abs, { withFileTypes: true })
      for (const ent of entries) {
        const abs = path.join(cur.abs, ent.name)
        const arc = path.posix.join(cur.arc, ent.name)
        if (ent.isDirectory()) {
          stack.push({ abs, arc })
        } else if (ent.isFile()) {
          const sz = fs.statSync(abs).size
          files.push({ abs, arcname: arc, bytes: sz })
          totalBytes += sz
        }
      }
    }
  }
  return { files, totalBytes }
}

export async function createZip(input: ArchiveCreateInput): Promise<ArchiveCreateResult | ArchiveCreateError> {
  try {
    if (!input.inputs || input.inputs.length === 0) throw new Error('至少指定一个 input 路径')
    if (input.inputs.length > MAX_CREATE_FILES) throw new Error(`最多支持 ${MAX_CREATE_FILES} 个输入项`)

    // 1. 展开文件
    const allFiles: WalkResult['files'] = []
    const sources: ArchiveCreateResult['sources'] = []
    let grandTotal = 0

    for (const raw of input.inputs) {
      const abs = path.resolve(raw)
      if (!fs.existsSync(abs)) throw new Error(`输入路径不存在: ${raw}`)
      const stat = fs.statSync(abs)
      const arcPrefix = input.rootName ?? (stat.isDirectory() ? path.basename(abs) : '')
      const walked = walkTree(abs, arcPrefix)
      allFiles.push(...walked.files)
      grandTotal += walked.totalBytes
      sources.push({ path: raw, files: walked.files.length, bytes: walked.totalBytes })
    }

    if (allFiles.length === 0) throw new Error('没有可打包的文件')
    if (allFiles.length > MAX_CREATE_FILES) throw new Error(`展开后文件数超过上限 ${MAX_CREATE_FILES}（实际 ${allFiles.length}）`)
    if (grandTotal > MAX_CREATE_TOTAL_BYTES) throw new Error(`总大小超过上限 200MB（实际 ${(grandTotal / 1024 / 1024).toFixed(1)}MB）`)

    // 不同输入目录下可能有同名文件：去重命名避免 zip 内条目相互覆盖（解压时后者静默盖掉前者）
    const usedArc = new Set<string>()
    for (const f of allFiles) {
      if (!usedArc.has(f.arcname)) {
        usedArc.add(f.arcname)
        continue
      }
      // V4-Iter-607：只在最后一个 '/' 之后的文件名里找扩展名，
      // 否则父目录含点（a.b/readme）会把重命名拼到目录段上（a_2.b/readme）
      const slash = f.arcname.lastIndexOf('/')
      const dot = slash < 0 ? f.arcname.lastIndexOf('.') : f.arcname.lastIndexOf('.', slash)
      const hasExt = dot > Math.max(slash, 0)
      const base = hasExt ? f.arcname.slice(0, dot) : f.arcname
      const ext = hasExt ? f.arcname.slice(dot) : ''
      let n = 2
      while (usedArc.has(`${base}_${n}${ext}`)) n++
      f.arcname = `${base}_${n}${ext}`
      usedArc.add(f.arcname)
    }

    // 2. 写出 zip
    const outRaw = resolveOutputZip(input.output, input.inputs[0]!)
    const outPath = findNonConflictingOutput(path.resolve(outRaw!))

    try {
      await new Promise<void>((resolve, reject) => {
        const output = fs.createWriteStream(outPath)
        const archive = createArchiver('zip', { zlib: { level: 9 } } as any)
        // 输出流也可能异步报 ENOENT / ENOSPC / EACCES：不监听会变成主进程未捕获异常且 Promise 永挂
        const fail = (e: Error) => {
          archive.abort()
          output.destroy()
          reject(e)
        }
        output.on('close', () => resolve())
        output.on('error', fail)
        archive.on('error', fail)
        archive.on('warning', (e: any) => {
          if (e.code !== 'ENOENT') fail(e)
        })
        archive.pipe(output)
        for (const f of allFiles) {
          archive.file(f.abs, { name: f.arcname })
        }
        archive.finalize()
      })
    } catch (e) {
      // 失败不留半截 zip：既占磁盘又占用 findNonConflictingOutput 的碰撞序号
      try { fs.rmSync(outPath, { force: true }) } catch {}
      throw e
    }

    return {
      ok: true,
      output: outPath,
      totalFiles: allFiles.length,
      totalBytes: grandTotal,
      sources,
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

// ─── 解压 ──────────────────────────────────────────────────────

export interface ArchiveExtractInput {
  /** 要解压的 .zip 绝对路径 */
  input: string
  /** 输出目录绝对路径。省略则用 input 同级、去掉 .zip 后缀的目录 */
  outputDir?: string
  /** 是否允许覆盖已存在文件（默认 false，存在即报错） */
  overwrite?: boolean
}

export interface ArchiveExtractResult {
  ok: true
  outputDir: string
  totalFiles: number
  totalBytes: number
}

export interface ArchiveExtractError {
  ok: false
  error: string
}

/** 防 zip slip：条目绝对路径必须在 outputDir 内 */
function isWithinDir(entryAbs: string, dir: string): boolean {
  const rel = path.relative(dir, entryAbs)
  // 只拒绝真正的上一级（'..' 本身或以 '../' 开头）：此前 startsWith('..') 会把
  // 合法文件名 '..notes.txt' 误判成 zip slip
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

export async function extractZip(input: ArchiveExtractInput): Promise<ArchiveExtractResult | ArchiveExtractError> {
  // 体检第四批 G5：解压走 staging 目录，全部成功后 fs.rename 原子搬去目标目录。
  // 中途出错时 catch 里 rm staging，避免目标目录留下半成品文件。
  let staging: string | undefined
  try {
    const absInput = path.resolve(input.input)
    if (!fs.existsSync(absInput)) throw new Error(`zip 文件不存在: ${input.input}`)
    const stat = fs.statSync(absInput)
    if (stat.size > MAX_CREATE_TOTAL_BYTES) throw new Error(`zip 文件过大（上限 200MB，实际 ${(stat.size / 1024 / 1024).toFixed(1)}MB）`)

    const outRaw = input.outputDir
      ? path.resolve(input.outputDir)
      : /\.zip$/i.test(absInput)
        ? absInput.replace(/\.zip$/i, '')
        : // 非 .zip 命名的输入不能直接去掉后缀：outRaw 会等于源文件本身，
          // overwrite=true 时会把正在解压的源包删掉换成目录
          `${absInput}_extracted`

    // staging 用唯一名：固定 `<out>.staging` 会先 rmSync 掉用户恰好同名的真实目录；
    // pid+Date.now 在同一毫秒并发调用仍会撞名，用 mkdtempSync 独占创建
    fs.mkdirSync(path.dirname(outRaw), { recursive: true })
    staging = fs.mkdtempSync(path.join(path.dirname(outRaw), `.${path.basename(outRaw)}.staging-`))

    const overwrite = input.overwrite === true
    let totalFiles = 0
    let totalBytes = 0
    const seen = new Set<string>()

    const directory = await unzipper.Open.file(absInput)
    for (const entry of directory.files) {
      // 跳过目录条目
      if (entry.type === 'Directory') continue
      if (entry.type !== 'File') continue
      if (entry.path.startsWith('__MACOSX/')) continue // macOS 冗余元数据
      if (seen.has(entry.path)) continue // 防重复条目
      seen.add(entry.path)

      // 单文件大小先过粗筛（zip bomb：header 里声明的 uncompressed size）
      if ((entry as any).uncompressedSize > MAX_EXTRACT_BYTES_PER_FILE) {
        throw new Error(`条目过大（上限 200MB）：${entry.path}`)
      }
      if (totalBytes + (entry as any).uncompressedSize > MAX_EXTRACT_TOTAL_BYTES) {
        throw new Error(`解压总量超过上限 500MB`)
      }

      const targetInStaging = path.resolve(staging, entry.path)
      if (!isWithinDir(targetInStaging, staging)) {
        throw new Error(`非法路径（zip slip）：${entry.path}`)
      }

      // 同名冲突：用最终目标目录 outRaw 检查（staging 里不会有冲突）
      const finalTarget = path.resolve(outRaw, entry.path)
      if (fs.existsSync(finalTarget) && !overwrite) {
        throw new Error(`目标文件已存在（置 overwrite=true 可覆盖）：${finalTarget}`)
      }

      fs.mkdirSync(path.dirname(targetInStaging), { recursive: true })
      //  zip 头声明的 uncompressedSize 可伪造，且损坏的 deflate 流会让 entry.stream() 发 error；
      //  两处都收进 Promise，并按实际写出的字节数截断，防止解压炸弹与未捕获流异常打挂主进程。
      let written = 0
      const limiter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          written += chunk.length
          if (written > MAX_EXTRACT_BYTES_PER_FILE) {
            cb(new Error(`条目实际大小超过上限 200MB：${entry.path}`))
          } else if (totalBytes + written > MAX_EXTRACT_TOTAL_BYTES) {
            cb(new Error('解压总量超过上限 500MB'))
          } else {
            cb(null, chunk)
          }
        }
      })
      await new Promise<void>((resolve, reject) => {
        const src = entry.stream()
        const out = fs.createWriteStream(targetInStaging)
        const fail = (e: Error) => {
          src.destroy()
          limiter.destroy()
          out.destroy()
          reject(e)
        }
        src.on('error', fail)
        limiter.on('error', fail)
        out.on('error', fail)
        // Windows 上目录 rename 要求内部文件句柄已关闭：等 'close' 而非 'finish'
        out.on('close', () => resolve())
        src.pipe(limiter).pipe(out)
      })

      totalFiles++
      const sz = fs.statSync(targetInStaging).size
      totalBytes += sz
      if (totalFiles > 10000) throw new Error('zip 条目过多（上限 10000）')
    }

    // 全部解压完毕 → 原子搬进最终目录；overwrite 时先把旧目录改名到同盘备份，
    // rename 失败可回滚，避免先 rm 旧目录后 rename 失败导致用户数据永久丢失
    let backup: string | undefined
    if (fs.existsSync(outRaw)) {
      if (!overwrite) {
        throw new Error(`目标目录已存在（置 overwrite=true 可覆盖）：${outRaw}`)
      }
      backup = fs.mkdtempSync(path.join(path.dirname(outRaw), `.${path.basename(outRaw)}.backup-`))
      fs.rmSync(backup, { recursive: true, force: true })
      await fs.promises.rename(outRaw, backup)
    }
    try {
      await fs.promises.rename(staging, outRaw)
      staging = undefined // rename 成功，不再需要 catch 清理
    } catch (e) {
      if (backup) await fs.promises.rename(backup, outRaw).catch(() => {})
      throw e
    }
    if (backup) await fs.promises.rm(backup, { recursive: true, force: true }).catch(() => {})

    return { ok: true, outputDir: outRaw, totalFiles, totalBytes }
  } catch (e) {
    // 体检第四批 G5：失败时必须清 staging，不能留下半成品
    if (staging) {
      try { fs.rmSync(staging, { recursive: true, force: true }) } catch {}
    }
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

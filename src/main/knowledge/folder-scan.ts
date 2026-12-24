// 文件夹批量导入：递归扫描目录，按扩展名过滤出知识库支持的文档路径。
// 安全边界：跳过隐藏目录/文件（. 开头）、node_modules、符号链接（防循环），
// 单文件大小与单次导入数量有硬上限，防止误选超大目录拖垮入库队列。
import fs from 'node:fs'
import path from 'node:path'

/** 与 KB_DOC_ADD_FILE 文件对话框 filters 对齐的可导入扩展名 */
export const KB_IMPORT_EXTS = new Set([
  '.pdf', '.docx', '.xlsx', '.xls', '.html', '.htm',
  '.txt', '.md', '.markdown', '.csv', '.json',
  '.png', '.jpg', '.jpeg', '.webp', '.gif'
])

/** 图片扩展名子集：仅 KB 配置了 OCR 视觉模型时才导入，否则扫描时跳过 */
export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

/** 单文件上限：解析器会把整个文件读进内存（pdf-parse/XLSX.readFile），50MB 已覆盖常规文档 */
export const KB_MAX_FILE_BYTES = 50 * 1024 * 1024
/** 单次导入文件数上限：入库为顺序队列，超量会被截断并在结果中标记 */
export const KB_MAX_FILES_PER_IMPORT = 500

/** 显式排除的目录名（隐藏项已按 . 前缀统一排除，此处补充常见大目录） */
const IGNORED_DIRS = new Set(['node_modules', '__pycache__', 'target', 'dist', 'out'])

export interface FolderScanOptions {
  /** 只收 mtimeMs 严格大于该值的文件（增量刷新的水位线）；不传 = 不限 */
  sinceMs?: number
  /** 最多返回多少个文件，默认 KB_MAX_FILES_PER_IMPORT；传 Infinity 表示不设上限（由调用方自己分批） */
  maxFiles?: number
}

export interface FolderScanResult {
  /** 命中的可导入文件绝对路径（按 mtime 升序、路径升序排列，便于增量分页） */
  files: string[]
  /** 因扩展名/大小被跳过的文件数（仅统计文件，不含目录） */
  skippedCount: number
  /** 满足 sinceMs 过滤的文件数超过 maxFiles 被截断时为 true */
  truncated: boolean
  /** 扫描到的可导入文件总数（应用 sinceMs 过滤前，不受 maxFiles 影响） */
  matchedCount: number
}

/**
 * 递归扫描目录下可导入的文档（同步 fs，目录遍历开销远小于后续入库）。
 * @param includeImages 是否收图片文件（KB 已配置 OCR 视觉模型时为 true；
 *                      false 时图片计入 skippedCount，避免批量入库全部报错）
 * @param options sinceMs 先按 mtime 过滤再截断（避免大量未变更文件占满上限把新文件挤掉）；
 *                结果按 mtime 升序 + 路径升序排列，截断时优先返回更早的文件
 * 目录不存在/不可读时抛错由调用方处理；空目录返回空结果。
 */
export function scanFolderFiles(
  dir: string,
  includeImages: boolean,
  options: FolderScanOptions = {}
): FolderScanResult {
  const sinceMs = options.sinceMs
  // 非有限数（NaN/undefined）不能直接进 Math.floor：会得到 NaN，导致 truncated 恒 false 且 slice 返回空数组
  // （表现为「扫到一堆文件却返回空列表、还不标截断」）。非法值回落默认上限，Infinity 保持不设上限。
  const rawMaxFiles = options.maxFiles ?? KB_MAX_FILES_PER_IMPORT
  const maxFiles =
    rawMaxFiles === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : Number.isFinite(rawMaxFiles)
        ? Math.max(1, Math.floor(rawMaxFiles))
        : KB_MAX_FILES_PER_IMPORT
  const matched: Array<{ full: string; mtimeMs: number }> = []
  let skippedCount = 0

  const walk = (current: string, isTop: boolean): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch (e) {
      // 子目录无权限等读取失败直接跳过；但顶层目录读不到必须抛错，
      // 否则会把「目录被删/盘断开/无权限」伪装成「空目录」，UI 误报「文件夹里没有匹配的文件」。
      if (isTop) throw e
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue // 防符号链接循环
      const name = entry.name
      if (name.startsWith('.')) continue // 隐藏文件/目录
      const full = path.join(current, name)
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(name)) continue
        walk(full, false)
        continue
      }
      if (!entry.isFile()) continue
      const ext = path.extname(name).toLowerCase()
      if (!KB_IMPORT_EXTS.has(ext)) {
        skippedCount++
        continue
      }
      // 图片仅在 KB 配置了 OCR 时收，否则视为跳过
      if (IMAGE_EXTS.has(ext) && !includeImages) {
        skippedCount++
        continue
      }
      try {
        const stat = fs.statSync(full)
        if (stat.size > KB_MAX_FILE_BYTES) {
          skippedCount++
          continue
        }
        matched.push({ full, mtimeMs: stat.mtimeMs })
      } catch {
        skippedCount++
        continue
      }
    }
  }

  walk(dir, true)
  const candidates =
    sinceMs === undefined ? matched : matched.filter((f) => f.mtimeMs > sinceMs)
  candidates.sort(
    (a, b) => a.mtimeMs - b.mtimeMs || (a.full < b.full ? -1 : a.full > b.full ? 1 : 0)
  )
  const truncated = candidates.length > maxFiles
  return {
    files: candidates.slice(0, maxFiles).map((f) => f.full),
    skippedCount,
    truncated,
    matchedCount: matched.length
  }
}

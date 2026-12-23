// 导入预估：确认前给「N 篇 / 约 M 字 / 预计 K 个分块」
//
// 为什么要在主进程算：文件路径不能交给渲染层（SEC-6 同一口径），而预估必须发生在
// insert 之前——用户点了「导入」才发现要跑几千个分块，比多一次确认更糟。
import fs from 'node:fs'

export interface ImportEstimate {
  /** 本次实际会导入的篇数（去重/类型/大小过滤后） */
  files: number
  bytes: number
  /** 约等于字符数：UTF-8 中文按 3 字节/字估算 */
  chars: number
  /** 预计分块数（按 chunkSize - chunkOverlap 的步长粗算） */
  chunks: number
}

export function estimateImport(
  files: string[],
  chunkSize: number,
  chunkOverlap: number
): ImportEstimate {
  const step = Math.max(1, chunkSize - chunkOverlap)
  let bytes = 0
  let chunks = 0
  let counted = 0
  for (const p of files) {
    let size = 0
    try {
      size = fs.statSync(p).size
    } catch {
      // stat 失败的文件入库时会报真错，这里不把它算进预估
      continue
    }
    counted++
    bytes += size
    const chars = Math.ceil(size / 3)
    if (chars > 0) chunks += Math.max(1, Math.ceil(chars / step))
  }
  return { files: counted, bytes, chars: Math.ceil(bytes / 3), chunks }
}

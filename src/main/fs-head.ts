// 只读取文件头部若干字节：预览/文本读取只要前 256KB，没必要先把整个大文件读进内存
import fs from 'node:fs'

/**
 * 从文件开头最多读 maxBytes 字节（循环读满或到 EOF），不会把整文件载入内存。
 * 文件不存在/无权限时按 fs.promises.open 的原错误抛出，由调用方决定兜底。
 */
export async function readFileHead(abs: string, maxBytes: number): Promise<Buffer> {
  const want = Math.max(0, Math.floor(maxBytes))
  if (want === 0) return Buffer.alloc(0)
  const fh = await fs.promises.open(abs, 'r')
  try {
    const buf = Buffer.allocUnsafe(want)
    let total = 0
    while (total < want) {
      const { bytesRead } = await fh.read(buf, total, want - total, total)
      if (bytesRead <= 0) break
      total += bytesRead
    }
    return total === want ? buf : buf.subarray(0, total)
  } finally {
    await fh.close()
  }
}

// zip entry 的流式读取（unzipper 依赖在这里集中，纯函数放 shared）。
// 安全口径：按流式计数，超限立刻销毁流——解压炸弹不能等 buffer() 全读完再算账。
import * as unzipper from 'unzipper'

/** 流式读取 zip entry，超限立刻销毁流 */
export function readEntryBounded(entry: unzipper.File, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const stream = entry.stream()
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const fail = (e: Error) => {
      if (settled) return
      settled = true
      try {
        stream.destroy()
      } catch (e) { console.debug('[readEntryBounded] stream.destroy 失败:', e) }
      reject(e)
    }
    stream.on('data', (c: Buffer) => {
      if (settled) return
      total += c.length
      if (total > maxBytes) {
        fail(new Error(`包内文件超过 ${maxBytes} 字节上限，已终止解压`))
        return
      }
      chunks.push(c)
    })
    stream.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
    stream.on('error', fail)
    // 流在既没 end 也没 error 的情况下被关闭（如外部提前 destroy）时不能永远挂起调用方
    stream.on('close', () => {
      if (settled) return
      settled = true
      reject(new Error('读取 zip 条目中断：流在完成前被关闭'))
    })
  })
}

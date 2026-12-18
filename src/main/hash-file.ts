// 流式计算文件 SHA256：安装包动辄几百 MB，同步 readFileSync 会阻塞主进程并放大内存
import fs from 'node:fs'
import { createHash } from 'node:crypto'

export async function sha256File(filePath: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest()))
  })
}

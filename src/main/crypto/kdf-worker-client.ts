// 主线程侧 KDF worker 客户端。
//
// 失败策略：worker 起不来（开发态没产出 kdf-worker.js、打包漏文件、环境限制）时
// 回退到同步派生——宁可少那一点并行收益，也不能把用户锁在解锁窗外。
// 档位与盐原样透传；这里不改写任何 KDF 参数。
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { KdfParams } from './index'

export async function deriveKeysInWorker(
  password: string,
  salt: Buffer | undefined,
  candidates: KdfParams[]
): Promise<Buffer[]> {
  const worker = new Worker(path.join(__dirname, 'kdf-worker.js'), {
    workerData: { password, salt, candidates }
  })
  try {
    return await new Promise<Buffer[]>((resolve, reject) => {
      worker.once('message', (msg: { ok: true; keys: Buffer[] } | { ok: false; error: string }) => {
        if (msg.ok) resolve(msg.keys.map((k) => Buffer.from(k)))
        else reject(new Error(msg.error))
      })
      worker.once('error', reject)
      worker.once('exit', (code) => {
        if (code !== 0) reject(new Error(`KDF worker 退出码 ${code}`))
      })
    })
  } finally {
    await worker.terminate()
  }
}

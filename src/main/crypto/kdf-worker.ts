// KDF 派生 worker：只做纯计算，不碰 DB、不碰 masterKeyManager、不落盘。
//
// 为什么单开一个 worker：scryptSync 会阻塞调用线程约 1s（N=2^17）。
// 放进 worker 后，主线程可以在用户提交密码后继续跑不依赖解锁结果的启动预热；
// 派生结果以 Buffer 传回，由主线程按原状态机 setRawKey → open → SELECT 1 验证。
//
// 安全边界：这里绝不缓存密钥、绝不设置全局持钥状态。worker 结束即销毁，
// 主线程在验证失败时照旧 masterKeyManager.clear()，隐私锁语义不变。
import { parentPort, workerData } from 'node:worker_threads'
import { deriveKeySync, type KdfParams } from './index'

interface KdfWorkerData {
  password: string
  salt: Buffer | undefined
  candidates: KdfParams[]
}

const { password, salt, candidates } = workerData as KdfWorkerData

try {
  const keys = candidates.map((params) => deriveKeySync(password, salt, params).key)
  parentPort?.postMessage({ ok: true, keys })
} catch (e) {
  parentPort?.postMessage({ ok: false, error: e instanceof Error ? e.message : String(e) })
}

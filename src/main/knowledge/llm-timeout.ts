// 检索增强（HyDE / Multi-Query / rerank）的 LLM 调用超时控制：
// 本地小模型可能长时间不返回（真机实测 rerank 单次约 30s），超时后中止请求并抛错，
// 由各调用方走既有降级路径（HyDE/Multi-Query 返回 null，rerank 原序退回并报降级原因）。
export class RetrievalTimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label}超时（${ms}ms）`)
    this.name = 'RetrievalTimeoutError'
  }
}

/**
 * 给一次 LLM 调用加总超时：超时即 abort 传入的 signal 并拒绝。
 * 覆盖调用内部的所有重试/修复轮（rerank 的结构化修复轮共用同一个超时预算）。
 */
export async function withLlmTimeout<T>(
  label: string,
  ms: number,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const ctrl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort()
      reject(new RetrievalTimeoutError(label, ms))
    }, ms)
  })
  try {
    return await Promise.race([run(ctrl.signal), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

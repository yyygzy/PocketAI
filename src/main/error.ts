// 主进程 catch 异常收口（中性模块，services 层不应依赖 ipc/safe-handle）。
// errMsg：unknown 异常 → 可展示文本，禁止再用 (e as Error).message 不安全断言
//   （throw 字符串/非 Error 值时断言取到 undefined，错误信息直达用户或日志丢失）。
// isAbortError：AbortController 中止在 Node 与 fetch（undici）里抛出的错误
//   名字可能是 AbortError / TimeoutError / DOMException，统一判定。
/** unknown 异常 → 可展示的错误文本：Error 取 message，原始字符串直接用，其余走 fallback */
export function errMsg(e: unknown, fallback = '未知错误'): string {
  if (e instanceof Error) return e.message
  // 跨 VM 域的异常 instanceof 本域 Error 不成立（vmThreads 池下 better-sqlite3 的
  // SqliteError 等原生包装类可能诞生于另一个 realm，全量跑批时把真错误文案吞成「未知错误」）——
  // 有非空字符串 message 就如实取
  const msg = (e as { message?: unknown } | null | undefined)?.message
  if (typeof msg === 'string' && msg) return msg
  if (typeof e === 'string' && e) return e
  return fallback
}

/** 是否为主动中止（AbortSignal.abort / 超时 abort）抛出的错误 */
export function isAbortError(e: unknown): boolean {
  // DOMException 在 Node/Chromium 里既可能是主动 AbortError，也可能是
  // AbortSignal.timeout() 到期的 TimeoutError。旧写法对 DOMException 只认前者，
  // 导致绘图 120s 超时的专用文案分支永远不可达、还会把所有 Key 重试一遍。
  if (e instanceof DOMException) return e.name === 'AbortError' || e.name === 'TimeoutError'
  return e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')
}

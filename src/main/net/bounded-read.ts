// 响应体流式有界读取（M4）：先查 Content-Length，再逐块累计，超限立即取消流。
// 与 safeFetch 内部的 readBody 同口径，供仍使用全局/fetchImpl 的调用点复用。

/** 流式读取 Response 文本，超过 maxBytes 立即取消并抛错（不把巨串读进内存） */
export async function readTextLimited(
  res: Response,
  maxBytes: number,
  label = '响应体'
): Promise<string> {
  // 重复 Content-Length 会被合并为 "100, 100"：取首个数字，不因 NaN 漏过预检
  const rawLength = res.headers?.get('content-length')
  const declared = Number(rawLength?.split(',')[0]?.trim() ?? 0)
  const limitText = `${label}超过上限（${Math.round(maxBytes / 1024)}KB），已拒绝`
  if (Number.isFinite(declared) && declared > maxBytes) {
    // 先取消底层响应再抛错：否则 safeFetchResponse 的流会挂着 socket / 超时定时器直到超时
    await res.body?.cancel?.().catch(() => {})
    throw new Error(limitText)
  }
  const reader = res.body?.getReader?.()
  // 某些 fetch 桩/环境只实现 text() 没有 body 流；退回 text() 但仍按字节上限复核
  if (!reader) {
    const text = typeof res.text === 'function' ? await res.text() : ''
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(limitText)
    return text
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(limitText)
      }
      chunks.push(value)
    }
  } finally {
    try { reader.releaseLock() } catch { /* 已 cancel 时释放失败无害 */ }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')
}

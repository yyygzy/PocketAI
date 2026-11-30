// W3C trace context 单元测试（U-08 收尾：traceparent 跨进程串联）
//
// 口径：trace-id 从 run 的 requestId 确定性派生（sha256 前 32 位 hex）——
// 同一 run 的多次调用共享同一 trace-id，落库值与发给 server 的 traceparent
// 首段一致，server 侧日志拿回来直接对账。span-id 每次调用随机。
import { describe, it, expect } from 'vitest'
import { w3cTraceIdFromRequestId, w3cTraceparent } from '../src/main/mcp/trace-context'

describe('W3C trace context（U-08 收尾）', () => {
  const REQ = '0f0e1d2c-3b4a-4958-8677-665544332211'

  it('traceparent 格式合法：00-<32hex>-<16hex>-01', () => {
    const tp = w3cTraceparent(REQ)!
    expect(tp).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  })

  it('同一 requestId 派生的 trace-id 恒定（同 run 多次调用 + 落库与 wire 一致）', () => {
    const a = w3cTraceparent(REQ)!
    const b = w3cTraceparent(REQ)!
    expect(a.slice(3, 35)).toBe(b.slice(3, 35))
    expect(w3cTraceIdFromRequestId(REQ)).toBe(a.slice(3, 35))
  })

  it('不同 requestId 的 trace-id 不同（委派子 run 自然分开）', () => {
    expect(w3cTraceIdFromRequestId(REQ)).not.toBe(w3cTraceIdFromRequestId(REQ + 'x'))
  })

  it('span-id 每次调用独立（同一 trace 下不同 span）', () => {
    const a = w3cTraceparent(REQ)!
    const b = w3cTraceparent(REQ)!
    expect(a.slice(36, 52)).not.toBe(b.slice(36, 52))
  })

  it('无 run 上下文 → null（不发头、落库 null）', () => {
    expect(w3cTraceparent(null)).toBeNull()
  })

  it('trace-id 不可能是全零（W3C 禁止；sha256 派生不会出全零）', () => {
    expect(w3cTraceIdFromRequestId(REQ)).not.toBe('0'.repeat(32))
  })
})

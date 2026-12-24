// V4-Iter-572 加固回归（另两项见 patch-tools.test.ts / mcp-symbol-tools.test.ts）：
// 1) knowledge/chunker findLast：token 在 idx=0 且 minPos>0 时，lastIndexOf(token,-1) 被钳回 0 造成死循环；
//    修复后返回 -1，chunkText 正常切块而非挂起。
// 2) tools/free-api earthquake_feed：上游 time 为 Infinity/1e20 时 new Date().toISOString() 抛 RangeError，
//    拖垮整批有效地震；修复后异常时间降级为 null，其余事件照常返回。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { h } = vi.hoisted(() => ({ h: { safeFetch: vi.fn() } }))
vi.mock('../src/main/net/safe-fetch', () => ({ safeFetch: h.safeFetch }))

import { findLast, chunkText } from '../src/main/knowledge/chunker'
import { earthquakeTool } from '../src/main/tools/free-api'

beforeEach(() => {
  h.safeFetch.mockReset()
})

describe('findLast / chunkText 边界死循环防护', () => {
  it('token 只在 idx=0 且低于 minPos 时返回 -1，不再死循环', () => {
    expect(findLast('。abcdef', '。', 2)).toBe(-1)
    expect(findLast('abc。def', '。', 2)).toBe(4)
    expect(findLast('abc。def', '。', 10)).toBe(-1)
    expect(findLast('abc。def', '?', 0)).toBe(-1)
  })

  it('chunkText 对开头即断句符的短块正常返回，不挂起', () => {
    const chunks = chunkText('。abcdef', { chunkSize: 4, chunkOverlap: 0 })
    expect(chunks.length).toBeGreaterThan(0)
    expect(chunks.map((c) => c.content).join('')).toContain('abcdef')
  })

  it('normal chunkText 语义不变（正常句子边界优先）', () => {
    const chunks = chunkText('第一段。第二段。第三段。', { chunkSize: 6, chunkOverlap: 0 })
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0]!.content).toBe('第一段。')
  })
})

describe('earthquake_feed 异常时间戳容错', () => {
  it('上游 time=1e400（JSON.parse 得 Infinity）时该条 time 为 null，其余有效事件照常返回', async () => {
    const rawJson = '{"features":[{"properties":{"mag":6.1,"time":1e400,"place":"坏时间"}},{"properties":{"mag":5.2,"time":1700000000000,"place":"正常时间"}}]}'
    h.safeFetch.mockImplementationOnce(async () => ({
      status: 200,
      body: Buffer.from(rawJson, 'utf8')
    }))
    const out = JSON.parse(await earthquakeTool.execute({ min_magnitude: 2.5, days: 1 }))
    expect(out.events).toHaveLength(2)
    expect(out.events[0].time).toBeNull()
    expect(out.events[0].place).toBe('坏时间')
    expect(out.events[1].time).toBe('2023-11-14T22:13:20.000Z')
  })

  it('time 超出 JS Date 上限（1e20）时也降级为 null', async () => {
    h.safeFetch.mockImplementationOnce(async () => ({
      status: 200,
      body: Buffer.from('{"features":[{"properties":{"mag":5.5,"time":1e20,"place":"超范围"}}]}', 'utf8')
    }))
    const out = JSON.parse(await earthquakeTool.execute({ min_magnitude: 2.5, days: 1 }))
    expect(out.events[0].time).toBeNull()
    expect(out.events[0].place).toBe('超范围')
  })
})

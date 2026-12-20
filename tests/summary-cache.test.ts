import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearHistorySummaryCache,
  getCachedHistorySummary,
  putCachedHistorySummary
} from '../src/main/agent/summary-cache'

describe('P0-3 历史摘要缓存', () => {
  beforeEach(() => clearHistorySummaryCache())

  it('同批 early 消息精确命中（多目标复用）', () => {
    putCachedHistorySummary('c1', ['m1', 'm2'], '摘要A')
    expect(getCachedHistorySummary('c1', ['m1', 'm2'])).toMatchObject({
      kind: 'exact',
      entry: { summary: '摘要A' }
    })
  })

  it('early 追加新消息时命中 prefix（增量摘要）', () => {
    putCachedHistorySummary('c1', ['m1', 'm2'], '摘要A')
    const hit = getCachedHistorySummary('c1', ['m1', 'm2', 'm3'])
    expect(hit?.kind).toBe('prefix')
    expect(hit?.entry.coveredIds).toEqual(['m1', 'm2'])
  })

  it('历史被改写或回退（id 序列不再前缀）时 miss', () => {
    putCachedHistorySummary('c1', ['m1', 'm2'], '摘要A')
    expect(getCachedHistorySummary('c1', ['m1', 'mX'])).toBeNull()
    expect(getCachedHistorySummary('c1', ['m1'])).toBeNull()
    expect(getCachedHistorySummary('c2', ['m1', 'm2'])).toBeNull()
  })

  it('LRU 上限 50 条，超出淘汰最旧会话', () => {
    for (let i = 0; i < 51; i++) {
      putCachedHistorySummary(`c${i}`, ['m1'], `摘要${i}`)
    }
    expect(getCachedHistorySummary('c0', ['m1'])).toBeNull()
    expect(getCachedHistorySummary('c50', ['m1'])?.kind).toBe('exact')
  })

  it('按会话清除只删该会话（清空对话/取消压缩用），其他会话仍命中', () => {
    putCachedHistorySummary('c1', ['m1'], '摘要A')
    putCachedHistorySummary('c2', ['m1'], '摘要B')
    clearHistorySummaryCache('c1')
    expect(getCachedHistorySummary('c1', ['m1'])).toBeNull()
    expect(getCachedHistorySummary('c2', ['m1'])?.kind).toBe('exact')
  })
})

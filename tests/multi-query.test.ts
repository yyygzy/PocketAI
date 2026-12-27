// Multi-Query 变体查询解析（纯函数）与调用超时降级测试
import { describe, it, expect, vi, beforeEach } from 'vitest'

const H = vi.hoisted(() => ({
  adapter: null as { streamChat: (...args: unknown[]) => Promise<{ content: string }> } | null,
  /** 模拟 getAdapter 对「不存在/已禁用」Provider 的真实行为：抛错而非返回 null */
  adapterThrows: false,
  // 路线④深化：隐私分流可操控返回值与实际调用的 provider
  target: null as null | { target: { providerId: string; model: string } },
  ids: [] as string[]
}))

// mock providerManager，避免加载真实 provider 链路
vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: (providerId: string) => {
      H.ids.push(providerId)
      if (H.adapterThrows) throw new Error('Provider 已禁用: 测试渠道')
      return H.adapter
    }
  }
}))
vi.mock('../src/main/agent/privacy-divert', () => ({
  resolvePrivacyLocalTarget: () => H.target,
  resolvePrivacyImageLocalTarget: () => null
}))

import {
  parseMultiQueries,
  generateMultiQueries,
  clearMultiQueryCache,
  MAX_MULTI_QUERIES,
  MAX_VARIANT_CHARS,
  MULTI_QUERY_TIMEOUT_MS
} from '../src/main/knowledge/multi-query'

beforeEach(() => {
  clearMultiQueryCache()
  H.adapter = null
  H.adapterThrows = false
  H.target = null
  H.ids.length = 0
})

describe('parseMultiQueries — LLM 输出解析', () => {
  it('每行一个查询，去空行', () => {
    expect(parseMultiQueries('查询一\n查询二\n\n查询三')).toEqual(['查询一', '查询二', '查询三'])
  })

  it('去常见序号/列表前缀（1. 1、1) - *）', () => {
    expect(parseMultiQueries('1. 查询A\n2、查询B\n3) 查询C\n* 查询D')).toEqual([
      '查询A',
      '查询B',
      '查询C',
      '查询D'
    ])
  })

  it('去重（完全相同的行只保留一次）', () => {
    expect(parseMultiQueries('查询A\n查询A\n查询B')).toEqual(['查询A', '查询B'])
  })

  it('限量 MAX_MULTI_QUERIES 条', () => {
    const text = Array.from({ length: 10 }, (_, i) => `查询${i + 1}`).join('\n')
    const out = parseMultiQueries(text)
    expect(out).toHaveLength(MAX_MULTI_QUERIES)
    expect(out[0]).toBe('查询1')
  })

  it('超过单条长度上限的行被丢弃', () => {
    const long = '长'.repeat(MAX_VARIANT_CHARS + 1)
    expect(parseMultiQueries(`正常查询\n${long}`)).toEqual(['正常查询'])
  })

  it('空输入/无有效行返回空数组', () => {
    expect(parseMultiQueries('')).toEqual([])
    expect(parseMultiQueries('\n\n  \n')).toEqual([])
  })

  it('null/undefined 容错返回空数组', () => {
    expect(parseMultiQueries(null as unknown as string)).toEqual([])
    expect(parseMultiQueries(undefined as unknown as string)).toEqual([])
  })

  it('V4-Iter-603：max <= 0 时不返回任何变体（禁用多路改写）', () => {
    expect(parseMultiQueries('查询A\n查询B', 0)).toEqual([])
    expect(parseMultiQueries('查询A', -1)).toEqual([])
  })

  it('V4-Iter-615：max 为 NaN/Infinity 不当成无限上限，返回空数组', () => {
    const text = Array.from({ length: 10 }, (_, i) => `查询${i + 1}`).join('\n')
    expect(parseMultiQueries(text, NaN)).toEqual([])
    expect(parseMultiQueries(text, Infinity)).toEqual([])
    expect(parseMultiQueries(text, -Infinity)).toEqual([])
  })
})

describe('generateMultiQueries 调用与超时降级', () => {
  it('正常返回：解析出行级变体', async () => {
    H.adapter = {
      streamChat: async () => ({ content: '变体一\n变体二\n变体三' })
    }
    await expect(generateMultiQueries('原查询', 'p1', 'm1')).resolves.toEqual([
      '变体一',
      '变体二',
      '变体三'
    ])
  })

  it('调用超时：中止底层请求并返回 null（走降级）', async () => {
    vi.useFakeTimers()
    try {
      let seenSignal: AbortSignal | undefined
      H.adapter = {
        streamChat: (...args: unknown[]) => {
          seenSignal = (args[1] as { signal?: AbortSignal }).signal
          return new Promise(() => {}) // 永不返回，模拟本地模型卡住
        }
      }
      const p = generateMultiQueries('卡住的查询', 'p1', 'm1')
      await vi.advanceTimersByTimeAsync(MULTI_QUERY_TIMEOUT_MS)
      await expect(p).resolves.toBeNull()
      expect(seenSignal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('路线④深化：隐私分流命中 ⇒ 用本地 provider/model 发起，且缓存按实际目标隔离', async () => {
    H.target = { target: { providerId: 'ollama-local', model: 'qwen-local' } }
    let seenModel = ''
    H.adapter = {
      streamChat: async (...args: unknown[]) => {
        seenModel = String((args[1] as { model?: string })?.model ?? '')
        return { content: '变体一\n变体二' }
      }
    }

    await expect(generateMultiQueries('我的身份证号是110105199003071234', 'p1', 'm1')).resolves.toEqual([
      '变体一',
      '变体二'
    ])
    expect(H.ids.at(-1), '敏感查询不得再发往用户选的云端').toBe('ollama-local')
    expect(seenModel).toBe('qwen-local')
  })

  it('getAdapter 抛错（Provider 已禁用/不存在）：返回 null 且不 reject', async () => {
    H.adapterThrows = true
    await expect(generateMultiQueries('查询', 'p-disabled', 'm1')).resolves.toBeNull()
  })
})

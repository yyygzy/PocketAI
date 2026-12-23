// HyDE 假设文档生成测试
//
// 覆盖 src/main/knowledge/hyde.ts 的 generateHypotheticalDoc：
// - 无 adapter → null（调用方降级）
// - streamChat 成功：content trim 后返回；空白内容 → null
// - streamChat 抛错 → null（不传播）
// - 请求参数：system 提示词 + user query，temperature/maxTokens 固定
//
// 策略：vi.mock providers/manager，adapter.streamChat 用可控实现
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  generateHypotheticalDoc,
  clearHydeCache,
  HYDE_TIMEOUT_MS
} from '../src/main/knowledge/hyde'

const mocks = vi.hoisted(() => ({
  adapter: null as
    | {
        streamChat: ReturnType<typeof vi.fn>
      }
    | null,
  // 路线④深化：隐私分流可操控返回值与实际调用的 provider
  target: null as null | { target: { providerId: string; model: string } },
  ids: [] as string[],
  /** 模拟 getAdapter 对「不存在/已禁用」Provider 的真实行为：抛错而非返回 null */
  adapterThrows: false,
  reset() {
    this.adapter = null
    this.adapterThrows = false
    this.target = null
    this.ids.length = 0
  }
}))

vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: (providerId: string) => {
      mocks.ids.push(providerId)
      if (mocks.adapterThrows) throw new Error('Provider 已禁用: 测试渠道')
      return mocks.adapter
    }
  }
}))
vi.mock('../src/main/agent/privacy-divert', () => ({
  resolvePrivacyLocalTarget: () => mocks.target,
  resolvePrivacyImageLocalTarget: () => null
}))

beforeEach(() => {
  clearHydeCache()
  mocks.reset()
  mocks.adapter = {
    streamChat: vi.fn(async () => ({ content: '  假设性答案段落  ' }))
  }
})

describe('generateHypotheticalDoc 假设文档生成', () => {
  it('无 adapter：返回 null 且不发起请求', async () => {
    mocks.adapter = null
    const r = await generateHypotheticalDoc('查询', 'p1', 'm1')
    expect(r).toBeNull()
  })

  it('成功：返回 trim 后的正文', async () => {
    const r = await generateHypotheticalDoc('什么是 HyDE', 'p1', 'm1')
    expect(r).toBe('假设性答案段落')
  })

  it('请求参数正确：system 提示词 + user 查询 + 固定生成参数', async () => {
    await generateHypotheticalDoc('什么是 HyDE', 'p1', 'm1')
    expect(mocks.adapter!.streamChat).toHaveBeenCalledWith(
      [
        { role: 'system', content: expect.stringContaining('知识库内容生成助手') },
        { role: 'user', content: '什么是 HyDE' }
      ],
      { model: 'm1', temperature: 0.7, maxTokens: 300, signal: expect.objectContaining({ aborted: false }) },
      { onDelta: expect.any(Function) }
    )
  })

  it('content 全空白：返回 null', async () => {
    mocks.adapter!.streamChat = vi.fn(async () => ({ content: '   \n  ' }))
    expect(await generateHypotheticalDoc('q', 'p', 'm')).toBeNull()
  })

  it('content 为空串：返回 null', async () => {
    mocks.adapter!.streamChat = vi.fn(async () => ({ content: '' }))
    expect(await generateHypotheticalDoc('q', 'p', 'm')).toBeNull()
  })

  it('streamChat 抛错：吞掉异常返回 null，不传播', async () => {
    mocks.adapter!.streamChat = vi.fn(async () => {
      throw new Error('网络炸了')
    })
    await expect(generateHypotheticalDoc('q', 'p', 'm')).resolves.toBeNull()
  })

  it('路线④深化：隐私分流命中 ⇒ 用本地 provider/model 发起', async () => {
    mocks.target = { target: { providerId: 'ollama-local', model: 'qwen-local' } }
    const r = await generateHypotheticalDoc('我的手机号是13800138000', 'p1', 'm1')
    expect(r).toBe('假设性答案段落')
    expect(mocks.ids.at(-1), '敏感查询不得再发往用户选的云端').toBe('ollama-local')
    expect(mocks.adapter!.streamChat).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ model: 'qwen-local' }),
      expect.any(Object)
    )
  })

  it('调用超时：中止底层请求并返回 null（走降级）', async () => {
    vi.useFakeTimers()
    try {
      let seenSignal: AbortSignal | undefined
      mocks.adapter!.streamChat = vi.fn(
        (_messages: unknown, params: { signal?: AbortSignal }) => {
          seenSignal = params.signal
          return new Promise(() => {}) // 永不返回，模拟本地模型卡住
        }
      )
      const p = generateHypotheticalDoc('q', 'p', 'm')
      await vi.advanceTimersByTimeAsync(HYDE_TIMEOUT_MS)
      await expect(p).resolves.toBeNull()
      expect(seenSignal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('getAdapter 抛错（Provider 已禁用/不存在）：返回 null 且不 reject', async () => {
    mocks.adapterThrows = true
    await expect(generateHypotheticalDoc('查询', 'p-disabled', 'm1')).resolves.toBeNull()
  })
})

// 绘图模块第二批改进（适配器侧）：
//  · 429/5xx 有限退避换 Key 重试；abort 立即中断退避；
//  · 审核/限流/服务端错误给出可读提示；
//  · 质量参数只在显式选择时下发。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const H = vi.hoisted(() => ({
  calls: [] as Array<{ auth: string | undefined; body: string }>,
  responses: [] as Array<{ status: number; text: string; data?: unknown }>,
  abortOnCall: 0,
  controller: null as AbortController | null
}))

vi.mock('../src/main/net/provider-fetch', () => ({
  providerFetch: async (_url: string, init: RequestInit) => {
    H.calls.push({
      auth: (init.headers as Record<string, string> | undefined)?.Authorization,
      body: String(init.body ?? '')
    })
    if (H.abortOnCall === H.calls.length) H.controller?.abort()
    const r = H.responses.shift() ?? { status: 200, text: '', data: [{ b64_json: 'iVBORw0KGgo=' }] }
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      text: async () => r.text,
      json: async () => ({ data: r.data ?? [] })
    }
  }
}))
vi.mock('../src/main/providers/local-slot', () => ({
  withLocalSlot: (_opts: unknown, fn: () => Promise<unknown>) => fn()
}))

import { OpenAICompatibleAdapter, imageGenerationErrorText } from '../src/main/providers/openai-compatible'

const makeAdapter = (keys: string[]) => new OpenAICompatibleAdapter('https://example.invalid/v1', keys)
const params = { model: 'gpt-image-1.5', prompt: 'a cat', size: '1024x1024' }

beforeEach(() => {
  H.calls = []
  H.responses = []
  H.abortOnCall = 0
  H.controller = null
})

describe('错误文案分类', () => {
  it('输入审核 / 输出过滤 / 429 / 5xx 各有可读提示', () => {
    expect(imageGenerationErrorText(400, '{"error":{"code":"moderation_blocked"}}')).toContain('提示词未通过内容审核')
    expect(imageGenerationErrorText(400, 'Generated image was filtered')).toContain('生成结果被内容安全策略过滤')
    expect(imageGenerationErrorText(429, 'rate limit')).toContain('请求过于频繁')
    expect(imageGenerationErrorText(504, 'gateway timeout')).toContain('服务暂时不可用')
  })

  it('5xx 重试耗尽 ⇒ 抛可读 ProviderError，不暴露未翻译的原始错误', async () => {
    H.responses = [
      { status: 500, text: 'boom1' },
      { status: 503, text: 'boom2' }
    ]
    await expect(makeAdapter(['k1']).generateImages({ ...params, retryDelayMs: 0 })).rejects.toThrow(
      /服务暂时不可用（HTTP 503）/
    )
    expect(H.calls).toHaveLength(2)
  })
})

describe('退避换 Key 重试', () => {
  it('429 ⇒ 换下一个 Key 重试成功', async () => {
    H.responses = [{ status: 429, text: 'slow down' }, { status: 200, text: '', data: [{ b64_json: 'iVBORw0KGgo=' }] }]
    const res = await makeAdapter(['k1', 'k2']).generateImages({ ...params, retryDelayMs: 0 })
    expect(res.b64).toBe('iVBORw0KGgo=')
    expect(H.calls).toHaveLength(2)
    expect(H.calls.map((c) => c.auth)).toEqual(['Bearer k1', 'Bearer k2'])
  })

  it('退避等待期间 abort ⇒ 立即中断，不再发后续请求', async () => {
    H.responses = [{ status: 429, text: '' }, { status: 200, text: '', data: [{ b64_json: 'iVBORw0KGgo=' }] }]
    H.controller = new AbortController()
    H.abortOnCall = 1
    await expect(
      makeAdapter(['k1', 'k2']).generateImages({ ...params, signal: H.controller.signal, retryDelayMs: 5000 })
    ).rejects.toBeDefined()
    expect(H.calls).toHaveLength(1)
  })
})

describe('凭据错误快速失败', () => {
  it('单 Key 401/403 ⇒ 不拿同一个坏 Key 重试，一次请求即给出可读提示', async () => {
    H.responses = [{ status: 401, text: 'invalid api key' }]
    await expect(makeAdapter(['k1']).generateImages({ ...params, retryDelayMs: 0 })).rejects.toThrow(
      '图像生成失败 HTTP 401: invalid api key'
    )
    expect(H.calls).toHaveLength(1)
  })

  it('多 Key 401 ⇒ 轮换到未试过的 Key 重试', async () => {
    H.responses = [
      { status: 401, text: 'bad key' },
      { status: 200, text: '', data: [{ b64_json: 'iVBORw0KGgo=' }] }
    ]
    const res = await makeAdapter(['k1', 'k2']).generateImages({ ...params, retryDelayMs: 0 })
    expect(res.b64).toBe('iVBORw0KGgo=')
    expect(H.calls.map((c) => c.auth)).toEqual(['Bearer k1', 'Bearer k2'])
  })

  it('两个 Key 都 401 ⇒ 试完两把即止，不再回绕到第一把', async () => {
    H.responses = [
      { status: 401, text: 'bad1' },
      { status: 403, text: 'bad2' }
    ]
    await expect(makeAdapter(['k1', 'k2']).generateImages({ ...params, retryDelayMs: 0 })).rejects.toThrow(
      '图像生成失败 HTTP 403: bad2'
    )
    expect(H.calls.map((c) => c.auth)).toEqual(['Bearer k1', 'Bearer k2'])
  })
})

describe('质量参数', () => {
  it('显式选择 high ⇒ 写入请求体', async () => {
    await makeAdapter(['k1']).generateImages({ ...params, quality: 'high', retryDelayMs: 0 })
    expect(H.calls[0]!.body).toContain('"quality":"high"')
  })

  it('未选择 ⇒ 请求体不含 quality', async () => {
    await makeAdapter(['k1']).generateImages({ ...params, retryDelayMs: 0 })
    expect(H.calls[0]!.body).not.toContain('quality')
  })
})

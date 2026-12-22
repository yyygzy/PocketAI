// @vitest-environment node
// P1-2：本地或未知模型的窗口识别
//
// 钉住四条：
//  ① 用户显式配置永远优先；
//  ② 本地 Ollama / LM Studio 探测到的真实窗口能被同步的 resolveContextWindow 读到；
//  ③ 读不到时给保守默认窗口（不再返回 null 退回「最近 30 条」）；
//  ④ 懒触发只对可探测端点出网（本地 Ollama/LM Studio + 带窗口元数据的云端）；
//     完全无记录的云端模型仍走保守默认、不产生任何探测请求。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ProviderRecord } from '../src/shared/types'

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  records: [] as ProviderRecord[],
  calls: [] as string[],
  impl: null as null | ((url: string) => Promise<unknown>),
  reset() {
    this.store.clear()
    this.records = []
    this.calls = []
    this.impl = null
  }
}))

vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => h.store.get(k) ?? null,
    set: (k: string, v: string) => {
      h.store.set(k, v)
    }
  }
}))

vi.mock('../src/main/db/repositories/provider.repo', () => ({
  providerRepo: {
    get: (id: string) => h.records.find((r) => r.id === id),
    list: () => h.records
  }
}))

vi.mock('../src/main/net/provider-fetch', () => ({
  providerFetch: (url: string) => {
    h.calls.push(url)
    return h.impl?.(url) ?? Promise.reject(new Error('no fetch impl'))
  }
}))

import {
  CONSERVATIVE_UNKNOWN_WINDOW_TOKENS,
  MODEL_WINDOW_MIN_TOKENS
} from '../src/shared/model-window'
import { resolveContextWindow } from '../src/main/agent/model-window-prefs'
import {
  invalidateModelCapabilities,
  primeOllamaCapabilities,
  refreshModelCapabilities
} from '../src/main/agent/model-capability-cache'

function provider(over: Partial<ProviderRecord> & { id: string; baseUrl: string }): ProviderRecord {
  return {
    type: 'ollama',
    name: over.id,
    apiKeys: [],
    models: ['qwen2.5-7b-instruct'],
    enabled: true,
    createdAt: 1,
    ...over
  }
}

function okJson(body: unknown): Promise<unknown> {
  return Promise.resolve({ ok: true, json: async () => body })
}

function notFound(): Promise<unknown> {
  return Promise.resolve({ ok: false, status: 404, json: async () => ({}) })
}

beforeEach(() => {
  h.reset()
  invalidateModelCapabilities()
})

describe('窗口解析优先级与保守默认', () => {
  it('未知云端模型不再返回 null：落到保守默认窗口', () => {
    const r = resolveContextWindow('p-cloud', 'my-custom-model')
    expect(r).toEqual({ tokens: CONSERVATIVE_UNKNOWN_WINDOW_TOKENS, source: 'conservative' })
    expect(r.tokens).toBeGreaterThanOrEqual(MODEL_WINDOW_MIN_TOKENS)
  })

  it('云端已知模型仍按内置表（builtin 优先于保守默认）', () => {
    expect(resolveContextWindow('p-cloud', 'gpt-4o')).toEqual({ tokens: 128_000, source: 'builtin' })
  })

  it('用户显式配置优先于探测值与内置表', () => {
    h.store.set(
      'agent.model_context_windows',
      JSON.stringify({ 'p-lm::qwen2.5-7b-instruct': 8192 })
    )
    expect(resolveContextWindow('p-lm', 'qwen2.5-7b-instruct', false)).toEqual({
      tokens: 8192,
      source: 'configured'
    })
  })
})

describe('Ollama / LM Studio 真实窗口探测', () => {
  it('LM Studio：首次读不到给保守默认并懒触发探测；探测完成后同步读到真实窗口；失效后回保守默认', async () => {
    h.records = [provider({ id: 'p-lm', baseUrl: 'http://localhost:1234/v1' })]
    h.impl = (url) => {
      if (url.endsWith('/api/show')) return notFound()
      if (url.endsWith('/api/v0/models')) {
        return okJson({
          data: [
            {
              id: 'qwen2.5-7b-instruct',
              state: 'loaded',
              max_context_length: 32768,
              loaded_context_length: 8192
            }
          ]
        })
      }
      return notFound()
    }

    // 探测是后台异步的：这一次先按保守默认规划，同时已发起探测
    expect(resolveContextWindow('p-lm', 'qwen2.5-7b-instruct', false)).toEqual({
      tokens: CONSERVATIVE_UNKNOWN_WINDOW_TOKENS,
      source: 'conservative'
    })
    // 与懒触发的那一发 inflight 去重后拿到同一结果
    const snap = await refreshModelCapabilities('p-lm', 'qwen2.5-7b-instruct')
    expect(snap).toMatchObject({ contextTokens: 8192, contextSource: 'lmstudio-loaded' })
    expect(h.calls.some((u) => u.endsWith('/api/v0/models'))).toBe(true)

    expect(resolveContextWindow('p-lm', 'qwen2.5-7b-instruct', false)).toEqual({
      tokens: 8192,
      source: 'detected'
    })

    invalidateModelCapabilities('p-lm')
    expect(resolveContextWindow('p-lm', 'qwen2.5-7b-instruct', false)).toEqual({
      tokens: CONSERVATIVE_UNKNOWN_WINDOW_TOKENS,
      source: 'conservative'
    })
  })

  it('Ollama：/api/show 的 parameters.num_ctx 作为真实窗口（本地端点跳过内置表）', async () => {
    h.records = [
      provider({
        id: 'p-ol',
        baseUrl: 'http://localhost:11434/v1',
        models: ['qwen3:8b']
      })
    ]
    h.impl = (url) => {
      if (url.endsWith('/api/show')) {
        return okJson({
          capabilities: ['tools'],
          parameters: 'num_ctx 16384',
          modelinfo: { 'qwen3.context_length': 131072 }
        })
      }
      return notFound()
    }

    await refreshModelCapabilities('p-ol', 'qwen3:8b')
    expect(resolveContextWindow('p-ol', 'qwen3:8b', false)).toEqual({
      tokens: 16384,
      source: 'detected'
    })
  })

  it('启动预热覆盖本地 openai-compatible（LM Studio 形态），不碰云端 provider', async () => {
    h.records = [
      provider({
        id: 'p-lm',
        type: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        models: ['qwen2.5-7b-instruct']
      }),
      provider({
        id: 'p-cloud',
        type: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        models: ['gpt-4o']
      })
    ]
    h.impl = (url) => {
      if (url.endsWith('/api/v0/models')) {
        return okJson({
          data: [{ id: 'qwen2.5-7b-instruct', loaded_context_length: 8192 }]
        })
      }
      return notFound()
    }

    await primeOllamaCapabilities()
    expect(h.calls.length).toBeGreaterThan(0)
    expect(h.calls.every((u) => u.startsWith('http://127.0.0.1:1234/'))).toBe(true)
    expect(resolveContextWindow('p-lm', 'qwen2.5-7b-instruct', false)).toEqual({
      tokens: 8192,
      source: 'detected'
    })
  })

  it('云端 OpenAI-compatible：懒触发 /models 元数据探测，下一轮读到真实窗口', async () => {
    h.records = [
      provider({
        id: 'p-cloud',
        type: 'openai-compatible',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKeys: ['sk-test'],
        models: ['my-custom-model']
      })
    ]
    h.impl = async (url: string) => {
      if (url === 'https://openrouter.ai/api/v1/models') {
        return { ok: true, json: async () => ({ data: [{ id: 'my-custom-model', context_length: 200000 }] }) }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    }
    expect(resolveContextWindow('p-cloud', 'my-custom-model')).toEqual({
      tokens: CONSERVATIVE_UNKNOWN_WINDOW_TOKENS,
      source: 'conservative'
    })
    await vi.waitFor(() => expect(resolveContextWindow('p-cloud', 'my-custom-model')).toEqual({
      tokens: 200000,
      source: 'detected'
    }))
    expect(h.calls).toEqual(['https://openrouter.ai/api/v1/models'])
  })
})

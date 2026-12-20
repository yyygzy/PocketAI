// Ollama 能力探测缓存：真 /api/show 解析、失败短冷却、同步读与失效。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { ProviderRecord } from '../src/shared/types'

const mocks = vi.hoisted(() => ({
  record: null as ProviderRecord | null,
  calls: [] as Array<{ url: string; body: unknown; opts: unknown }>,
  impl: null as null | ((url: string) => Promise<unknown>),
  reset() {
    this.record = null
    this.calls = []
    this.impl = null
  }
}))

vi.mock('../src/main/db/repositories/provider.repo', () => ({
  providerRepo: {
    get: () => mocks.record,
    list: () => (mocks.record ? [mocks.record] : [])
  }
}))

vi.mock('../src/main/net/provider-fetch', () => ({
  providerFetch: (url: string, init: RequestInit, opts: unknown) => {
    mocks.calls.push({
      url,
      body: JSON.parse(String(init?.body ?? '{}')),
      opts
    })
    return mocks.impl?.(url) ?? Promise.reject(new Error('no fetch impl'))
  }
}))

import {
  getModelCapabilitiesSync,
  invalidateModelCapabilities,
  refreshModelCapabilities
} from '../src/main/agent/model-capability-cache'

function localRecord(baseUrl = 'http://localhost:11434/v1'): ProviderRecord {
  return {
    id: 'ollama-local',
    type: 'ollama',
    name: 'Ollama',
    baseUrl,
    apiKeys: [],
    models: ['qwen3:8b'],
    enabled: true,
    createdAt: 1
  }
}

beforeEach(() => {
  mocks.reset()
  invalidateModelCapabilities()
})

describe('model-capability-cache', () => {
  it('读真实 /api/show：解析 tools/vision/context_length，并走本地直连 URL', async () => {
    mocks.record = localRecord()
    mocks.impl = async () => ({
      ok: true,
      json: async () => ({
        capabilities: ['completion', 'tools', 'vision'],
        modelinfo: { 'llama.context_length': 131072 }
      })
    })

    const snap = await refreshModelCapabilities('ollama-local', 'qwen3:8b')

    expect(snap).toMatchObject({
      tools: true,
      vision: true,
      capabilitiesDeclared: true,
      contextTokens: 131072
    })
    expect(mocks.calls).toHaveLength(1)
    expect(mocks.calls[0]!.url).toBe('http://127.0.0.1:11434/api/show')
    expect(mocks.calls[0]!.body).toEqual({ model: 'qwen3:8b', name: 'qwen3:8b' })
    expect(mocks.calls[0]!.opts).toMatchObject({ timeoutMs: 4000 })
    expect(getModelCapabilitiesSync('ollama-local', 'qwen3:8b')).toEqual(snap)
  })

  it('探测失败进入短冷却：不把失败伪装成不支持，也不重复打网络', async () => {
    mocks.record = localRecord()
    mocks.impl = async () => { throw new Error('offline') }

    expect(await refreshModelCapabilities('ollama-local', 'qwen3:8b')).toBeNull()
    expect(await refreshModelCapabilities('ollama-local', 'qwen3:8b')).toBeNull()

    expect(mocks.calls).toHaveLength(1)
    expect(getModelCapabilitiesSync('ollama-local', 'qwen3:8b')).toBeUndefined()
  })

  it('invalidate 后旧证据不再被同步读取', async () => {
    mocks.record = localRecord()
    mocks.impl = async () => ({
      ok: true,
      json: async () => ({ capabilities: ['tools'], modelinfo: { 'qwen2.context_length': 32768 } })
    })

    await refreshModelCapabilities('ollama-local', 'qwen3:8b')
    expect(getModelCapabilitiesSync('ollama-local', 'qwen3:8b')?.tools).toBe(true)

    invalidateModelCapabilities('ollama-local')
    expect(getModelCapabilitiesSync('ollama-local', 'qwen3:8b')).toBeUndefined()
  })

  it('Ollama /api/show 的 parameters.num_ctx 优先于 modelinfo.context_length', async () => {
    mocks.record = localRecord()
    mocks.impl = async () => ({
      ok: true,
      json: async () => ({
        capabilities: ['tools'],
        parameters: 'num_ctx 8192\nstop "<|im_end|>"',
        modelinfo: { 'llama.context_length': 131072 }
      })
    })

    const snap = await refreshModelCapabilities('ollama-local', 'qwen3:8b')
    expect(snap).toMatchObject({ contextTokens: 8192, contextSource: 'ollama-num-ctx' })
    expect(mocks.calls).toHaveLength(1)
  })

  it('LM Studio 预设（type=ollama, 1234）：/api/show 404 后读 /api/v0/models 的 loaded_context_length', async () => {
    mocks.record = {
      ...localRecord('http://localhost:1234/v1'),
      id: 'lm-studio',
      name: 'LM Studio',
      models: ['qwen2.5-7b-instruct']
    }
    mocks.impl = async (url: string) => {
      if (url.endsWith('/api/show')) return { ok: false, status: 404, json: async () => ({}) }
      if (url.endsWith('/api/v0/models')) {
        return {
          ok: true,
          json: async () => ({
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
      }
      return { ok: false, status: 404, json: async () => ({}) }
    }

    const snap = await refreshModelCapabilities('lm-studio', 'qwen2.5-7b-instruct')
    expect(snap).toMatchObject({
      tools: false,
      vision: false,
      capabilitiesDeclared: false,
      contextTokens: 8192,
      contextSource: 'lmstudio-loaded'
    })
    expect(mocks.calls.map((c) => c.url)).toEqual([
      'http://127.0.0.1:1234/api/show',
      'http://127.0.0.1:1234/api/v0/models'
    ])
  })

  it('LM Studio 未加载时 max_context_length 按保守默认封顶；小上限原样保留', async () => {
    const record: ProviderRecord = {
      ...localRecord('http://127.0.0.1:1234/v1'),
      id: 'lm-openai',
      type: 'openai-compatible',
      name: 'LM Studio',
      models: ['big-model', 'small-model']
    }
    mocks.record = record
    mocks.impl = async () => ({
      ok: true,
      json: async () => ({
        data: [
          { id: 'big-model', state: 'not-loaded', max_context_length: 131072 },
          { id: 'small-model', state: 'not-loaded', max_context_length: 4096 }
        ]
      })
    })

    const big = await refreshModelCapabilities('lm-openai', 'big-model')
    expect(big).toMatchObject({ contextTokens: 16384, contextSource: 'lmstudio-max' })
    const small = await refreshModelCapabilities('lm-openai', 'small-model')
    expect(small).toMatchObject({ contextTokens: 4096, contextSource: 'lmstudio-max' })
    // 本地 openai-compatible 直接打模型列表，不先试 /api/show
    expect(mocks.calls.map((c) => c.url)).toEqual([
      'http://127.0.0.1:1234/api/v0/models',
      'http://127.0.0.1:1234/api/v0/models'
    ])
  })

  it('LM Studio /api/v0/models 不可用时回退 /api/v1/models', async () => {
    mocks.record = {
      ...localRecord('http://localhost:1234/v1'),
      id: 'lm-v1',
      models: ['publisher/qwen2.5-7b-instruct']
    }
    mocks.impl = async (url: string) => {
      if (url.endsWith('/api/v0/models')) return { ok: false, status: 404, json: async () => ({}) }
      if (url.endsWith('/api/v1/models')) {
        return {
          ok: true,
          json: async () => ({
            models: [{ id: 'publisher/qwen2.5-7b-instruct', max_context_length: 8192 }]
          })
        }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    }

    const snap = await refreshModelCapabilities('lm-v1', 'publisher/qwen2.5-7b-instruct')
    expect(snap).toMatchObject({ contextTokens: 8192, contextSource: 'lmstudio-max' })
  })

  it('云端 provider 不做出网探测（只认本地回环）', async () => {
    mocks.record = {
      ...localRecord('https://api.example.com/v1'),
      id: 'cloud-1',
      type: 'openai-compatible'
    }
    mocks.impl = async () => {
      throw new Error('should not fetch')
    }
    expect(await refreshModelCapabilities('cloud-1', 'm1')).toBeNull()
    expect(mocks.calls).toHaveLength(0)
  })
})

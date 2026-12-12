// Ollama 能力探测缓存：真 /api/show 解析、失败短冷却、同步读与失效。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { ProviderRecord } from '../src/shared/types'

const mocks = vi.hoisted(() => ({
  record: null as ProviderRecord | null,
  calls: [] as Array<{ url: string; body: unknown; opts: unknown }>,
  impl: null as null | (() => Promise<unknown>),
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
    return mocks.impl?.() ?? Promise.reject(new Error('no fetch impl'))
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
})

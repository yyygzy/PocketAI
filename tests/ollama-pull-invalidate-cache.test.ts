// OLLAMA_PULL 重拉同一个 tag 时必须显式失效该模型的能力缓存。
//
// 根因：ensureOllamaProvider 只在「模型首次加入 provider.models」时 invalidate；
// 重拉已存在的模型走不到那条分支，而 refreshModelCapabilities 命中 TTL 会直接回旧快照，
// 于是新权重的 tools/vision/context 最长 10 分钟沿用旧值。
// 这里真注册 handler、真跑 ensureOllamaProvider 逻辑（只 mock 周边 IO），验证失效确实发生。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const H = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, ...a: unknown[]) => unknown>(),
  listResult: [] as Array<{ id: string; type: string; baseUrl: string; models: string[]; enabled: boolean }>,
  updateModelsCalls: [] as Array<[string, string[]]>,
  invalidateCalls: [] as Array<[string | undefined, string | undefined]>,
  refreshCalls: [] as Array<[string, string]>,
  pullCalls: [] as string[]
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => { H.handlers.set(ch, fn) },
    on: () => {},
    removeListener: () => {}
  }
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../src/main/ipc/broadcast', () => ({ broadcast: () => {} }))
vi.mock('../src/main/ollama/ollama-runtime', () => ({
  ollamaRuntime: {
    pullModel: async (name: string) => { H.pullCalls.push(name) },
    getStatus: async () => ({}),
    setKeepAliveResolver: () => {}
  }
}))
vi.mock('../src/main/ollama/keepalive-config', () => ({
  getOllamaKeepAlive: () => '', setOllamaKeepAlive: () => true
}))
vi.mock('../src/main/ollama/systemone', () => ({ runSystemOne: async () => ({ ok: true }) }))
vi.mock('../src/main/ollama/create-context-model', () => ({ createContextModel: async () => ({ ok: true }) }))
vi.mock('../src/main/agent/model-window-prefs', () => ({ setModelContextWindow: () => ({ windows: [], rejected: null }) }))
vi.mock('../src/main/db/repositories/provider.repo', () => ({
  providerRepo: {
    list: () => H.listResult,
    updateModels: (id: string, models: string[]) => { H.updateModelsCalls.push([id, models]) },
    save: (r: { id: string }) => ({ ...r, id: r.id || 'created' })
  }
}))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: { setKeepAliveResolver: () => {}, invalidate: () => {} }
}))
vi.mock('../src/main/agent/model-capability-cache', () => ({
  invalidateModelCapabilities: (p?: string, m?: string) => { H.invalidateCalls.push([p, m]) },
  primeOllamaCapabilities: async () => {},
  refreshModelCapabilities: async (p: string, m: string) => { H.refreshCalls.push([p, m]) }
}))

import { IPC } from '../src/shared/types'
import { registerOllamaHandlers } from '../src/main/ipc/handlers/ollama'

function localProvider(models: string[]) {
  return { id: 'ollama-local', type: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', models, enabled: true }
}

beforeEach(() => {
  H.handlers.clear()
  H.updateModelsCalls = []
  H.invalidateCalls = []
  H.refreshCalls = []
  H.pullCalls = []
  registerOllamaHandlers()
})

describe('OLLAMA_PULL 重拉同 tag 失效能力缓存', () => {
  it('模型已在列表（重拉）时仍失效并刷新该模型的能力缓存', async () => {
    H.listResult = [localProvider(['qwen3:8b'])]
    const handler = H.handlers.get(IPC.OLLAMA_PULL)!
    const res = await handler({}, 'qwen3:8b')

    expect(res).toEqual({ ok: true })
    expect(H.pullCalls).toEqual(['qwen3:8b'])
    // 模型已存在 ⇒ ensureOllamaProvider 不会 updateModels，也不会自己 invalidate
    expect(H.updateModelsCalls).toEqual([])
    // 关键：重拉这条路径显式失效，随后才刷新，避免 TTL 内旧快照沿用
    expect(H.invalidateCalls).toContainEqual(['ollama-local', 'qwen3:8b'])
    expect(H.refreshCalls).toContainEqual(['ollama-local', 'qwen3:8b'])
  })
})

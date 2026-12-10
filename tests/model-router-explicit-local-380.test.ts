// 模型策略路由：手选了本地模型时，策略只该决定「走本地」，不该把模型换成硬件推荐的那一个。
// 截图里的症状是「顶部选 qwen2.5:1.5b，实际/历史气泡写 qwen2.5:3b-instruct-q4_K_M」。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const OLLAMA_ID = 'ollama-uuid-without-ollama-substring'
const state = vi.hoisted(() => ({
  providers: [] as Array<{ id: string; type: string }>,
  config: { shared: 'cloudOnly' as string | null, override: null as string | null }
}))

vi.mock('../src/main/db/repositories/provider.repo', () => ({
  providerRepo: {
    list: () => state.providers,
    get: (id: string) => state.providers.find((p) => p.id === id) ?? null
  }
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: () => state.config.shared,
    getEffective: () => state.config.override ?? state.config.shared,
    set: (_key: string, value: string) => { state.config.shared = value }
  }
}))
// 低显存 NVIDIA：pickByHardware 会把 qwen2.5:3b-instruct-q4_K_M 排在首位，
// 正好用来证明「手选 1.5b 时不再被它覆盖」不是碰巧相等。
vi.mock('../src/main/steward/hardware', () => ({
  getHardwareInfo: () => ({
    os: { platform: 'win32', release: '10', arch: 'x64', hostname: 'BOX' },
    cpu: { model: 'X', cores: 8 },
    memory: { total: 16 * 1024 ** 3, free: 8 * 1024 ** 3 },
    gpus: [{ name: 'GTX 1050 Ti', memory: 4 * 1024 ** 3, cuda: true, mps: false }],
    disk: { type: 'SSD', freeSpace: 1024 ** 3, removable: false }
  }) as never
}))

import { decideRoute, readStrategyConfig } from '../src/main/agent/model-router'
import type { ChatTarget } from '../src/shared/types'

const localTarget: ChatTarget = { providerId: OLLAMA_ID, model: 'qwen2.5:1.5b' }
const cloudTarget: ChatTarget = { providerId: 'cloud-uuid', model: 'cloud-model' }
const simpleCtx = {
  userInput: '总结一下这段话',
  hasAttachments: false,
  agentMode: false,
  estTokens: 10
}

beforeEach(() => {
  state.providers = [{ id: OLLAMA_ID, type: 'ollama' }]
  state.config = { shared: 'cloudOnly', override: null }
})

describe('手选本地模型优先于硬件自动选模', () => {
  it('localOnly：手选的 1.5b 不被 3b 兜底覆盖', () => {
    const d = decideRoute(localTarget, 'localOnly')
    expect(d.target).toEqual(localTarget)
    expect(d.strategy).toBe('localOnly')
  })

  it('localPrimary：手选的 1.5b 同样保留，且不凭空造一个云端降级目标', () => {
    const d = decideRoute(localTarget, 'localPrimary')
    expect(d.target).toEqual(localTarget)
    expect(d.cloudFallbackTarget).toBeUndefined() // 手选本地时没有云端可降级，不凭空造一个
  })

  it('localOnly：手选的是云端模型时才按硬件自动选 3b', () => {
    const d = decideRoute(cloudTarget, 'localOnly')
    expect(d.target.providerId).toBe(OLLAMA_ID)
    expect(d.target.model).toBe('qwen2.5:3b-instruct-q4_K_M')
  })

  it('cloudPrimary：简单任务分流到本地时沿用手选的 1.5b', () => {
    const d = decideRoute(localTarget, 'cloudPrimary', simpleCtx)
    expect(d.target).toEqual(localTarget)
  })

  it('cloudPrimary：手选云端模型且未命中简单任务时仍走云端（自动选模没有越权）', () => {
    const d = decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput: '你好' })
    expect(d.target).toEqual(cloudTarget)
  })

  it('cloudPrimary：手选本地模型遇复杂任务仍走本地，理由不再谎称「→ 云端」', () => {
    const d = decideRoute(localTarget, 'cloudPrimary', { ...simpleCtx, userInput: '帮我重构这个模块' })
    expect(d.target).toEqual(localTarget)
    expect(d.reason).toContain('保持本地')
    expect(d.reason).not.toContain('→ 云端')
  })

  it('cloudPrimary：手选本地模型时附件/agentMode 分支同样不改目标与措辞', () => {
    const d = decideRoute(localTarget, 'cloudPrimary', {
      ...simpleCtx,
      userInput: '总结这段',
      hasAttachments: true,
      agentMode: true
    })
    expect(d.target).toEqual(localTarget)
    expect(d.reason).toContain('保持本地')
    expect(d.reason).not.toContain('云端')
  })
})

describe('模型策略读当前生效值', () => {
  it('平台 override 优先于共享 app_config；没有 override 时回落到共享值', () => {
    state.config.shared = 'cloudOnly'
    state.config.override = 'localOnly'
    expect(readStrategyConfig()).toBe('localOnly')

    state.config.override = null
    expect(readStrategyConfig()).toBe('cloudOnly')
  })

  it('override 真的影响路由结果，不再只改配置表却继续按共享值走', () => {
    state.config.shared = 'cloudOnly'
    state.config.override = 'localOnly'
    const d = decideRoute(localTarget, readStrategyConfig(), simpleCtx)
    expect(d.strategy).toBe('localOnly')
    expect(d.target).toEqual(localTarget)
  })
})

// 路线④阶段1：路由决策快照（原因码 + 预估成本），且不改变既有路由行为。
// 每个 decideRoute 分支都必须落一个稳定原因码；预估成本只在调用方注入 pricing 时计算，
// 本地 Ollama 不计费、云端未配单价计 0（priced=false）。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const OLLAMA_ID = 'ollama-uuid-without-ollama-substring'
const CLOUD_ID = 'cloud-uuid'
const state = vi.hoisted(() => ({
  providers: [] as Array<{ id: string; type: string }>,
  hw: {
    os: { platform: 'win32', release: '10', arch: 'x64', hostname: 'BOX' },
    cpu: { model: 'X', cores: 8 },
    memory: { total: 16 * 1024 ** 3, free: 8 * 1024 ** 3 },
    gpus: [{ name: 'GTX 1050 Ti', memory: 4 * 1024 ** 3, cuda: true, mps: false }],
    disk: { type: 'SSD', freeSpace: 1024 ** 3, removable: false }
  } as never
}))

vi.mock('../src/main/db/repositories/provider.repo', () => ({
  providerRepo: {
    list: () => state.providers,
    get: (id: string) => state.providers.find((p) => p.id === id) ?? null
  }
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: () => null,
    getEffective: () => 'cloudOnly',
    set: () => {}
  }
}))
vi.mock('../src/main/steward/hardware', () => ({
  getHardwareInfo: () => state.hw
}))

import { decideRoute } from '../src/main/agent/model-router'
import { computeUsageCost, priceKey } from '../src/shared/usage-pricing'
import { DEFAULT_AGENT_OUTPUT_TOKENS } from '../src/shared/model-window'
import type { ChatTarget, UsagePricing } from '../src/shared/types'

const localTarget: ChatTarget = { providerId: OLLAMA_ID, model: 'qwen2.5:1.5b' }
const cloudTarget: ChatTarget = { providerId: CLOUD_ID, model: 'cloud-model' }
const simpleCtx = {
  userInput: '总结一下这段话',
  hasAttachments: false,
  agentMode: false,
  estTokens: 10
}
const defaultLocalModel = 'qwen2.5:3b-instruct-q4_K_M'

beforeEach(() => {
  state.providers = [
    { id: OLLAMA_ID, type: 'ollama' },
    { id: CLOUD_ID, type: 'openai-compatible' }
  ]
  state.hw = {
    os: { platform: 'win32', release: '10', arch: 'x64', hostname: 'BOX' },
    cpu: { model: 'X', cores: 8 },
    memory: { total: 16 * 1024 ** 3, free: 8 * 1024 ** 3 },
    gpus: [{ name: 'GTX 1050 Ti', memory: 4 * 1024 ** 3, cuda: true, mps: false }],
    disk: { type: 'SSD', freeSpace: 1024 ** 3, removable: false }
  } as never
})

describe('原因码：每个分支都有稳定、可判断的 reasonCode', () => {
  it('模式 1 / 未知策略', () => {
    expect(decideRoute(cloudTarget, 'cloudOnly', simpleCtx).reasonCode).toBe('cloud_only')
    // 既有口径：非法策略先归一成 cloudOnly，再走模式 1（行为不变）
    expect(decideRoute(cloudTarget, 'nonsense', simpleCtx)).toMatchObject({
      target: cloudTarget,
      strategy: 'cloudOnly',
      reasonCode: 'cloud_only'
    })
  })

  it('模式 2/4：本地选中 / 硬失败 / 预降级各自有码', () => {
    expect(decideRoute(cloudTarget, 'localOnly', simpleCtx).reasonCode).toBe('local_selected')
    expect(decideRoute(cloudTarget, 'localPrimary', simpleCtx).reasonCode).toBe('local_selected')

    const agentHardFail = decideRoute(cloudTarget, 'localOnly', { ...simpleCtx, agentMode: true })
    expect(agentHardFail.reasonCode).toBe('local_only_agent_unsupported')
    expect(agentHardFail.hardFail).toBe(true)

    const attachHardFail = decideRoute(cloudTarget, 'localOnly', { ...simpleCtx, hasAttachments: true })
    expect(attachHardFail.reasonCode).toBe('local_only_attachment_unsupported')
    expect(attachHardFail.hardFail).toBe(true)

    expect(decideRoute(cloudTarget, 'localPrimary', { ...simpleCtx, agentMode: true }).reasonCode).toBe(
      'local_primary_agent_to_cloud'
    )
    expect(decideRoute(cloudTarget, 'localPrimary', { ...simpleCtx, hasAttachments: true }).reasonCode).toBe(
      'local_primary_attachment_to_cloud'
    )

    state.providers = [{ id: CLOUD_ID, type: 'openai-compatible' }]
    const localMissing = decideRoute(cloudTarget, 'localOnly', simpleCtx)
    expect(localMissing.reasonCode).toBe('local_only_ollama_missing')
    expect(localMissing.hardFail).toBe(true)

    const primaryMissing = decideRoute(cloudTarget, 'localPrimary', simpleCtx)
    expect(primaryMissing.reasonCode).toBe('local_primary_ollama_missing_fallback')
    expect(primaryMissing.fromFallback).toBe(true)
  })

  it('模式 3：手选本地 / 无上下文 / 无 Ollama / 硬禁区 / 超窗 / 复杂 / 简单 / 默认兜底', () => {
    expect(decideRoute(localTarget, 'cloudPrimary', simpleCtx).reasonCode).toBe('cloud_primary_explicit_local')
    expect(decideRoute(cloudTarget, 'cloudPrimary').reasonCode).toBe('cloud_primary_no_context')

    expect(decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, agentMode: true }).reasonCode).toBe(
      'cloud_primary_agent_unsupported'
    )
    expect(decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, hasAttachments: true }).reasonCode).toBe(
      'cloud_primary_attachment_unsupported'
    )
    expect(decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, estTokens: 99_999 }).reasonCode).toBe(
      'cloud_primary_context_overflow'
    )
    expect(
      decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput: '帮我重构这个架构模块' }).reasonCode
    ).toBe('cloud_primary_complex_task')
    expect(
      decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput: '把这段翻译成英文' }).reasonCode
    ).toBe('cloud_primary_simple_task')
    expect(decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput: '你好' }).reasonCode).toBe(
      'cloud_primary_default_cloud'
    )

    state.providers = [{ id: CLOUD_ID, type: 'openai-compatible' }]
    expect(decideRoute(cloudTarget, 'cloudPrimary', simpleCtx).reasonCode).toBe('cloud_primary_ollama_missing')
  })
})

describe('预估成本快照：只随 pricing 注入计算，不改 target', () => {
  const pricing: UsagePricing = {
    currency: 'USD',
    prices: {
      [priceKey(CLOUD_ID, 'cloud-model')]: { input: 2, output: 8 },
      // 故意给本地模型也配一条价：本地仍必须按 0 计费
      [priceKey(OLLAMA_ID, defaultLocalModel)]: { input: 1, output: 1 }
    }
  }

  it('未注入 pricing ⇒ 不算预估成本（undefined）', () => {
    const d = decideRoute(cloudTarget, 'cloudOnly', simpleCtx)
    expect(d.estimatedCost).toBeUndefined()
  })

  it('云端命中单价：按输入/输出 tokens 算钱，币种与定价同源', () => {
    const d = decideRoute(cloudTarget, 'cloudOnly', {
      ...simpleCtx,
      estTokens: 1000,
      estOutputTokens: 500,
      pricing
    })
    expect(d.target).toEqual(cloudTarget)
    expect(d.estimatedCost).toEqual({
      currency: 'USD',
      inputTokens: 1000,
      outputTokens: 500,
      amount: 0.006,
      priced: true
    })
    expect(d.estimatedCost!.amount).toBe(
      computeUsageCost({ promptTokens: 1000, completionTokens: 500, totalTokens: 1500 }, pricing.prices[priceKey(CLOUD_ID, 'cloud-model')]!)
    )
  })

  it('未传 estOutputTokens 时按默认输出预算估算', () => {
    const d = decideRoute(cloudTarget, 'cloudOnly', { ...simpleCtx, estTokens: 100, pricing })
    expect(d.estimatedCost!.outputTokens).toBe(DEFAULT_AGENT_OUTPUT_TOKENS)
    expect(d.estimatedCost!.amount).toBe(
      computeUsageCost(
        {
          promptTokens: 100,
          completionTokens: DEFAULT_AGENT_OUTPUT_TOKENS,
          totalTokens: 100 + DEFAULT_AGENT_OUTPUT_TOKENS
        },
        pricing.prices[priceKey(CLOUD_ID, 'cloud-model')]!
      )
    )
  })

  it('云端未配单价 ⇒ amount=0 且 priced=false', () => {
    const d = decideRoute(cloudTarget, 'cloudOnly', {
      ...simpleCtx,
      estTokens: 1000,
      pricing: { currency: 'CNY', prices: {} }
    })
    expect(d.estimatedCost).toEqual({
      currency: 'CNY',
      inputTokens: 1000,
      outputTokens: DEFAULT_AGENT_OUTPUT_TOKENS,
      amount: 0,
      priced: false
    })
  })

  it('最终 target 是本地 Ollama ⇒ 即使配了价也按 0 计（priced=false）', () => {
    const d = decideRoute(cloudTarget, 'localOnly', {
      ...simpleCtx,
      estTokens: 2000,
      estOutputTokens: 300,
      pricing
    })
    expect(d.target.providerId).toBe(OLLAMA_ID)
    expect(d.estimatedCost).toEqual({
      currency: 'USD',
      inputTokens: 2000,
      outputTokens: 300,
      amount: 0,
      priced: false
    })
  })

  it('模式 3 简单任务分流到本地 ⇒ 按最终 target 计 0，而不是按原云端 target 估价', () => {
    const d = decideRoute(cloudTarget, 'cloudPrimary', {
      ...simpleCtx,
      userInput: '把这段翻译成英文',
      estTokens: 200,
      pricing
    })
    expect(d.target.providerId).toBe(OLLAMA_ID)
    expect(d.estimatedCost!.amount).toBe(0)
    expect(d.estimatedCost!.priced).toBe(false)
  })
})

describe('行为基线：快照字段不改变任何既有路由结果', () => {
  it('四种模式的 target / strategy / hardFail / fromFallback 与阶段1之前一致', () => {
    expect(decideRoute(cloudTarget, 'cloudOnly', simpleCtx)).toMatchObject({
      target: cloudTarget,
      strategy: 'cloudOnly',
      reason: '线上模型模式'
    })
    expect(decideRoute(cloudTarget, 'localOnly', simpleCtx)).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel },
      strategy: 'localOnly',
      tier: 'entry'
    })
    expect(decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput: '把这段翻译成英文' })).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel },
      strategy: 'cloudPrimary',
      tier: 'entry'
    })
    expect(decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput: '你好' })).toMatchObject({
      target: cloudTarget,
      strategy: 'cloudPrimary'
    })
    state.providers = [{ id: CLOUD_ID, type: 'openai-compatible' }]
    expect(decideRoute(cloudTarget, 'localPrimary', simpleCtx)).toMatchObject({
      target: cloudTarget,
      strategy: 'localPrimary',
      fromFallback: true
    })
  })
})

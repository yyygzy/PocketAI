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

import { decideRoute, pickOfflineFallback, pickPrivacyLocalTarget, isPrivacyCloudSwapBlocked } from '../src/main/agent/model-router'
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

describe('路线④深化：隐私自动路由与复杂度增强', () => {
  it('隐私开关开启 + cloudPrimary + 敏感内容 ⇒ 分流本地并标记原因码', () => {
    const d = decideRoute(cloudTarget, 'cloudPrimary', {
      ...simpleCtx,
      userInput: '我的身份证号是110105199003071234',
      privacyLocalEnabled: true
    })
    expect(d.reasonCode).toBe('privacy_sensitive_to_local')
    expect(d.target.providerId).toBe(OLLAMA_ID)
    expect(d.strategy).toBe('cloudPrimary')
    expect(d.budgetDiverted).toBeFalsy()
  })

  it('隐私开关缺省/关闭 ⇒ 保持既有云端路由；cloudOnly 不被隐私改道', () => {
    const sensitiveCtx = { ...simpleCtx, userInput: '我的身份证号是110105199003071234' }
    expect(decideRoute(cloudTarget, 'cloudPrimary', sensitiveCtx).reasonCode).toBe('cloud_primary_default_cloud')
    expect(
      decideRoute(cloudTarget, 'cloudPrimary', { ...sensitiveCtx, privacyLocalEnabled: false }).reasonCode
    ).toBe('cloud_primary_default_cloud')
    expect(decideRoute(cloudTarget, 'cloudOnly', { ...sensitiveCtx, privacyLocalEnabled: true }).reasonCode).toBe(
      'cloud_only'
    )
  })

  it('隐私命中但本地不可用/过硬门禁失败 ⇒ 保持云端不静默失败', () => {
    state.providers = [{ id: CLOUD_ID, type: 'openai-compatible' }]
    const missing = decideRoute(cloudTarget, 'cloudPrimary', {
      ...simpleCtx,
      userInput: '我的手机号是13800138000',
      privacyLocalEnabled: true
    })
    expect(missing.reasonCode).toBe('cloud_primary_ollama_missing')
    expect(missing.target.providerId).toBe(CLOUD_ID)

    state.providers = [
      { id: OLLAMA_ID, type: 'ollama' },
      { id: CLOUD_ID, type: 'openai-compatible' }
    ]
    // Agent 模式本地模型未通过 toolsProven 门禁 ⇒ 不分流
    const agent = decideRoute(cloudTarget, 'cloudPrimary', {
      ...simpleCtx,
      userInput: '我的手机号是13800138000',
      agentMode: true,
      privacyLocalEnabled: true
    })
    expect(agent.reasonCode).toBe('cloud_primary_agent_unsupported')
    expect(agent.target.providerId).toBe(CLOUD_ID)
  })

  it('复杂度增强：代码块 / 超长输入 / 多问句 / 分析类关键词均保守走云端', () => {
    const complex = [
      '把这段翻译成英文\n```ts\nconst a = 1\n```',
      `把这段翻译成英文 ${'很长的文本'.repeat(400)}`,
      '这段怎么翻译？为什么要这样？能不能更简洁？',
      '分析一下这份销售数据'
    ]
    for (const userInput of complex) {
      expect(decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput }).reasonCode, userInput.slice(0, 20)).toBe(
        'cloud_primary_complex_task'
      )
    }
    expect(decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput: '把这段翻译成英文' }).reasonCode).toBe(
      'cloud_primary_simple_task'
    )
  })

  it('隐私扫描覆盖文本附件；图片附件未证明 vision 仍保持云端', () => {
    state.providers = [
      { id: OLLAMA_ID, type: 'ollama' },
      { id: CLOUD_ID, type: 'openai-compatible' }
    ]
    // 本地只证明了 tools、没证明 vision
    const capsNoVision = () => ({
      tools: true,
      vision: false,
      capabilitiesDeclared: true,
      contextTokens: 8192,
      fetchedAt: 1
    })
    const textOnly = decideRoute(cloudTarget, 'cloudPrimary', {
      ...simpleCtx,
      userInput: '帮我看看这个文件',
      hasAttachments: true,
      hasImageAttachments: false,
      privacyScanText: '客户身份证号 110105199003071234',
      capabilitiesFor: capsNoVision,
      privacyLocalEnabled: true
    })
    expect(textOnly.reasonCode).toBe('privacy_sensitive_to_local')
    expect(textOnly.target.providerId).toBe(OLLAMA_ID)

    const withImage = decideRoute(cloudTarget, 'cloudPrimary', {
      ...simpleCtx,
      userInput: '帮我看看这张图',
      hasAttachments: true,
      hasImageAttachments: true,
      privacyScanText: '客户身份证号 110105199003071234',
      capabilitiesFor: capsNoVision,
      privacyLocalEnabled: true
    })
    expect(withImage.reasonCode, '本地未证明 vision ⇒ 图片轮次不得改投本地').toBe(
      'cloud_primary_attachment_unsupported'
    )
    expect(withImage.target.providerId).toBe(CLOUD_ID)

    // 本地已证明 vision ⇒ 图片轮次按整图判定，隐私开启时同样不出机
    const capableCaps = () => ({
      tools: true,
      vision: true,
      capabilitiesDeclared: true,
      contextTokens: 8192,
      fetchedAt: 1
    })
    const imageLocal = decideRoute(cloudTarget, 'cloudPrimary', {
      ...simpleCtx,
      userInput: '帮我看看这张截图',
      hasAttachments: true,
      hasImageAttachments: true,
      capabilitiesFor: capableCaps,
      privacyLocalEnabled: true
    })
    expect(imageLocal.reasonCode).toBe('privacy_sensitive_to_local')
    expect(imageLocal.target.providerId).toBe(OLLAMA_ID)
  })

  it('pickPrivacyLocalTarget：开关/信号/本地门禁三关都过才给本地目标（供非对话调用复用）', () => {
    state.providers = [
      { id: OLLAMA_ID, type: 'ollama' },
      { id: CLOUD_ID, type: 'openai-compatible' }
    ]
    const ctx = { ...simpleCtx, privacyLocalEnabled: true, userInput: '身份证号 110105199003071234' }
    expect(pickPrivacyLocalTarget(ctx)).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel },
      reasonCode: 'privacy_sensitive_to_local'
    })
    expect(pickPrivacyLocalTarget({ ...ctx, privacyLocalEnabled: false })).toBeNull()
    expect(pickPrivacyLocalTarget({ ...ctx, userInput: '帮我总结这段内容' })).toBeNull()

    // 本地没被证明能承接 ⇒ null
    state.providers = [{ id: CLOUD_ID, type: 'openai-compatible' }]
    expect(pickPrivacyLocalTarget(ctx)).toBeNull()
  })

  it('requiresTools（Agent 子运行仍带工具）⇒ 本地未证明 tools 不得被分流', () => {
    state.providers = [
      { id: OLLAMA_ID, type: 'ollama' },
      { id: CLOUD_ID, type: 'openai-compatible' }
    ]
    const base = {
      ...simpleCtx,
      privacyLocalEnabled: true,
      userInput: '身份证号 110105199003071234',
      requiresTools: true,
      capabilitiesFor: () => ({
        tools: false,
        vision: true,
        capabilitiesDeclared: true,
        contextTokens: 8192,
        fetchedAt: 1
      })
    }
    expect(pickPrivacyLocalTarget(base), '本地没有 tool use 证明 ⇒ 不让子运行接').toBeNull()
    expect(
      pickPrivacyLocalTarget({
        ...base,
        capabilitiesFor: () => ({
          tools: true,
          vision: true,
          capabilitiesDeclared: true,
          contextTokens: 8192,
          fetchedAt: 1
        })
      })
    ).toMatchObject({ target: { providerId: OLLAMA_ID } })
  })

  it('isPrivacyCloudSwapBlocked：隐私分流的 run 只能换到本地备用，云端备用一律挡下', () => {
    expect(isPrivacyCloudSwapBlocked('privacy_sensitive_to_local', CLOUD_ID)).toBe(true)
    expect(isPrivacyCloudSwapBlocked('privacy_sensitive_to_local', OLLAMA_ID)).toBe(false)
    expect(isPrivacyCloudSwapBlocked('cloud_primary_simple_task', CLOUD_ID)).toBe(false)
    expect(isPrivacyCloudSwapBlocked(undefined, CLOUD_ID)).toBe(false)
  })

  it('localPrimary + 隐私敏感内容 ⇒ 禁用云端降级；本地接不了则硬失败（绝不发云端）', () => {
    state.providers = [
      { id: OLLAMA_ID, type: 'ollama' },
      { id: CLOUD_ID, type: 'openai-compatible' }
    ]
    const sensitiveCtx = { ...simpleCtx, userInput: '身份证号 110105199003071234', privacyLocalEnabled: true }

    const local = decideRoute(cloudTarget, 'localPrimary', sensitiveCtx)
    expect(local.target.providerId).toBe(OLLAMA_ID)
    expect(local.cloudFallbackTarget, '敏感内容不许留云端降级后门').toBeUndefined()
    expect(local.reason).toContain('已禁用云端降级')

    // 良性内容：本地为主 + Ollama 明确失败仍可降级云端（原行为不变）
    const benign = decideRoute(cloudTarget, 'localPrimary', {
      ...sensitiveCtx,
      userInput: '把这段翻译成英文'
    })
    expect(benign.cloudFallbackTarget).toBeDefined()

    // 本地接不了（Ollama 未配置）⇒ 硬失败，而不是顺手发云端
    state.providers = [{ id: CLOUD_ID, type: 'openai-compatible' }]
    const blocked = decideRoute(cloudTarget, 'localPrimary', sensitiveCtx)
    expect(blocked.hardFail).toBe(true)
    expect(blocked.reason).toContain('本地模型无法承接')

    // 图片附件按整图判定，同样禁用云端降级
    state.providers = [
      { id: OLLAMA_ID, type: 'ollama' },
      { id: CLOUD_ID, type: 'openai-compatible' }
    ]
    const image = decideRoute(cloudTarget, 'localPrimary', {
      ...sensitiveCtx,
      userInput: '这张图里写了什么',
      hasAttachments: true,
      hasImageAttachments: true
    })
    expect(image.cloudFallbackTarget).toBeUndefined()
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

// ─── 路线④阶段2：成本预算感知分流 ──────────────────────────────────
describe('阶段2：云端预算压力分流本地（不升云、不跨云端切换、硬禁区不变）', () => {
  const hardStop = {
    level: 'hard_stop' as const,
    scope: 'daily' as const,
    cost: 12,
    limit: 10,
    currency: 'CNY' as const
  }
  const warn = {
    level: 'warn' as const,
    scope: 'monthly' as const,
    cost: 85,
    limit: 100,
    currency: 'USD' as const
  }
  const pricing: UsagePricing = {
    currency: 'CNY',
    prices: { [priceKey(CLOUD_ID, 'cloud-model')]: { input: 2, output: 8 } }
  }
  const capable = () => ({
    tools: true,
    vision: true,
    capabilitiesDeclared: true,
    contextTokens: 8192,
    fetchedAt: 1
  })

  it('cloudOnly + 预算硬停 ⇒ 分流本地 Ollama，estimatedCost 按本地计 0，reason 写明原因', () => {
    const d = decideRoute(cloudTarget, 'cloudOnly', {
      ...simpleCtx,
      estTokens: 1000,
      pricing,
      budget: hardStop
    })
    expect(d).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel },
      strategy: 'cloudOnly',
      reasonCode: 'budget_hard_stop_to_local',
      tier: 'entry',
      budgetDiverted: true
    })
    expect(d.reason).toContain('云端预算硬停')
    expect(d.reason).toContain('今日已花 ¥12.00')
    expect(d.reason).toContain('上限 ¥10.00')
    expect(d.reason).toContain('分流本地 Ollama')
    expect(d.estimatedCost).toEqual({
      currency: 'CNY',
      inputTokens: 1000,
      outputTokens: DEFAULT_AGENT_OUTPUT_TOKENS,
      amount: 0,
      priced: false
    })
    // 绝不能是「从本地降级回云端」方向
    expect(d.fromFallback).toBeUndefined()
  })

  it('cloudOnly + 预算预警 ⇒ 分流本地，原因码为 budget_warn_to_local，币种符号与快照同源', () => {
    const d = decideRoute(cloudTarget, 'cloudOnly', { ...simpleCtx, budget: warn })
    expect(d).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel },
      reasonCode: 'budget_warn_to_local',
      budgetDiverted: true
    })
    expect(d.reason).toContain('云端预算预警')
    expect(d.reason).toContain('本月已花 $85.00')
  })

  it('cloudPrimary 复杂任务 + 硬停 ⇒ 同样分流本地（预算压力覆盖「复杂任务走云端」）', () => {
    const d = decideRoute(cloudTarget, 'cloudPrimary', {
      ...simpleCtx,
      userInput: '帮我重构这个架构模块',
      budget: hardStop
    })
    expect(d).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel },
      strategy: 'cloudPrimary',
      reasonCode: 'budget_hard_stop_to_local',
      budgetDiverted: true
    })
  })

  it('cloudPrimary 简单任务本就分流本地 ⇒ 保持原原因码，不重复标 budgetDiverted', () => {
    const d = decideRoute(cloudTarget, 'cloudPrimary', {
      ...simpleCtx,
      userInput: '把这段翻译成英文',
      budget: hardStop
    })
    expect(d).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel },
      reasonCode: 'cloud_primary_simple_task'
    })
    expect(d.budgetDiverted).toBeUndefined()
  })

  it('硬禁区不变：Agent 需 toolsProven、附件需 visionProven、超上下文窗口 ⇒ 保持云端', () => {
    const agentBlocked = decideRoute(cloudTarget, 'cloudOnly', { ...simpleCtx, agentMode: true, budget: hardStop })
    expect(agentBlocked).toMatchObject({ target: cloudTarget, reasonCode: 'cloud_only' })
    expect(agentBlocked.budgetDiverted).toBeUndefined()

    const visionBlocked = decideRoute(cloudTarget, 'cloudOnly', { ...simpleCtx, hasAttachments: true, budget: hardStop })
    expect(visionBlocked.target).toEqual(cloudTarget)
    expect(visionBlocked.budgetDiverted).toBeUndefined()

    const overflow = decideRoute(cloudTarget, 'cloudOnly', {
      ...simpleCtx,
      estTokens: 4000,
      budget: hardStop,
      capabilitiesFor: () => ({ ...capable(), contextTokens: 4096 })
    })
    expect(overflow.target).toEqual(cloudTarget)
    expect(overflow.budgetDiverted).toBeUndefined()

    // 能力被证实后放行：toolsProven / visionProven 满足即分流
    const agentOk = decideRoute(cloudTarget, 'cloudOnly', {
      ...simpleCtx,
      agentMode: true,
      budget: hardStop,
      capabilitiesFor: capable
    })
    expect(agentOk).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel },
      reasonCode: 'budget_hard_stop_to_local',
      budgetDiverted: true
    })
    const visionOk = decideRoute(cloudTarget, 'cloudOnly', {
      ...simpleCtx,
      hasAttachments: true,
      budget: warn,
      capabilitiesFor: capable
    })
    expect(visionOk).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel },
      reasonCode: 'budget_warn_to_local',
      budgetDiverted: true
    })
  })

  it('无 Ollama / 无预算压力 ⇒ 保持云端原决策', () => {
    expect(decideRoute(cloudTarget, 'cloudOnly', { ...simpleCtx, budget: null }).target).toEqual(cloudTarget)
    expect(decideRoute(cloudTarget, 'cloudOnly', { ...simpleCtx, budget: null }).budgetDiverted).toBeUndefined()

    state.providers = [{ id: CLOUD_ID, type: 'openai-compatible' }]
    const noOllama = decideRoute(cloudTarget, 'cloudOnly', { ...simpleCtx, budget: hardStop })
    expect(noOllama.target).toEqual(cloudTarget)
    expect(noOllama.budgetDiverted).toBeUndefined()
  })

  it('localOnly / localPrimary 不升云：有预算压力仍走本地；无 Ollama 时 localOnly 仍硬失败', () => {
    const localOnly = decideRoute(cloudTarget, 'localOnly', { ...simpleCtx, budget: hardStop })
    expect(localOnly).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel },
      reasonCode: 'local_selected'
    })
    expect(localOnly.budgetDiverted).toBeUndefined()

    const localPrimary = decideRoute(cloudTarget, 'localPrimary', { ...simpleCtx, budget: warn })
    expect(localPrimary).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel },
      reasonCode: 'local_selected'
    })

    state.providers = [{ id: CLOUD_ID, type: 'openai-compatible' }]
    const hardFail = decideRoute(cloudTarget, 'localOnly', { ...simpleCtx, budget: hardStop })
    expect(hardFail).toMatchObject({ target: cloudTarget, hardFail: true, reasonCode: 'local_only_ollama_missing' })
  })

  it('绝不切到其他云端：分流目标只能是 Ollama，且不碰用户手选的其他云端 provider', () => {
    const OTHER_CLOUD = 'other-cloud-uuid'
    state.providers = [
      { id: OTHER_CLOUD, type: 'openai-compatible' },
      { id: CLOUD_ID, type: 'openai-compatible' },
      { id: OLLAMA_ID, type: 'ollama' }
    ]
    const d = decideRoute(cloudTarget, 'cloudOnly', { ...simpleCtx, budget: hardStop })
    expect(d.target.providerId).toBe(OLLAMA_ID)
    expect(d.target.providerId).not.toBe(OTHER_CLOUD)
  })
})

// ─── 路线④阶段3：云端不可达 → 本地回落候选（仅能力判定，是否允许回落由调用方按策略把关）──
describe('阶段3：pickOfflineFallback（云端不可达时的本地回落候选）', () => {
  const capable = () => ({
    tools: true,
    vision: true,
    capabilitiesDeclared: true,
    contextTokens: 8192,
    fetchedAt: 1
  })

  it('本地有 Ollama 且通过门禁 ⇒ 给出本地目标、tier 与可读原因', () => {
    const fb = pickOfflineFallback({ ...simpleCtx, estTokens: 1000 })
    expect(fb).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel },
      tier: 'entry',
      reasonCode: 'cloud_unreachable_to_local'
    })
    expect(fb!.reason).toContain('云端不可达')
    expect(fb!.reason).toContain('回落本地 Ollama')
  })

  it('硬禁区不变：无 Ollama / 附件未证明 vision / 超上下文窗口 / Agent 未证明 tools ⇒ null', () => {
    state.providers = [{ id: CLOUD_ID, type: 'openai-compatible' }]
    expect(pickOfflineFallback(simpleCtx)).toBeNull()

    state.providers = [
      { id: CLOUD_ID, type: 'openai-compatible' },
      { id: OLLAMA_ID, type: 'ollama' }
    ]
    expect(pickOfflineFallback({ ...simpleCtx, hasAttachments: true })).toBeNull()
    expect(pickOfflineFallback({ ...simpleCtx, hasAttachments: true, capabilitiesFor: capable })).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel }
    })
    expect(
      pickOfflineFallback({
        ...simpleCtx,
        estTokens: 4000,
        capabilitiesFor: () => ({ ...capable(), contextTokens: 4096 })
      })
    ).toBeNull()
    expect(pickOfflineFallback({ ...simpleCtx, agentMode: true })).toBeNull()
    expect(pickOfflineFallback({ ...simpleCtx, agentMode: true, capabilitiesFor: capable })).toMatchObject({
      target: { providerId: OLLAMA_ID, model: defaultLocalModel }
    })
  })
})

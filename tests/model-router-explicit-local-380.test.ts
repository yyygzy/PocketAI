// 模型策略路由：手选了本地模型时，策略只该决定「走本地」，不该把模型换成硬件推荐的那一个。
// 截图里的症状是「顶部选 qwen2.5:1.5b，实际/历史气泡写 qwen2.5:3b-instruct-q4_K_M」。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const OLLAMA_ID = 'ollama-uuid-without-ollama-substring'
const state = vi.hoisted(() => ({
  providers: [] as Array<{ id: string; type: string }>,
  config: { shared: 'cloudOnly' as string | null, override: null as string | null },
  // 2026-12-11 追加：硬件画像可变状态，供 tier 对齐测试临时改写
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
    get: () => state.config.shared,
    getEffective: () => state.config.override ?? state.config.shared,
    set: (_key: string, value: string) => { state.config.shared = value }
  }
}))
// 低显存 NVIDIA：pickByHardware 会把 qwen2.5:3b-instruct-q4_K_M 排在首位，
// 正好用来证明「手选 1.5b 时不再被它覆盖」不是碰巧相等。
vi.mock('../src/main/steward/hardware', () => ({
  getHardwareInfo: () => state.hw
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
  state.hw = {
    os: { platform: 'win32', release: '10', arch: 'x64', hostname: 'BOX' },
    cpu: { model: 'X', cores: 8 },
    memory: { total: 16 * 1024 ** 3, free: 8 * 1024 ** 3 },
    gpus: [{ name: 'GTX 1050 Ti', memory: 4 * 1024 ** 3, cuda: true, mps: false }],
    disk: { type: 'SSD', freeSpace: 1024 ** 3, removable: false }
  } as never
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

// ↓↓↓ 2026-12-11 追加：bug 1 tier 对齐 + bug 2 isDefiniteFail 回归钉住 ↓↓↓
import { isDefiniteFail } from '../src/main/agent/model-router'

describe('cloudPrimary · 分流命中时 tier 必须对齐硬件档位', () => {
  it('硬件 flagship (RTX 4090 24GB) → 分流 tier 也该是 flagship，而不是硬写 entry', () => {
    state.hw = {
      os: { platform: 'win32', release: '10', arch: 'x64', hostname: 'BOX' },
      cpu: { model: 'X', cores: 16 },
      memory: { total: 64 * 1024 ** 3, free: 32 * 1024 ** 3 },
      gpus: [{ name: 'RTX 4090', memory: 24 * 1024 ** 3, cuda: true, mps: false }],
      disk: { type: 'NVMe', freeSpace: 50 * 1024 ** 3, removable: false }
    } as never
    const d = decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput: '总结这段很长的文本' })
    expect(d.strategy).toBe('cloudPrimary')
    expect(d.target.providerId).toBe(OLLAMA_ID)
    // 硬件 picks[0] 应该是 qwen2.5:32b-instruct-q4_K_M（flagship 档首位）
    expect(d.target.model).toBe('qwen2.5:32b-instruct-q4_K_M')
    // 核心钉：tier 必须跟硬件对齐，不能硬写 entry
    expect(d.tier).toBe('flagship')
    expect(d.reason).toContain('tier=flagship')
  })

  it('硬件 mainstream (GTX 1660 6GB) → 分流 tier=mainstream，model 是 qwen2.5:7b-instruct-q4_K_M', () => {
    state.hw = {
      os: { platform: 'win32', release: '10', arch: 'x64', hostname: 'BOX' },
      cpu: { model: 'X', cores: 8 },
      memory: { total: 16 * 1024 ** 3, free: 8 * 1024 ** 3 },
      gpus: [{ name: 'GTX 1660', memory: 6 * 1024 ** 3, cuda: true, mps: false }],
      disk: { type: 'SSD', freeSpace: 20 * 1024 ** 3, removable: false }
    } as never
    const d = decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput: '翻译成英文' })
    expect(d.target.providerId).toBe(OLLAMA_ID)
    expect(d.target.model).toBe('qwen2.5:7b-instruct-q4_K_M')
    expect(d.tier).toBe('mainstream')
  })
})

describe('isDefiniteFail 覆盖 Ollama 400 + model not found', () => {
  it('400 + 模型级失败 → 明确失败（模式 4 降级要触发）', () => {
    // Ollama 端点把 JSON 正文直接拼到 message 里的典型形态：400 + model not found → 命中
    expect(isDefiniteFail({ message: "Request failed with status code 400: {\"error\":\"model 'unknown:latest' not found\"}" })).toBe(true)
    // 400 + context length exceeded → 命中
    expect(isDefiniteFail({ message: '{"error":"context length exceeded (requested 40000, max 32768)"}' })).toBe(true)
    // HTTP 500/502/503 → 直接命中（不依赖 model 级信号）
    expect(isDefiniteFail({ message: 'HTTP 500 Internal Server Error' })).toBe(true)
  })

  it('裸 400（只有码没有模型级信号）→ 不算明确失败，留给文本协议分支', () => {
    // 400 + tools not supported 这类"端点能响应但不支持 tools"的错误
    // 应该走文本协议（同端）而不是切云端降级
    expect(isDefiniteFail({ message: 'HTTP 400 Bad Request' })).toBe(false)
    expect(isDefiniteFail({ message: 'HTTP 400: model does not support tools' })).toBe(false)
  })

  it('网络层信号三档都识别', () => {
    expect(isDefiniteFail({ cause: { code: 'ECONNREFUSED' } })).toBe(true)
    expect(isDefiniteFail({ cause: { code: 'ETIMEDOUT' } })).toBe(true)
    expect(isDefiniteFail({ cause: { code: 'ENETUNREACH' } })).toBe(true)
  })

  it('正常错误对象（无匹配信号）→ 不算明确失败，留给 retry 或其他分支处理', () => {
    // 典型：AbortError（应该由引擎上层单独处理，不由 isDefiniteFail 降级）
    expect(isDefiniteFail({ message: 'Aborted' })).toBe(false)
    // 网关 401 Unauthorized —— 不算明确失败（可能是 token 过期或权限问题，降级到云端继续也没用）
    expect(isDefiniteFail({ message: 'HTTP 401 Unauthorized' })).toBe(false)
  })
})

describe('cloudPrimary · 分流关键词边界（保守原则：拿不准 → 云端）', () => {
  // COMPLEX 优先级高于 SIMPLE：同一输入同时命中时应走云端
  it('同时命中复杂+简单关键词（"帮我重构这个架构"）→ 云端，保守不让本地瞎搞', () => {
    const d = decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput: '帮我重构这个架构模块' })
    expect(d.target).toEqual(cloudTarget)
    expect(d.reason).toContain('复杂任务')
  })

  // 纯简单关键词 → Ollama
  it('纯简单关键词（"把这段翻译成英文"）→ 分流 Ollama', () => {
    const d = decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput: '把这段翻译成英文' })
    expect(d.target.providerId).toBe(OLLAMA_ID)
    expect(d.strategy).toBe('cloudPrimary')
  })

  // 关键词 regex 保守方向："帮我转到 json 文件里"（本意是写操作，不是格式转换）
  // regex `/转.*json/` 会贪婪命中 → 误分流 Ollama，但保守性方向正确（本地能跑就行），
  // 这里只证明不会走到云端——更精细的收窄可后续做
  it('未命中任何关键词（"你好"）→ 保守走云端，不会莫名分流', () => {
    const d = decideRoute(cloudTarget, 'cloudPrimary', { ...simpleCtx, userInput: '你好，最近怎么样' })
    expect(d.target).toEqual(cloudTarget)
    expect(d.reason).toContain('默认云端')
  })
})
// ↑↑↑ 2026-12-11 追加 ↑↑↑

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

describe('模型策略硬禁区与兜底', () => {
  it('cloudOnly：始终保留手选云端，不产生 fallback/hardFail', () => {
    const d = decideRoute(cloudTarget, 'cloudOnly', simpleCtx)
    expect(d.target).toEqual(cloudTarget)
    expect(d.fromFallback).toBeUndefined()
    expect(d.hardFail).toBeUndefined()
  })

  it('localOnly：无 Ollama 时 hardFail，绝不把云端 target 当可用目标', () => {
    state.providers = []
    const d = decideRoute(cloudTarget, 'localOnly', simpleCtx)
    expect(d.hardFail).toBe(true)
    expect(d.strategy).toBe('localOnly')
  })

  it('localOnly：Agent 工具或附件场景 hardFail', () => {
    expect(decideRoute(cloudTarget, 'localOnly', { ...simpleCtx, agentMode: true }).hardFail).toBe(true)
    expect(decideRoute(cloudTarget, 'localOnly', { ...simpleCtx, hasAttachments: true }).hardFail).toBe(true)
  })

  it('localPrimary：无 Ollama 时走云端并标记 fromFallback', () => {
    state.providers = []
    const d = decideRoute(cloudTarget, 'localPrimary', simpleCtx)
    expect(d.target).toEqual(cloudTarget)
    expect(d.fromFallback).toBe(true)
    expect(d.hardFail).toBeUndefined()
  })
})

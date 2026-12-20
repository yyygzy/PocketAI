// @vitest-environment node
// P1-1：用真实 usage 校准 token 估算
//
// 口径：factor = 真实 prompt tokens / 未校准的估算 prompt tokens。
// 这里钉住四件事：① 纯数学（EWMA / 夹逼 / 小样本忽略）；② 持久化与坏数据容错；
// ③ 三家 usage 的输入口径归一（Anthropic 原生要加回 cache_read）；④ 规划/治理/路由
// 在传入系数后真的按校准尺子算，且缺省系数时与旧口径逐字一致。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  providers: {} as Record<string, { type?: string }>
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))
vi.mock('../src/main/db/database', () => ({ dbService: { getHandle: () => ({}) } }))
vi.mock('../src/main/db/must-get', () => ({ mustGet: () => null }))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: { getAdapter: () => ({ streamChat: async () => ({ content: '' }) }) }
}))
vi.mock('../src/main/knowledge/rag', () => ({
  ragService: { retrieve: async () => ({ chunks: [] }), buildContext: () => '' }
}))
vi.mock('../src/main/tools/registry', () => ({
  toolRegistry: {
    filterByPermissions: () => [],
    list: () => [],
    formatForPrompt: () => '',
    execute: async () => ({ content: '', isError: false })
  }
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => h.store.get(k) ?? null,
    set: (k: string, v: string) => {
      h.store.set(k, v)
    },
    delete: (k: string) => {
      h.store.delete(k)
    }
  }
}))
vi.mock('../src/main/db/repositories/provider.repo', () => ({
  providerRepo: { get: (id: string) => h.providers[id] }
}))

import {
  calibrateTokens,
  estimateRouteTokens,
  estimateTokens,
  nextTokenCalibration,
  normalizeCalibrationFactor,
  type TokenCalibrationEntry
} from '../src/main/agent/token-estimate'
import {
  TOKEN_CALIBRATION_MAX_ENTRIES,
  TOKEN_CALIBRATION_STORE_KEY,
  actualPromptTokensOf,
  clearTokenCalibrationCache,
  getTokenCalibrationFactor,
  recordTokenCalibration,
  recordTokenCalibrationFromUsage
} from '../src/main/agent/token-calibration'
import { estimateContextMessagesTokens, governLiveContext } from '../src/main/agent/context-overflow'
import { planHistoryWindow } from '../src/main/agent/engine'
import type { MessageRecord } from '../src/shared/types'
import type { AdapterChatMessage } from '../src/main/providers/types'

function rec(id: string, role: MessageRecord['role'], content: string): MessageRecord {
  return {
    id,
    conversationId: 'c1',
    role,
    content,
    provider: 'p1',
    model: 'm1',
    status: 'done',
    parentId: null,
    createdAt: Number(id.replace(/\D/g, '')) || 1
  } as MessageRecord
}

function turns(count: number, eachChars = 40): MessageRecord[] {
  const out: MessageRecord[] = []
  for (let i = 1; i <= count; i++) {
    out.push(rec(`u${i}`, 'user', '问'.repeat(eachChars)))
    out.push(rec(`a${i}`, 'assistant', '答'.repeat(eachChars)))
  }
  return out
}

describe('① 纯数学：系数换算 / EWMA / 夹逼 / 小样本', () => {
  it('缺省或非法系数按 1 处理；合法系数夹到 [0.5, 2.0]', () => {
    expect(normalizeCalibrationFactor(undefined)).toBe(1)
    expect(normalizeCalibrationFactor(null)).toBe(1)
    expect(normalizeCalibrationFactor(Number.NaN)).toBe(1)
    expect(normalizeCalibrationFactor(0)).toBe(1)
    expect(normalizeCalibrationFactor(-2)).toBe(1)
    expect(normalizeCalibrationFactor(0.1)).toBe(0.5)
    expect(normalizeCalibrationFactor(9)).toBe(2)
    expect(normalizeCalibrationFactor(0.83)).toBe(0.83)
  })

  it('calibrateTokens：无系数原样；>1 向上取整；<1 按比例缩小', () => {
    expect(calibrateTokens(1000, undefined)).toBe(1000)
    expect(calibrateTokens(1000, 1)).toBe(1000)
    expect(calibrateTokens(1000, 1.2)).toBe(1200)
    expect(calibrateTokens(101, 0.83)).toBe(84) // 83.83 → 84
    expect(calibrateTokens(1000, 0.83)).toBe(830)
    expect(calibrateTokens(-5, 1.2)).toBe(0)
  })

  it('首个样本直接取真实/估算；后续样本 EWMA 平滑（alpha=0.3）', () => {
    const first = nextTokenCalibration(undefined, 1000, 830, 111)
    expect(first).toEqual({ factor: 0.83, samples: 1, updatedAt: 111 })
    const second = nextTokenCalibration(first!, 1000, 700, 222)
    // 0.83 + (0.7 - 0.83) * 0.3 = 0.791
    expect(second).toEqual({ factor: 0.791, samples: 2, updatedAt: 222 })
  })

  it('比例夹在 [0.5, 2.0]：极端单次样本不会把系数带飞', () => {
    expect(nextTokenCalibration(undefined, 1000, 10_000)?.factor).toBe(2)
    expect(nextTokenCalibration(undefined, 1000, 1)?.factor).toBe(0.5)
    const prev: TokenCalibrationEntry = { factor: 1, samples: 3, updatedAt: 1 }
    // ratio 被夹到 2，EWMA：1 + (2 - 1) * 0.3 = 1.3
    expect(nextTokenCalibration(prev, 1000, 99_999)?.factor).toBe(1.3)
  })

  it('估算量太小 / 真实计数无效时返回 null（不更新）', () => {
    expect(nextTokenCalibration(undefined, 255, 300)).toBeNull()
    expect(nextTokenCalibration(undefined, 1000, 0)).toBeNull()
    expect(nextTokenCalibration(undefined, 1000, Number.NaN)).toBeNull()
    expect(nextTokenCalibration(undefined, Number.NaN, 100)).toBeNull()
  })
})

describe('② 三家 usage 的输入口径归一', () => {
  it('OpenAI 兼容 / Gemini：promptTokens 已含缓存命中，不重复加', () => {
    expect(actualPromptTokensOf({ promptTokens: 800, cachedTokens: 300 }, 'openai-compatible')).toBe(800)
    expect(actualPromptTokensOf({ promptTokens: 800, cachedTokens: 300 }, 'gemini')).toBe(800)
    expect(actualPromptTokensOf({ promptTokens: 800, cachedTokens: 300 })).toBe(800)
  })

  it('Anthropic 原生：input_tokens 不含 cache_read，需要相加', () => {
    expect(actualPromptTokensOf({ promptTokens: 500, cachedTokens: 300 }, 'anthropic')).toBe(800)
    expect(actualPromptTokensOf({ promptTokens: 500 }, 'anthropic')).toBe(500)
  })

  it('usage 缺失或 promptTokens 非正数 → null', () => {
    expect(actualPromptTokensOf(undefined)).toBeNull()
    expect(actualPromptTokensOf({ promptTokens: 0 })).toBeNull()
    expect(actualPromptTokensOf({ promptTokens: -3 })).toBeNull()
  })
})

describe('③ 持久化：读写、坏数据容错、条数上限、缓存失效', () => {
  beforeEach(() => {
    h.store.clear()
    h.providers = {}
    clearTokenCalibrationCache()
  })

  it('记一次样本后同步可读，并落进 app_config 的 JSON 表', () => {
    const entry = recordTokenCalibration('p1', 'm1', 1000, 830, 100)
    expect(entry).toEqual({ factor: 0.83, samples: 1, updatedAt: 100 })
    expect(getTokenCalibrationFactor('p1', 'm1')).toBe(0.83)
    const stored = JSON.parse(h.store.get(TOKEN_CALIBRATION_STORE_KEY) ?? '{}')
    expect(stored['p1::m1']).toEqual({ factor: 0.83, samples: 1, updatedAt: 100 })
    // 没有样本的模型返回 undefined（调用方按 1 处理）
    expect(getTokenCalibrationFactor('p1', 'other')).toBeUndefined()
    expect(getTokenCalibrationFactor('', 'm1')).toBeUndefined()
  })

  it('连续样本走 EWMA，samples 递增', () => {
    recordTokenCalibration('p1', 'm1', 1000, 830, 1)
    const second = recordTokenCalibration('p1', 'm1', 1000, 700, 2)
    expect(second).toEqual({ factor: 0.791, samples: 2, updatedAt: 2 })
    expect(getTokenCalibrationFactor('p1', 'm1')).toBe(0.791)
  })

  it('估算量低于最小样本阈值时不记、不改已有系数', () => {
    recordTokenCalibration('p1', 'm1', 1000, 830, 1)
    expect(recordTokenCalibration('p1', 'm1', 255, 500, 2)).toBeNull()
    expect(getTokenCalibrationFactor('p1', 'm1')).toBe(0.83)
  })

  it('按 provider 类型归一真实 usage 后再记（OpenAI vs Anthropic）', () => {
    h.providers['p4'] = { type: 'openai-compatible' }
    recordTokenCalibrationFromUsage('p4', 'm1', 1000, { promptTokens: 800, cachedTokens: 300 })
    expect(getTokenCalibrationFactor('p4', 'm1')).toBe(0.8)

    h.providers['p5'] = { type: 'anthropic' }
    recordTokenCalibrationFromUsage('p5', 'm1', 1000, { promptTokens: 500, cachedTokens: 300 })
    expect(getTokenCalibrationFactor('p5', 'm1')).toBe(0.8)
  })

  it('usage 缺失不记样本；读 provider 失败也不抛', () => {
    expect(recordTokenCalibrationFromUsage('p1', 'm1', 1000, undefined)).toBeNull()
    h.providers['p6'] = { type: 'anthropic' }
    recordTokenCalibrationFromUsage('p6', 'm1', 1000, { promptTokens: 900, cachedTokens: 100 })
    expect(getTokenCalibrationFactor('p6', 'm1')).toBe(1)
  })

  it('清缓存后从持久化表重新读回（模拟重启）', () => {
    recordTokenCalibration('p1', 'm1', 1000, 830, 1)
    clearTokenCalibrationCache()
    expect(getTokenCalibrationFactor('p1', 'm1')).toBe(0.83)
  })

  it('存储内容损坏/条目非法时按无样本处理，不抛错', () => {
    h.store.set(TOKEN_CALIBRATION_STORE_KEY, '{not json')
    expect(getTokenCalibrationFactor('p1', 'm1')).toBeUndefined()
    h.store.set(
      TOKEN_CALIBRATION_STORE_KEY,
      JSON.stringify({
        'p1::bad-factor': { factor: 9, samples: 2, updatedAt: 1 },
        'p1::bad-samples': { factor: 0.9, samples: 0, updatedAt: 1 },
        'p1::ok': { factor: 0.85, samples: 3, updatedAt: 1 }
      })
    )
    clearTokenCalibrationCache()
    expect(getTokenCalibrationFactor('p1', 'bad-factor')).toBeUndefined()
    expect(getTokenCalibrationFactor('p1', 'bad-samples')).toBeUndefined()
    expect(getTokenCalibrationFactor('p1', 'ok')).toBe(0.85)
  })

  it('最多保留 32 条，按最近更新淘汰最旧条目', () => {
    for (let i = 0; i < TOKEN_CALIBRATION_MAX_ENTRIES + 8; i++) {
      recordTokenCalibration('p1', `m${i}`, 1000, 900, 1000 + i)
    }
    const stored = JSON.parse(h.store.get(TOKEN_CALIBRATION_STORE_KEY) ?? '{}') as Record<string, unknown>
    expect(Object.keys(stored)).toHaveLength(TOKEN_CALIBRATION_MAX_ENTRIES)
    expect(stored['p1::m0']).toBeUndefined()
    expect(stored[`p1::m${TOKEN_CALIBRATION_MAX_ENTRIES + 7}`]).toBeDefined()
    expect(getTokenCalibrationFactor('p1', 'm0')).toBeUndefined()
  })
})

describe('④ 规划 / 治理 / 路由按校准后的尺子算', () => {
  const SYSTEM = '你是助手'
  const NO_TOOLS: never[] = []

  it('planHistoryWindow：系数同时缩放固定开销与历史组，预算与装下的轮数随之变化', () => {
    const all = turns(30)
    const base = planHistoryWindow({
      allHistory: all,
      systemPrompt: SYSTEM,
      tools: NO_TOOLS,
      declaredTokens: 4000,
      outputReserveTokens: 500
    })
    const same = planHistoryWindow({
      allHistory: all,
      systemPrompt: SYSTEM,
      tools: NO_TOOLS,
      declaredTokens: 4000,
      outputReserveTokens: 500,
      calibrationFactor: 1
    })
    expect(same).toEqual(base)

    const scaled = planHistoryWindow({
      allHistory: all,
      systemPrompt: SYSTEM,
      tools: NO_TOOLS,
      declaredTokens: 4000,
      outputReserveTokens: 500,
      calibrationFactor: 1.5
    })
    const rawStatic = estimateTokens(SYSTEM) + estimateTokens('[]')
    expect(base.fixedTokens).toBe(rawStatic)
    expect(scaled.fixedTokens).toBe(Math.ceil(rawStatic * 1.5))
    expect(scaled.budgetTokens).toBeLessThan(base.budgetTokens as number)
    expect(scaled.historyTokens).toBeGreaterThan(base.historyTokens)
    expect(scaled.windowed.length).toBeLessThan(base.windowed.length)
    // 被窗口切掉的必须进 early，守恒不丢消息
    expect(scaled.early.length + scaled.windowed.length).toBe(all.length)
  })

  it('planHistoryWindow：未声明窗口的分支不受系数影响', () => {
    const all = turns(18)
    const a = planHistoryWindow({ allHistory: all, systemPrompt: SYSTEM, tools: NO_TOOLS, declaredTokens: null })
    const b = planHistoryWindow({
      allHistory: all,
      systemPrompt: SYSTEM,
      tools: NO_TOOLS,
      declaredTokens: null,
      calibrationFactor: 2
    })
    expect(b).toEqual(a)
  })

  it('governLiveContext：系数把估算顶过 72% 水位时触发治理', () => {
    const msgs: AdapterChatMessage[] = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '问'.repeat(100) }
    ]
    const raw = estimateContextMessagesTokens(msgs)
    const opts = { declaredWindow: 200, outputReserveTokens: 0, fixedTokens: 0 }
    // raw=73，阈值=144：未校准不触发；×2=146 > 144 触发
    expect(governLiveContext(msgs, { ...opts, calibrationFactor: 1 }).triggered).toBe(false)
    const hit = governLiveContext(msgs, { ...opts, calibrationFactor: 2 })
    expect(hit.triggered).toBe(true)
    expect(hit.tokensBefore).toBe(raw * 2)
    expect(hit.usableInputTokens).toBe(200)
  })

  it('estimateRouteTokens：系数只作用在总量上，未传时与旧口径一致', () => {
    const input = { userInput: '你好世界' }
    const raw = estimateRouteTokens(input)
    expect(raw).toBe(estimateTokens('你好世界'))
    expect(estimateRouteTokens({ ...input, calibrationFactor: 1 })).toBe(raw)
    expect(estimateRouteTokens({ ...input, calibrationFactor: 1.5 })).toBe(Math.ceil(raw * 1.5))
  })
})

// 路线④延续/新增范围（台账无单独条目）：只读离线评测集。
// 以 tests/fixtures/route-eval-sample.json 为唯一输入，逐条跑 decideRoute / pickOfflineFallback，
// 钉住路由码分布、可达码覆盖与本地承接率口径；不触真实 DB/网络，不改主链路。
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect, beforeAll, vi } from 'vitest'

const OLLAMA_ID = 'ollama-local'
const CLOUD_ID = 'cloud-main'
const state = vi.hoisted(() => ({
  providers: [] as Array<{ id: string; type: string }>,
  capabilities: null as {
    tools: boolean
    vision: boolean
    capabilitiesDeclared: boolean
    contextTokens: number | null
    fetchedAt: number
  } | null,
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
  appConfigRepo: { get: () => null, getEffective: () => 'cloudOnly', set: () => {} }
}))
vi.mock('../src/main/steward/hardware', () => ({
  getHardwareInfo: () => state.hw
}))

import {
  decideRoute,
  pickOfflineFallback,
  isLocalProvider
} from '../src/main/agent/model-router'
import { ROUTE_REASON_CODES } from '../src/shared/model-route-codes'
import type { RouteReasonCode } from '../src/shared/model-route-codes'
import type { RouteContext } from '../src/main/agent/model-router'
import type { ChatTarget } from '../src/shared/types'

type CapabilityName = 'none' | 'full' | 'vision' | 'tools'

interface EvalCase {
  id: string
  mode: 'decideRoute' | 'offlineFallback'
  strategy: string
  originalTarget: 'cloud' | 'local'
  env: { providers: 'both' | 'cloudOnly'; capabilities: CapabilityName }
  ctx: Record<string, unknown> | null
  expected: {
    reasonCode?: RouteReasonCode
    fallbackCode?: RouteReasonCode | null
    localHandled: boolean
    hardFail?: boolean
    budgetDiverted?: boolean
    cloudFallbackTarget?: boolean
  }
}

interface EvalFixture {
  version: number
  name: string
  scope: string
  decideRouteUnreachableCodes: RouteReasonCode[]
  profiles: {
    providers: Record<string, Array<{ id: string; type: string }>>
    capabilities: Record<CapabilityName, typeof state.capabilities>
    budget: Record<string, {
      level: 'hard_stop' | 'warn'
      scope: 'daily' | 'monthly'
      cost: number
      limit: number
      currency: 'CNY' | 'USD'
    }>
  }
  cases: EvalCase[]
}

interface EvalRow {
  id: string
  mode: EvalCase['mode']
  code: RouteReasonCode | null
  localHandled: boolean
  issues: string[]
}

const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), 'tests/fixtures/route-eval-sample.json'), 'utf8')
) as EvalFixture

const ALL_CODES = new Set<string>(ROUTE_REASON_CODES)

function profileOf<T>(table: Record<string, T>, name: string, kind: string, caseId: string): T {
  if (!Object.prototype.hasOwnProperty.call(table, name)) {
    throw new Error(`case ${caseId}: 未知 ${kind} profile "${name}"`)
  }
  return table[name]!
}

function buildCtx(c: EvalCase): RouteContext | undefined {
  const raw = c.ctx
  if (raw === null) return undefined
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`case ${c.id}: ctx 必须是对象或 null`)
  }
  const ctx: RouteContext = {
    userInput: String(raw.userInput ?? ''),
    hasAttachments: Boolean(raw.hasAttachments),
    agentMode: Boolean(raw.agentMode),
    estTokens: Number(raw.estTokens ?? 0),
    capabilitiesFor: (providerId, model) => {
      if (providerId !== OLLAMA_ID || !model) return undefined
      return state.capabilities ? { ...state.capabilities } : undefined
    }
  }
  if (raw.hasImageAttachments !== undefined) ctx.hasImageAttachments = Boolean(raw.hasImageAttachments)
  if (raw.privacyLocalEnabled !== undefined) ctx.privacyLocalEnabled = Boolean(raw.privacyLocalEnabled)
  if (raw.privacyScanText !== undefined) ctx.privacyScanText = String(raw.privacyScanText)
  if (raw.requiresTools !== undefined) ctx.requiresTools = Boolean(raw.requiresTools)
  if (raw.budget !== undefined && raw.budget !== null) {
    ctx.budget = profileOf(fixture.profiles.budget, String(raw.budget), 'budget', c.id)
  }
  return ctx
}

function targetOf(c: EvalCase): ChatTarget {
  if (c.originalTarget === 'local') return { providerId: OLLAMA_ID, model: 'qwen2.5:3b-instruct-q4_K_M' }
  if (c.originalTarget === 'cloud') return { providerId: CLOUD_ID, model: 'cloud-model' }
  throw new Error(`case ${c.id}: 未知 originalTarget "${c.originalTarget}"`)
}

function evaluateCase(c: EvalCase): EvalRow {
  if (!c.expected || typeof c.expected.localHandled !== 'boolean') {
    throw new Error(`case ${c.id}: expected.localHandled 必填且必须是布尔值`)
  }
  state.providers = profileOf(fixture.profiles.providers, c.env.providers, 'providers', c.id)
  state.capabilities = profileOf(fixture.profiles.capabilities, c.env.capabilities, 'capabilities', c.id)
  const ctx = buildCtx(c)
  const original = targetOf(c)
  const issues: string[] = []

  let code: RouteReasonCode | null
  let localHandled: boolean
  if (c.mode === 'decideRoute') {
    if (!c.expected.reasonCode || !ALL_CODES.has(c.expected.reasonCode)) {
      throw new Error(`case ${c.id}: expected.reasonCode 必须是 ROUTE_REASON_CODES 成员`)
    }
    const d = decideRoute(original, c.strategy, ctx)
    code = d.reasonCode
    localHandled = !d.hardFail && isLocalProvider(d.target.providerId)
    if (code !== c.expected.reasonCode) {
      issues.push(`reasonCode 期望 ${c.expected.reasonCode}，实际 ${code}`)
    }
    if (c.expected.hardFail !== undefined && Boolean(d.hardFail) !== c.expected.hardFail) {
      issues.push(`hardFail 期望 ${c.expected.hardFail}，实际 ${Boolean(d.hardFail)}`)
    }
    if (c.expected.budgetDiverted !== undefined && Boolean(d.budgetDiverted) !== c.expected.budgetDiverted) {
      issues.push(`budgetDiverted 期望 ${c.expected.budgetDiverted}，实际 ${Boolean(d.budgetDiverted)}`)
    }
    if (
      c.expected.cloudFallbackTarget !== undefined &&
      Boolean(d.cloudFallbackTarget) !== c.expected.cloudFallbackTarget
    ) {
      issues.push(`cloudFallbackTarget 期望 ${c.expected.cloudFallbackTarget}，实际 ${Boolean(d.cloudFallbackTarget)}`)
    }
  } else if (c.mode === 'offlineFallback') {
    if (!Object.prototype.hasOwnProperty.call(c.expected, 'fallbackCode')) {
      throw new Error(`case ${c.id}: offlineFallback 必须声明 expected.fallbackCode`)
    }
    const f = ctx ? pickOfflineFallback(ctx) : null
    code = f?.reasonCode ?? null
    localHandled = f ? isLocalProvider(f.target.providerId) : false
    if (code !== c.expected.fallbackCode) {
      issues.push(`fallbackCode 期望 ${c.expected.fallbackCode ?? 'null'}，实际 ${code ?? 'null'}`)
    }
  } else {
    throw new Error(`case ${c.id}: 未知 mode`)
  }

  if (code !== null && !ALL_CODES.has(code)) issues.push(`实际码 ${code} 不在 ROUTE_REASON_CODES`)
  if (localHandled !== c.expected.localHandled) {
    issues.push(`localHandled 期望 ${c.expected.localHandled}，实际 ${localHandled}`)
  }
  return { id: c.id, mode: c.mode, code, localHandled, issues }
}

let rows: EvalRow[] = []
beforeAll(() => {
  state.hw = {
    os: { platform: 'win32', release: '10', arch: 'x64', hostname: 'BOX' },
    cpu: { model: 'X', cores: 8 },
    memory: { total: 16 * 1024 ** 3, free: 8 * 1024 ** 3 },
    gpus: [{ name: 'GTX 1050 Ti', memory: 4 * 1024 ** 3, cuda: true, mps: false }],
    disk: { type: 'SSD', freeSpace: 1024 ** 3, removable: false }
  } as never
  rows = fixture.cases.map(evaluateCase)
})

describe('路线④路由离线评测：路由码分布与本地承接率', () => {
  it('评测集非空且每条样本都有 id 与期望值', () => {
    expect(fixture.cases.length).toBeGreaterThan(0)
    expect(new Set(fixture.cases.map((c) => c.id)).size).toBe(fixture.cases.length)
    expect(rows).toHaveLength(fixture.cases.length)
  })

  it.each(fixture.cases)('$id', (c) => {
    const row = rows.find((r) => r.id === c.id)
    if (!row) throw new Error(`case ${c.id}: 缺失评测结果`)
    expect(row.issues, `${c.id} 期望 ${JSON.stringify(c.expected)}，实际 ${row.code}/${row.localHandled}`).toEqual([])
  })

  // decideRoute 不产出的码由评测集显式声明：未知策略归一、离线回落属运行时通道
  it('decideRoute 可达码全覆盖，且只在评测集声明不可达码', () => {
    const unreachable = new Set<string>(fixture.decideRouteUnreachableCodes)
    for (const code of unreachable) expect(ALL_CODES.has(code), `不可达码 ${code} 不在枚举`).toBe(true)
    const covered = new Set(rows.filter((r) => r.mode === 'decideRoute').map((r) => r.code))
    expect([...covered].filter((c) => !ALL_CODES.has(c ?? ''))).toEqual([])
    expect([...covered].filter((c) => unreachable.has(c ?? ''))).toEqual([])
    const expectedReachable = ROUTE_REASON_CODES.filter((c) => !unreachable.has(c)).sort()
    expect([...covered].sort()).toEqual(expectedReachable)
    expect(rows.filter((r) => r.mode === 'offlineFallback').map((r) => r.code)).toContain(
      'cloud_unreachable_to_local'
    )
  })

  it('输出路由码分布与本地承接率（分母＝全部样本，不跳过任何 case）', () => {
    const total = rows.length
    const distribution = new Map<string, number>()
    for (const r of rows) {
      const key = r.code ?? '(无本地回落)'
      distribution.set(key, (distribution.get(key) ?? 0) + 1)
    }
    const localHandled = rows.filter((r) => r.localHandled).length
    expect(localHandled).toBeGreaterThan(0)
    expect(localHandled).toBeLessThan(total)
    const lines = [
      `[${fixture.name}] 样本总数 ${total}，本地承接率 ${(localHandled / total * 100).toFixed(1)}% (${localHandled}/${total})`,
      ...[...distribution.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([code, n]) => `  ${code}: ${n} (${(n / total * 100).toFixed(1)}%)`)
    ]
    process.stdout.write(`${lines.join('\n')}\n`)
  })
})

// 路线④ 契约闸门：模型路由与成本/离线策略四阶段底线。
// 任何后续改动若破坏这些承诺（预算分流阈值/开关失效、默认行为变脸、
// 四语文案缺键或动态 t() 键、路由快照不上屏、网络不可达判定放宽）会在这里直接变红。
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { zh } from '../src/renderer/src/i18n/zh'
import { en } from '../src/renderer/src/i18n/en'
import { ja } from '../src/renderer/src/i18n/ja'
import { ko } from '../src/renderer/src/i18n/ko'
import {
  pickRouteBudgetPressure,
  ROUTE_BUDGET_WARN_RATIO,
  ROUTE_BUDGET_DIVERT_DEFAULT_THRESHOLD_PERCENT
} from '../src/shared/budget-pressure'
import { isNetworkUnreachableError } from '../src/shared/net-unreachable'

const ROOT = path.resolve(__dirname, '..')
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const ROUTE_REASON_KEYS = [
  'chat.routeReason.budgetHardStop',
  'chat.routeReason.budgetWarn',
  'chat.routeReason.cloudUnreachable',
  'chat.routeReason.cloudPrimarySimpleTask',
  'chat.routeReason.localPrimaryAgentToCloud',
  'chat.routeReason.localPrimaryAttachmentToCloud',
  'chat.routeReason.localPrimaryOllamaMissing',
  'chat.routeReason.privacySensitive'
] as const

const BUDGET_ROUTE_KEYS = [
  'usage.budgetRouteDivert',
  'usage.budgetRouteDivertHint',
  'usage.budgetRouteThreshold',
  'usage.budgetRouteDivertStateOn',
  'usage.budgetRouteDivertStateOff',
  'usage.budgetRouteThresholdInvalid'
] as const

const OFFLINE_FALLBACK_KEYS = [
  'usage.routeOfflineFallback',
  'usage.routeOfflineFallbackHint',
  'usage.routeOfflineFallbackStateOn',
  'usage.routeOfflineFallbackStateOff'
] as const

const PRIVACY_ROUTE_KEYS = [
  'usage.routePrivacyLocal',
  'usage.routePrivacyLocalHint',
  'usage.routePrivacyLocalStateOn',
  'usage.routePrivacyLocalStateOff'
] as const

/** 隐私开关下知识库 embedding 的界面提示（知识库设置页表单 + 库清单标记） */
const KB_PRIVACY_KEYS = ['kb.privacyEmbeddingHint', 'kb.privacyEmbeddingBadge'] as const

const ROUTE_DETAIL_KEYS = [
  'chat.routeStrategy.cloudOnly',
  'chat.routeStrategy.localOnly',
  'chat.routeStrategy.cloudPrimary',
  'chat.routeStrategy.localPrimary',
  'chat.routeDetail.strategy',
  'chat.routeDetail.model',
  'chat.routeDetail.cost',
  'chat.routeDetail.costLocal',
  'chat.routeDetail.costUnpriced',
  'chat.routeDetail.budgetDiverted',
  'chat.routeDetail.budgetNotDiverted'
] as const

const dicts: Record<string, Record<string, string>> = {
  zh: zh as unknown as Record<string, string>,
  en: en as unknown as Record<string, string>,
  ja: ja as unknown as Record<string, string>,
  ko: ko as unknown as Record<string, string>
}

const warnStatus = (over: Partial<Parameters<typeof pickRouteBudgetPressure>[0]> = {}) => ({
  hardBlock: false,
  warn: true,
  daily: null as number | null,
  monthly: 100 as number | null,
  todayCost: 0,
  monthCost: 60,
  ...over
})

describe('路线④契约闸门：预算压力判定与阈值（阶段2/4）', () => {
  it('默认阈值 80% 与 0.8 预警比同源；缺省参数行为不变', () => {
    expect(ROUTE_BUDGET_WARN_RATIO).toBe(0.8)
    expect(ROUTE_BUDGET_DIVERT_DEFAULT_THRESHOLD_PERCENT).toBe(80)
    expect(pickRouteBudgetPressure(warnStatus())).toBeNull()
    expect(pickRouteBudgetPressure(warnStatus({ monthCost: 80 }))).toMatchObject({
      level: 'warn',
      scope: 'monthly'
    })
  })

  it('设置页阈值生效：50% 时 60/100 触发预警；61% 时不触发', () => {
    expect(pickRouteBudgetPressure(warnStatus(), 0.5)).toMatchObject({
      level: 'warn',
      scope: 'monthly',
      cost: 60,
      limit: 100
    })
    expect(pickRouteBudgetPressure(warnStatus(), 0.61)).toBeNull()
  })

  it('非法阈值（0 / 1 / NaN）回退默认 80%', () => {
    for (const bad of [0, 1, -0.5, Number.NaN]) {
      expect(pickRouteBudgetPressure(warnStatus({ monthCost: 85 }), bad)).toMatchObject({ level: 'warn' })
      expect(pickRouteBudgetPressure(warnStatus({ monthCost: 79 }), bad)).toBeNull()
    }
  })

  it('硬停优先于预警，且上限为 0/负数时不触发预警', () => {
    expect(
      pickRouteBudgetPressure({
        hardBlock: true,
        warn: true,
        daily: 10,
        monthly: null,
        todayCost: 10,
        monthCost: 0
      })
    ).toMatchObject({ level: 'hard_stop', scope: 'daily' })
    expect(pickRouteBudgetPressure(warnStatus({ monthly: 0, monthCost: 0 }))).toBeNull()
  })
})

describe('路线④契约闸门：设置页配置与界面接入（阶段4）', () => {
  it('配置键与缺省值：开关缺省开（仅 "0" 关闭）、阈值 1–99 整数缺省 80', () => {
    const repo = read('src/main/db/repositories/app-config.repo.ts')
    expect(repo).toContain("ROUTE_BUDGET_DIVERT_ENABLED: 'route_budget_divert_enabled'")
    expect(repo).toContain("ROUTE_BUDGET_DIVERT_THRESHOLD: 'route_budget_divert_threshold'")
    expect(repo).toContain('isRouteBudgetDivertEnabled(): boolean')
    expect(repo).toContain("return this.get(KEYS.ROUTE_BUDGET_DIVERT_ENABLED) !== '0'")
    expect(repo).toContain('getRouteBudgetDivertThresholdPercent(): number')
    expect(repo).toContain('n >= 1 && n <= 99 ? n : 80')
  })

  it('路由前读取：开关关闭直接不读预算压力；阈值除以 100 传入判定', () => {
    const src = read('src/main/usage/route-budget.ts')
    expect(src).toContain('appConfigRepo.isRouteBudgetDivertEnabled()')
    expect(src).toContain('if (!enabled) return null')
    expect(src).toContain('appConfigRepo.getRouteBudgetDivertThresholdPercent() / 100')
    expect(src).toContain('pickRouteBudgetPressure(usageService.getBudgetStatus(pricing.prices), warnRatio)')
  })

  it('IPC 契约：USAGE_BUDGET_SET 扩展可选开关与 1–99 整数阈值，preload 透传', () => {
    const ipc = read('src/main/ipc/handlers/messages.ts')
    expect(ipc).toContain('setRouteBudgetDivertEnabled(routeDivertEnabled)')
    expect(ipc).toContain('setRouteBudgetDivertThresholdPercent(routeDivertThreshold)')
    expect(ipc).toContain('z.boolean().optional(), z.boolean().optional(), z.boolean().optional(), z.number().int().min(1).max(99).optional()')
    const preload = read('src/preload/api/chat.ts')
    expect(preload).toContain('setUsageBudget: (daily: number | null, monthly: number | null, hardBlock?: boolean, warn?: boolean, routeDivertEnabled?: boolean, routeDivertThreshold?: number, routeOfflineFallbackEnabled?: boolean, routePrivacyLocalEnabled?: boolean)')
  })

  it('离线回落开关配置：缺省开（仅 "0" 关闭），设置页/服务贯通', () => {
    const repo = read('src/main/db/repositories/app-config.repo.ts')
    expect(repo).toContain("ROUTE_OFFLINE_FALLBACK_ENABLED: 'route_offline_fallback_enabled'")
    expect(repo).toContain('isRouteOfflineFallbackEnabled(): boolean')
    expect(repo).toContain("return this.get(KEYS.ROUTE_OFFLINE_FALLBACK_ENABLED) !== '0'")
    expect(repo).toContain('setRouteOfflineFallbackEnabled(enabled: boolean): void')
    const ipc = read('src/main/ipc/handlers/messages.ts')
    expect(ipc).toContain('setRouteOfflineFallbackEnabled(routeOfflineFallbackEnabled)')
    const panel = read('src/renderer/src/modules/settings/UsagePanel.tsx')
    expect(panel).toContain("data-testid=\"usage-route-offline-fallback-toggle\"")
    expect(panel).toContain("data-testid=\"usage-route-offline-fallback-state\"")
    const usage = read('src/main/usage/usage-service.ts')
    expect(usage).toContain('routeOfflineFallbackEnabled: appConfigRepo.isRouteOfflineFallbackEnabled()')
  })

  it('设置页：阈值校验 1–99 整数，开关/阈值/状态各有 testid，关闭开关时阈值输入禁用', () => {
    const panel = read('src/renderer/src/modules/settings/UsagePanel.tsx')
    expect(panel).toContain("data-testid=\"usage-route-divert-toggle\"")
    expect(panel).toContain("data-testid=\"usage-route-divert-threshold\"")
    expect(panel).toContain("data-testid=\"usage-route-divert-state\"")
    expect(panel).toContain('disabled={!budgetRouteDivertDraft}')
    expect(panel).toContain('Number.isInteger(threshold)')
    expect(panel).toContain("t('usage.budgetRouteThresholdInvalid')")
    expect(panel).toContain('window.pocketai.setUsageBudget(daily, monthly, budgetHardBlockDraft, budgetWarnDraft, budgetRouteDivertDraft, threshold, budgetOfflineFallbackDraft, budgetPrivacyLocalDraft)')
  })

  it('路线④深化：隐私自动路由配置缺省关（仅 "1" 开启），设置页/服务/IPC 贯通', () => {
    const repo = read('src/main/db/repositories/app-config.repo.ts')
    expect(repo).toContain("ROUTE_PRIVACY_LOCAL_ENABLED: 'route_privacy_local_enabled'")
    expect(repo).toContain('isRoutePrivacyLocalEnabled(): boolean')
    expect(repo).toContain("return this.get(KEYS.ROUTE_PRIVACY_LOCAL_ENABLED) === '1'")
    expect(repo).toContain('setRoutePrivacyLocalEnabled(enabled: boolean): void')
    const ipc = read('src/main/ipc/handlers/messages.ts')
    expect(ipc).toContain('setRoutePrivacyLocalEnabled(routePrivacyLocalEnabled)')
    const usage = read('src/main/usage/usage-service.ts')
    expect(usage).toContain('routePrivacyLocalEnabled: appConfigRepo.isRoutePrivacyLocalEnabled()')
    expect(read('src/shared/types.ts')).toContain('routePrivacyLocalEnabled?: boolean')
    const panel = read('src/renderer/src/modules/settings/UsagePanel.tsx')
    expect(panel).toContain('data-testid="usage-route-privacy-local-toggle"')
    expect(panel).toContain('data-testid="usage-route-privacy-local-state"')
    expect(panel).toContain('setBudgetPrivacyLocalDraft(budget.routePrivacyLocalEnabled ?? false)')
    // 隐私原因码与四语气泡文案
    expect(read('src/shared/model-route-codes.ts')).toContain("'privacy_sensitive_to_local'")
    const bubble = read('src/renderer/src/modules/chat/MessageBubble.tsx')
    expect(bubble).toContain("case 'privacy_sensitive_to_local':")
    expect(bubble).toContain("t('chat.routeReason.privacySensitive')")
    // 路线④深化补充：隐私扫描覆盖文本附件；图片附件不受 vision 门禁误挡（只对图片生效）
    const signal = read('src/shared/privacy-signal.ts')
    expect(signal).toContain('export function buildPrivacyScanText')
    expect(signal).toContain("a.type !== 'text'")
    expect(signal).toContain('MAX_PRIVACY_SCAN_CHARS')
    const router = read('src/main/agent/model-router.ts')
    expect(router).toContain('detectPrivacySignal(ctx.privacyScanText ?? ctx.userInput)')
    expect(router).toContain('const needsVision = ctx.hasImageAttachments ?? ctx.hasAttachments')
    expect(router, 'Agent 子运行带工具时本地需 toolsProven').toContain(
      'if ((ctx.agentMode || ctx.requiresTools) && !toolsProven(cap)) return null'
    )
    expect(read('src/main/agent/engine.ts'), '子运行要把 requiresTools 显式传给路由').toContain(
      'requiresTools: tools.length > 0'
    )
    // 隐私分流后不许换到云端备用（换台 = 把敏感内容送出机）
    expect(read('src/main/agent/engine.ts')).toContain(
      'isPrivacyCloudSwapBlocked(ctx.routeReasonCode, fb.providerId)'
    )
    expect(router, 'localPrimary 下敏感内容不许走云端降级').toContain(
      'enforcePrivacyNoCloudEgress(budgeted, ctx)'
    )
    // 知识库 embedding：查询侧跳过云端向量路、入库侧拒绝云端 embedding
    expect(read('src/shared/kb-privacy.ts')).toContain('export function mustSkipCloudEmbedding')
    expect(read('src/main/knowledge/rag.ts')).toContain(
      'mustSkipCloudEmbedding(kb.embeddingProviderId, privacyLocalEnabled)'
    )
    expect(read('src/main/knowledge/rag.ts')).toContain('PRIVACY_EMBEDDING_SKIP_REASON')
    expect(read('src/main/knowledge/ingestion.ts')).toContain(
      'mustSkipCloudEmbedding(kb.embeddingProviderId, await tryIsPrivacyLocalEnabled())'
    )
    // 设置页要把后果说出来：云端 embedding 在隐私开关下会被拒绝
    const knowledge = read('src/renderer/src/modules/knowledge/KnowledgeModule.tsx')
    expect(knowledge).toContain("t('kb.privacyEmbeddingHint')")
    expect(knowledge).toContain('data-testid="kb-privacy-embedding-hint"')
    // 库清单也要点出来：不点进表单的用户同样得看见"这个库的向量检索停了"
    expect(knowledge).toContain('mustSkipCloudEmbedding(k.embeddingProviderId, privacyLocalEnabled)')
    expect(knowledge).toContain("t('kb.privacyEmbeddingBadge')")
    expect(knowledge).toContain('data-testid="kb-list-privacy-embedding-badge"')
    expect(router, '图片附件按整图判定（本地已证明 vision 时同样不出机）').toContain(
      'pickPrivacyImageLocalTarget(ctx)'
    )
    for (const file of ['src/main/chat/chat-service.ts', 'src/main/agent/engine.ts']) {
      const src = read(file)
      expect(src, `${file} 未把文本附件并入隐私扫描`).toContain('buildPrivacyScanText(')
      expect(src, `${file} 未区分图片附件`).toContain('hasImageAttachments')
      expect(src).toContain('privacyScanText')
    }
    // 非对话 LLM 调用（知识库问答/翻译）也必须接同一套隐私分流
    const divert = read('src/main/agent/privacy-divert.ts')
    expect(divert).toContain('appConfigRepo.isRoutePrivacyLocalEnabled()')
    expect(divert).toContain('pickPrivacyLocalTarget(')
    expect(read('src/main/agent/model-router.ts')).toContain('export function pickPrivacyLocalTarget')
    // 翻译需要区分「命中但本地接不了」以硬失败，改用完整判定入口 resolvePrivacyDivert
    expect(read('src/main/knowledge/ask-service.ts'), 'ask-service.ts 未接隐私分流').toContain(
      'resolvePrivacyLocalTarget('
    )
    expect(read('src/main/translate/translate-service.ts'), 'translate-service.ts 未接隐私分流').toContain(
      'resolvePrivacyDivert('
    )
    // 知识检索（multi-query/hyde/rerank）与 OCR 走懒加载入口：顶层不拉 DB，不拖慢启动/测试
    const lazy = read('src/main/agent/privacy-divert-lazy.ts')
    expect(lazy).toContain('export async function tryResolvePrivacyLocalTarget')
    expect(lazy).toContain('export async function tryResolvePrivacyImageLocalTarget')
    for (const file of [
      'src/main/knowledge/multi-query.ts',
      'src/main/knowledge/hyde.ts',
      'src/main/knowledge/reranker.ts'
    ]) {
      expect(read(file), `${file} 未接文本类隐私分流`).toContain('tryResolvePrivacyLocalTarget(')
    }
    expect(read('src/main/knowledge/ocr.ts')).toContain('tryResolvePrivacyImageLocalTarget(')
    expect(read('src/main/agent/model-router.ts')).toContain('export function pickPrivacyImageLocalTarget')
    // 隐私本地轮次的两条旁路：跟进建议（suggestions_target 独立配置）与委派子任务（显式 model）
    // 都内联了用户敏感内容，必须复用「隐私本地不许换云端」判据挡住，否则等于从旁路送出机。
    const engine = read('src/main/agent/engine.ts')
    expect(engine, '跟进建议 target 未做隐私云端闸').toContain(
      'isPrivacyCloudSwapBlocked(ctx.routeReasonCode, sugTarget.providerId)'
    )
    expect(engine, '委派子任务 target 未做隐私云端闸').toContain(
      'isPrivacyCloudSwapBlocked(ctx.routeReasonCode, resolved.target.providerId)'
    )
  })

  it('用量服务回传设置：budget 状态带 routeDivertEnabled / routeDivertThreshold', () => {
    const src = read('src/main/usage/usage-service.ts')
    expect(src).toContain('routeDivertEnabled: appConfigRepo.isRouteBudgetDivertEnabled()')
    expect(src).toContain('routeDivertThreshold: appConfigRepo.getRouteBudgetDivertThresholdPercent()')
  })
})

describe('路线④契约闸门：路由快照与原因上屏（阶段1/3/4）', () => {
  it('共享类型：ChatRouteMeta 同时挂到 AgentDoneEvent 与 ChatDoneEvent', () => {
    const types = read('src/shared/types.ts')
    expect(types).toContain('export interface ChatRouteMeta')
    expect(types).toContain('routeMeta?: ChatRouteMeta')
    expect(types).toContain('routeDivertEnabled?: boolean')
    expect(types).toContain('routeDivertThreshold?: number')
  })

  it('DONE 事件回传 routeMeta；回落成功原因码为 cloud_unreachable_to_local 且非预算分流', () => {
    const src = read('src/main/chat/chat-service.ts')
    expect(src).toContain('const routeMeta = routeDecision')
    expect(src).toContain('...(routeMeta ? { routeMeta } : {})')
    expect(src).toContain("reasonCode: 'cloud_unreachable_to_local'")
    expect(src).toContain('budgetDiverted: false')
    expect(src).toContain('budgetDiverted: routeDecision.budgetDiverted')
  })

  it('渲染链路：普通对话 DONE → useStreamSession → ChatModule → ChatView → MessageBubble', () => {
    const hook = read('src/renderer/src/modules/chat/useStreamSession.ts')
    expect(hook).toContain('onChatDoneMeta')
    expect(hook).toContain('routeMeta: e.routeMeta')
    const module = read('src/renderer/src/modules/chat/ChatModule.tsx')
    expect(module).toContain('routeMetaById')
    expect(module).toContain('onChatDoneMeta: (meta)')
    const view = read('src/renderer/src/modules/chat/ChatView.tsx')
    expect(view).toContain('routeMeta={routeMetaById?.[msg.id]}')
    const bubble = read('src/renderer/src/modules/chat/MessageBubble.tsx')
    expect(bubble).toContain('data-testid="message-route-reason"')
    expect(bubble).toContain('routeReasonLabel(t, routeMeta?.reasonCode)')
    // 路线④深化：模型信息行悬停展示路由决策快照（成本/实际模型/预算分流）
    expect(bubble).toContain('data-testid={routeDetail ? \'message-route-meta\' : undefined}')
    expect(bubble).toContain('routeStrategyLabel(t, routeMeta.strategy)')
    expect(bubble).toContain('cost.priced')
    // 模式 4 本地缺失降级已有 fromFallback 专属提示行，路由原因不得重复上屏
    expect(bubble).toContain("fromFallback && routeMeta?.reasonCode === 'local_primary_ollama_missing_fallback'")
  })

  it('气泡按 reasonCode 静态映射（禁止动态 t() 键），常规原因返回 null 不打扰', () => {
    const bubble = read('src/renderer/src/modules/chat/MessageBubble.tsx')
    for (const code of [
      'budget_hard_stop_to_local',
      'budget_warn_to_local',
      'cloud_unreachable_to_local',
      'cloud_primary_simple_task',
      'local_primary_agent_to_cloud',
      'local_primary_attachment_to_cloud',
      'local_primary_ollama_missing_fallback',
      'privacy_sensitive_to_local'
    ]) {
      expect(bubble).toContain(`case '${code}':`)
    }
    expect(bubble).not.toMatch(/t\(`chat\.routeReason\./)
  })
})

describe('路线④契约闸门：四语文案一致性（阶段4）', () => {
  const allKeys = [
    ...ROUTE_REASON_KEYS,
    ...BUDGET_ROUTE_KEYS,
    ...OFFLINE_FALLBACK_KEYS,
    ...PRIVACY_ROUTE_KEYS,
    ...KB_PRIVACY_KEYS,
    ...ROUTE_DETAIL_KEYS
  ]

  it('新增键在 zh/en/ja/ko 全部存在且非空', () => {
    for (const [lang, dict] of Object.entries(dicts)) {
      for (const key of allKeys) {
        expect(typeof dict[key], `${lang} 缺键 ${key}`).toBe('string')
        expect(dict[key]!.trim().length, `${lang} 空文案 ${key}`).toBeGreaterThan(0)
      }
    }
  })

  it('文案键均被源码静态引用（无死键）', () => {
    const bubble = read('src/renderer/src/modules/chat/MessageBubble.tsx')
    for (const key of ROUTE_REASON_KEYS) {
      expect(bubble, `MessageBubble 未引用 ${key}`).toContain(`'${key}'`)
    }
    const panel = read('src/renderer/src/modules/settings/UsagePanel.tsx')
    for (const key of BUDGET_ROUTE_KEYS) {
      expect(panel, `UsagePanel 未引用 ${key}`).toContain(`'${key}'`)
    }
    for (const key of OFFLINE_FALLBACK_KEYS) {
      expect(panel, `UsagePanel 未引用 ${key}`).toContain(`'${key}'`)
    }
    for (const key of PRIVACY_ROUTE_KEYS) {
      expect(panel, `UsagePanel 未引用 ${key}`).toContain(`'${key}'`)
    }
    for (const key of ROUTE_DETAIL_KEYS) {
      expect(bubble, `MessageBubble 未引用 ${key}`).toContain(`'${key}'`)
    }
  })

  it('状态文案含阈值占位符 {pct}（四语一致）', () => {
    for (const [lang, dict] of Object.entries(dicts)) {
      expect(dict['usage.budgetRouteDivertStateOn'], `${lang} 缺 {pct}`).toContain('{pct}')
    }
  })
})

describe('路线④契约闸门：离线回落底线（阶段3）', () => {
  it('仅明确网络不可达才回落：ECONNREFUSED 算，HTTP 4xx/5xx 与超时不算', () => {
    const refused = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    expect(isNetworkUnreachableError(refused)).toBe(true)
    expect(isNetworkUnreachableError(new Error('getaddrinfo ENOTFOUND api.example.com'))).toBe(true)
    expect(isNetworkUnreachableError(new Error('HTTP 500: Internal Server Error'))).toBe(false)
    expect(isNetworkUnreachableError(new Error('HTTP 429 Too Many Requests'))).toBe(false)
    const timeout = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
    expect(isNetworkUnreachableError(timeout)).toBe(false)
  })

  it('回落仅限 cloudPrimary 普通对话、未流式输出且仅尝试一次，并受设置页开关控制', () => {
    const src = read('src/main/chat/chat-service.ts')
    expect(src).toContain("decision.strategy === 'cloudPrimary' && !isLocalProvider(decision.target.providerId)")
    expect(src).toContain('offlineFallbackEnabled && decision.strategy')
    expect(src).toContain('appConfigRepo.isRouteOfflineFallbackEnabled()')
    expect(src).toContain("accumulated === ''")
    expect(src).toContain('isNetworkUnreachableError(firstErr)')
    expect(src).toContain('result = await attempt(offlineFallback!.target)')
  })

  it('路线④深化：Agent 模式回落本地只在 cloudPrimary 云端目标、本地过 toolsProven 且仅一次', () => {
    const src = read('src/main/agent/engine.ts')
    expect(src).toContain('runOfflineFallback = pickOfflineFallback({ ...routeCtx, agentMode: true })')
    expect(src).toContain("routeDecision.strategy === 'cloudPrimary'")
    expect(src).toContain('appConfigRepo.isRouteOfflineFallbackEnabled()')
    expect(src).toContain('ctx.offlineFallbackTarget &&')
    expect(src).toContain('!ctx.offlineFallbackTried')
    expect(src).toContain("reasoningAccumulated === ''")
    expect(src).toContain('isNetworkUnreachableError(e)')
    expect(src).toContain('messageRepo.updateProviderModel(assistantMsg.id')
    // 回落成功后原因码改写，且不得置 fromFallback（否则气泡会误报"本地未响应已切云端"）
    expect(src).toContain("reasonCode: offlineUsed ? 'cloud_unreachable_to_local' : runRouteReasonCode")
    expect(src).toContain('fromFallback: offlineUsed ? false : runFromFallback || ctx.fromFallback')
  })
})

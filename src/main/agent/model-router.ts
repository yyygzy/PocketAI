// 模型策略路由：读 model_strategy app_config，按四种模式产出 ChatTarget
// 设计原则：
//  - 引擎纯净：decideRoute 只做决策，不做 provider 可达性探测
//  - 本地优先：数据不出本机是硬约束。localOnly 在 Ollama 不可用时硬失败，绝不降级云端
//  - 同步优先：硬件探测走 Steward 的同步缓存 getHardwareInfo()
//  - 保守原则：模式 3 里分流判断失败 → 默认云端（漏判>误判）
import { appConfigRepo } from '../db/repositories/app-config.repo'
import { providerRepo } from '../db/repositories/provider.repo'
import { pickByHardware } from '../steward/model-recommend'
import { getHardwareInfo } from '../steward/hardware'
import type { ChatTarget, ModelStrategy, UsagePricing } from '../../shared/types'
import type { ModelCapabilitySnapshot } from './model-capability-cache'
import type { RouteReasonCode, RouteEstimatedCost, RouteBudgetSnapshot } from '../../shared/model-route-codes'
import { computeUsageCost, currencySymbolOf, priceKey } from '../../shared/usage-pricing'
import { DEFAULT_AGENT_OUTPUT_TOKENS } from '../../shared/model-window'
import { detectPrivacySignal } from '../../shared/privacy-signal'

// ─── 模式 3 分流关键词表（简单任务 → Ollama） ──────────────────────────
// 中文 + 英文混合，regex.test 不区分大小写
// 保守原则：只显式命中简单任务关键词 → 走 Ollama；其他 → 默认云端
const SIMPLE_TASK_PATTERNS = [
  /翻译|translate/,
  /总结|摘要|summar(y|ize)/,
  /提取|抽取|extract/,
  /分类|打标签|tag|classify/,
  /润色|改个名|rename|polish/,
  /解释|explain|what is|什么是/,
  /改写|paraphrase|rephrase/,
  /检查语法|grammar check/,
  /格式.*转换|format.*convert|转成?\s*(json|markdown)/,
  /算|计算|calculate|compute/,
  /写.*正则|regex|正则表达式/,
]

// 硬禁区关键词（命中 → 直接云端，不尝试本地）
const COMPLEX_TASK_PATTERNS = [
  /架构|architect|architecture/,
  /重构|refactor/,
  /系统设计|system design/,
  /debug|调试|排查/,
  /实现|implement/,
  /多文件|multi.?file/,
  /设计模式|design pattern/,
  /部署|deploy|发布/,
  /性能.*优化|performance.*optim/,
  /安全.*审计|security.*audit/,
  /代码.*review|code review/,
  // 路线④深化：补充分析/对比/规划/推导类高推理负担信号，保守走云端
  /分析|analy[sz]e/,
  /对比|比较|compare/,
  /规划|plan(?:ning)?\b/,
  /推导|证明|prove\b/,
]

/** 路线④深化：关键词之外的保守复杂信号（代码块/超长输入/多问句） */
function hasComplexShape(userInput: string): boolean {
  if (userInput.includes('```')) return true
  if (userInput.length > 1500) return true
  const questions = userInput.match(/[?？]/g)
  return (questions?.length ?? 0) >= 3
}

/** 路由判定所需的上下文（engine.ts run() 入口一次性提供） */
export interface RouteContext {
  /** 用户最后一条输入的纯文本（不含工具注入/系统提示） */
  userInput: string
  /** 是否有图片/文档附件（硬禁区：本地不支持 vision → 云端） */
  hasAttachments: boolean
  /** 是否 ReAct Agent 模式（硬禁区：本地小模型不支持 tool use） */
  agentMode: boolean
  /** 上下文估算 tokens（本地模型窗口不够 → 云端） */
  estTokens: number
  /**
   * 同步读 Ollama 真实能力缓存；不传时保持保守口径（工具/视觉一律按不支持处理）。
   * 引擎/普通对话入口注入，decideRoute 本身仍然无 IO。
   */
  capabilitiesFor?: (providerId: string, model: string) => ModelCapabilitySnapshot | undefined
  /** 本轮预估输出 tokens（预估成本用；不传按默认输出预算） */
  estOutputTokens?: number
  /**
   * 计价配置快照（调用方同步读好注入；不传则不算预估成本）。
   * 让 decideRoute 保持无 IO，同时把「这一轮路由大概花多少钱」写进决策快照。
   */
  pricing?: UsagePricing
  /**
   * 路由前的预算压力快照（路线④阶段2；调用方同步读好注入，null/不传=无压力）。
   * 只有云端策略且最终落在云端、本地通过硬禁区与上下文门禁时才分流本地。
   */
  budget?: RouteBudgetSnapshot | null
  /**
   * 路线④深化：隐私数据不出机开关（缺省关；调用方读设置页开关后注入）。
   * 开启时 cloudPrimary 下检测到隐私敏感内容且本地过硬门禁 → 自动分流本地 Ollama。
   */
  privacyLocalEnabled?: boolean
  /**
   * 路线④深化：本轮隐私扫描文本（用户输入 + 文本型附件正文；调用方拼好注入）。
   * 不传时只扫 userInput。
   */
  privacyScanText?: string
  /**
   * 本轮是否含图片附件（决定本地 vision 硬禁区是否生效）。
   * 不传时退化为 hasAttachments：纯文本附件不需要视觉能力，不该被这条门禁误挡。
   */
  hasImageAttachments?: boolean
  /**
   * 是否必须依赖工具调用能力（如 Agent 子运行：agentMode 为 false 不再参与策略判定，但子 run 仍带工具）。
   * 为 true 时本地必须 toolsProven，否则不允许分流到本地。
   */
  requiresTools?: boolean
}

/** 该 provider 是否是本地 Ollama（预算分流只许落到本地，绝不切到其他云端） */
export function isLocalProvider(providerId: string): boolean {
  return providerRepo.list().some((p) => p.id === providerId && p.type === 'ollama')
}

/** Ollama 模型典型 context window（参数推断，非精确值） */
const OLLAMA_MODEL_CONTEXT: Record<string, number> = {
  // 7B+ 以上 32K，3B 以下 16K
  '3b': 16384, '7b': 32768, '8b': 32768,
  '14b': 32768, '30b': 32768, '32b': 32768,
  '70b': 32768,
}

function findOllamaProvider() {
  return providerRepo.list().find(p => p.type === 'ollama') || null
}

/**
 * 用户在顶部已经手选了某个 Ollama 模型时，策略只该决定「走本地」，不该再替他换模型。
 * 返回 null 表示没有手选本地模型（例如手选的是云端模型）→ 仍按硬件自动选模。
 */
function explicitLocalModel(original: ChatTarget, ollamaId: string | undefined): string | null {
  const model = original.model?.trim()
  return ollamaId && original.providerId === ollamaId && model ? model : null
}

function isValidStrategy(s: unknown): s is ModelStrategy {
  return typeof s === 'string' &&
    (s === 'cloudOnly' || s === 'localOnly' || s === 'cloudPrimary' || s === 'localPrimary')
}

/** 读 model_strategy 当前生效值（平台 override 优先，未覆盖时回落共享 app_config） */
export function readStrategyConfig(): string | null {
  try {
    return appConfigRepo.getEffective('model_strategy')
  } catch {
    return null
  }
}

/** 估某个 Ollama 模型的 context window（从 model name 里推断参数量） */
function estimateOllamaContext(model: string): number {
  const m = model.match(/(\d+)b/i)
  if (m && m[1]) return OLLAMA_MODEL_CONTEXT[m[1]] ?? 32768
  return 32768 // 兜底
}

/** 真实能力只在「缓存明确报过」时才放行；探测失败/未探测一律按不支持。 */
function capabilityOf(
  ollamaId: string | undefined,
  model: string,
  ctx?: RouteContext,
): ModelCapabilitySnapshot | undefined {
  return ollamaId ? ctx?.capabilitiesFor?.(ollamaId, model) : undefined
}

function toolsProven(cap?: ModelCapabilitySnapshot): boolean {
  return cap?.capabilitiesDeclared === true && cap.tools === true
}

function visionProven(cap?: ModelCapabilitySnapshot): boolean {
  return cap?.capabilitiesDeclared === true && cap.vision === true
}

/** /api/show 的 context_length 优先，探不到才回模型名推断。 */
function ollamaContextWindow(model: string, cap?: ModelCapabilitySnapshot): number {
  return cap?.contextTokens && cap.contextTokens > 0 ? cap.contextTokens : estimateOllamaContext(model)
}

export interface RouteDecision {
  /** 本 run 最终用哪个 ChatTarget */
  target: ChatTarget
  /** 路由理由（给日志用） */
  reason: string
  /** 路由策略名 */
  strategy: ModelStrategy
  /** 机器可读的决策原因码（路线④阶段1：路由可观测快照） */
  reasonCode: RouteReasonCode
  /** 本轮预估成本快照（仅当 RouteContext 带 pricing 时填） */
  estimatedCost?: RouteEstimatedCost
  /** 路线④阶段2：本轮是否因云端预算压力（预警/硬停）分流到本地 Ollama */
  budgetDiverted?: boolean
  /** 是否是 Ollama 未配置触发的降级（模式 2/4） */
  fromFallback?: boolean
  /** 硬件档位（模式 2/4 且 Ollama 可选时填） */
  tier?: string
  /** 模式 4 降级目标：用户选的云端 target（只有 localPrimary 策略才填） */
  cloudFallbackTarget?: ChatTarget
  /** localOnly 的 Ollama 不可用信号：必须硬失败，引擎在 run 入口据此拒绝，绝不把内容发往云端 */
  hardFail?: boolean
}

/**
 * 核心路由决策函数——同步，无 IO。
 * 设计原则：
 *  - engine.ts 入口一次性传入 RouteContext（不做 IO）
 *  - 硬件探测走 Steward 应用启动时的缓存
 *  - 保守原则：任何拿不准的情况 → 跟云端走
 */
export function decideRoute(
  originalCloudTarget: ChatTarget,
  rawStrategy: string | null,
  ctx?: RouteContext,
): RouteDecision {
  const core = decideRouteCore(originalCloudTarget, rawStrategy, ctx)
  // 路线④深化：隐私优先于预算分流（都落本地，但原因码要如实反映先命中的是隐私）
  const privacy = maybeDivertForPrivacy(core, ctx)
  const budgeted = maybeDivertForBudget(privacy, ctx)
  const decision = enforcePrivacyNoCloudEgress(budgeted, ctx)
  return { ...decision, estimatedCost: estimateDecisionCost(decision.target, ctx) }
}

/**
 * 路线④深化：localPrimary（本地为主）下的隐私出口收口。
 * 该策略本身允许「Ollama 明确失败 → 云端降级」，但隐私开关开启且本轮内容敏感时，
 * 云端降级就成了把敏感内容送出机的后门：本地能接 ⇒ 删掉云端降级目标；本地接不了 ⇒ 硬失败。
 * 图片附件无法做内容级判定，按整图判定。cloudPrimary / cloudOnly 不在此处改变（前者由隐私分流处理）。
 */
function enforcePrivacyNoCloudEgress(decision: RouteDecision, ctx?: RouteContext): RouteDecision {
  if (!ctx?.privacyLocalEnabled || decision.strategy !== 'localPrimary') return decision
  const sensitive = detectPrivacySignal(ctx.privacyScanText ?? ctx.userInput) !== null || ctx.hasImageAttachments === true
  if (!sensitive) return decision
  if (isLocalProvider(decision.target.providerId)) {
    const next: RouteDecision = { ...decision }
    delete next.cloudFallbackTarget
    next.reason = `${decision.reason} · 隐私敏感内容不出机：已禁用云端降级`
    return next
  }
  return {
    target: decision.target,
    reason: `隐私敏感内容需不出机，但本地模型无法承接本轮（${decision.reason}）`,
    strategy: decision.strategy,
    reasonCode: decision.reasonCode,
    hardFail: true
  }
}

/** 路线④深化：隐私分流的本地目标（非对话调用也可以直接复用这份判定） */
export interface PrivacyLocalTarget {
  target: ChatTarget
  tier: string
  reasonCode: 'privacy_sensitive_to_local'
  reason: string
}

/**
 * 路线④深化：隐私敏感内容 → 本地目标（只做「本地能不能接」的判定，不看策略）。
 * 供知识库问答/翻译等非对话 LLM 调用复用；对话侧由 maybeDivertForPrivacy 叠加策略约束。
 * 未开启、未命中敏感内容、或本地过硬门禁失败 ⇒ null（保守：拿不准就不让本地接）。
 */
export function pickPrivacyLocalTarget(ctx?: RouteContext): PrivacyLocalTarget | null {
  if (!ctx?.privacyLocalEnabled) return null
  const signal = detectPrivacySignal(ctx.privacyScanText ?? ctx.userInput)
  if (!signal) return null
  const local = pickLocalCandidate(ctx)
  if (!local) return null
  return {
    target: { providerId: local.providerId, model: local.model },
    tier: local.tier,
    reasonCode: 'privacy_sensitive_to_local',
    reason: `检测到隐私敏感内容（${signal.label}）→ 数据不出机，分流本地 Ollama（${local.model} · tier=${local.tier}）`
  }
}

/**
 * 路线④深化：图片类调用（OCR 等）的隐私本地目标。
 * 图片无法做内容级判定（扫 base64 只会误报），因此只看「开关 + 本地 vision/上下文门禁」；
 * 不满足就返回 null，调用方保持原来的云端视觉模型。
 */
export function pickPrivacyImageLocalTarget(ctx?: RouteContext): PrivacyLocalTarget | null {
  if (!ctx?.privacyLocalEnabled) return null
  const local = pickLocalCandidate({ ...ctx, hasAttachments: true, hasImageAttachments: true })
  if (!local) return null
  return {
    target: { providerId: local.providerId, model: local.model },
    tier: local.tier,
    reasonCode: 'privacy_sensitive_to_local',
    reason: `图片无法做内容级判定 → 数据不出机，分流本地 Ollama（${local.model} · tier=${local.tier}）`
  }
}

/**
 * 路线④深化：隐私敏感内容自动路由本地。
 * 只在 cloudPrimary（云端为主、本地为辅）且最终落云端时生效；cloudOnly 是用户显式要求线上模型，不越权改道。
 * 文本命中敏感内容 ⇒ 改走本地；图片附件无法做内容级判定，按整图判定（本地已证明 vision 才生效）。
 * 本地仍须通过与模式 3 相同的硬禁区与上下文门禁；不满足则保持云端（不静默失败）。
 */
function maybeDivertForPrivacy(decision: RouteDecision, ctx?: RouteContext): RouteDecision {
  if (decision.strategy !== 'cloudPrimary') return decision
  if (isLocalProvider(decision.target.providerId)) return decision
  const local =
    pickPrivacyLocalTarget(ctx) ?? (ctx?.hasImageAttachments ? pickPrivacyImageLocalTarget(ctx) : null)
  if (!local) return decision
  return {
    target: local.target,
    reason: local.reason,
    strategy: decision.strategy,
    reasonCode: local.reasonCode,
    tier: local.tier
  }
}

/**
 * 路线④阶段2：云端预算压力分流。
 * 只在「云端策略（cloudOnly/cloudPrimary）且决策最终落在云端」时生效；
 * 本地必须过与模式 3 相同的硬禁区（Agent 需 tool use 已证实、附件需 vision 已证实）与上下文窗口门禁，
 * 任何一项不满足都保持原云端目标（硬停仍由原有预算闸门拦）。
 * 约束：localOnly/localPrimary 不升云；绝不切到其他云端；只分流到 Ollama 本地。
 */
/** 路线④阶段3：云端不可达时的本地回落目标（仅云端优先普通对话在运行时使用） */
export interface OfflineFallback {
  target: ChatTarget
  tier: string
  reasonCode: 'cloud_unreachable_to_local'
  reason: string
}

/**
 * 路线④深化：隐私分流的 run 不许换到云端备用。
 * 本轮内容因敏感才留在本机，换成云端备用等于把敏感内容送出机——宁可报错让用户自己决定。
 * 备用若同样是本地（Ollama）则允许，数据仍在机上。
 */
export function isPrivacyCloudSwapBlocked(
  routeReasonCode: RouteReasonCode | undefined,
  backupProviderId: string
): boolean {
  return routeReasonCode === 'privacy_sensitive_to_local' && !isLocalProvider(backupProviderId)
}

/**
 * 本地 Ollama 候选：存在 Ollama provider、按硬件选模、并通过硬禁区与上下文窗口门禁。
 * 任何一项不满足返回 null（保守原则：拿不准就不让本地接）。
 */
function pickLocalCandidate(ctx: RouteContext): { providerId: string; model: string; tier: string } | null {
  const ollama = findOllamaProvider()
  if (!ollama) return null

  let model = 'qwen2.5:3b-instruct-q4_K_M'
  let tier = 'entry'
  try {
    const hw = getHardwareInfo()
    const rule = pickByHardware(hw)
    if (rule.picks[0]?.id) model = rule.picks[0].id
    tier = rule.tier
  } catch { /* 硬件缓存还没好 → 用保守模型 */ }
  const cap = capabilityOf(ollama.id, model, ctx)

  // 硬禁区不变：本地没被证实能承接就不让本地接
  // 视觉门禁只对图片附件生效：纯文本附件（txt/md/文档文本）本地接得住，不该被当成图片挡下
  if ((ctx.agentMode || ctx.requiresTools) && !toolsProven(cap)) return null
  const needsVision = ctx.hasImageAttachments ?? ctx.hasAttachments
  if (needsVision && !visionProven(cap)) return null
  if (ctx.estTokens > ollamaContextWindow(model, cap) * 0.8) return null

  return { providerId: ollama.id, model, tier }
}

/**
 * 路线④阶段3：云端优先普通对话遇到明确网络不可达时的本地回落候选。
 * 只负责「本地是否具备承接能力」；是否允许回落（策略 cloudPrimary、目标原在云端、错误类型）由调用方判定。
 */
export function pickOfflineFallback(ctx: RouteContext): OfflineFallback | null {
  const local = pickLocalCandidate(ctx)
  if (!local) return null
  return {
    target: { providerId: local.providerId, model: local.model },
    tier: local.tier,
    reasonCode: 'cloud_unreachable_to_local',
    reason: `云端不可达 → 回落本地 Ollama（${local.model} · tier=${local.tier}）`
  }
}

function maybeDivertForBudget(decision: RouteDecision, ctx?: RouteContext): RouteDecision {
  const budget = ctx?.budget
  if (!ctx || !budget) return decision
  if (decision.strategy !== 'cloudOnly' && decision.strategy !== 'cloudPrimary') return decision
  if (isLocalProvider(decision.target.providerId)) return decision

  const local = pickLocalCandidate(ctx)
  if (!local) return decision

  const levelLabel = budget.level === 'hard_stop' ? '云端预算硬停' : '云端预算预警'
  const scopeLabel = budget.scope === 'daily' ? '今日' : '本月'
  const symbol = currencySymbolOf(budget.currency)
  return {
    target: { providerId: local.providerId, model: local.model },
    reason: `${levelLabel}（${scopeLabel}已花 ${symbol}${budget.cost.toFixed(2)} / 上限 ${symbol}${budget.limit.toFixed(2)}）→ 分流本地 Ollama（${local.model} · tier=${local.tier}）`,
    strategy: decision.strategy,
    reasonCode: budget.level === 'hard_stop' ? 'budget_hard_stop_to_local' : 'budget_warn_to_local',
    tier: local.tier,
    budgetDiverted: true
  }
}

/**
 * 预估本轮路由到该 target 的花费（纯计算，无 IO）。
 * 本地 Ollama 不计费；云端未配单价计 0 并标 priced=false（与 usage 聚合口径一致）。
 */
function estimateDecisionCost(
  target: ChatTarget,
  ctx?: RouteContext,
): RouteEstimatedCost | undefined {
  if (!ctx?.pricing) return undefined
  const inputTokens = Math.max(0, Math.round(ctx.estTokens || 0))
  const outputTokens = Math.max(0, Math.round(ctx.estOutputTokens ?? DEFAULT_AGENT_OUTPUT_TOKENS))
  const local = isLocalProvider(target.providerId)
  const price = local ? undefined : ctx.pricing.prices[priceKey(target.providerId, target.model)]
  const amount = price
    ? computeUsageCost(
        {
          promptTokens: inputTokens,
          completionTokens: outputTokens,
          totalTokens: inputTokens + outputTokens
        },
        price
      )
    : 0
  return {
    currency: ctx.pricing.currency,
    inputTokens,
    outputTokens,
    amount,
    priced: !!price
  }
}

function decideRouteCore(
  originalCloudTarget: ChatTarget,
  rawStrategy: string | null,
  ctx?: RouteContext,
): RouteDecision {
  const strategy: ModelStrategy = isValidStrategy(rawStrategy) ? rawStrategy : 'cloudOnly'

  // ── 模式 1：线上模型模式（用户选的云端不动） ──
  if (strategy === 'cloudOnly') {
    return { target: originalCloudTarget, reason: '线上模型模式', strategy, reasonCode: 'cloud_only' }
  }

  // ── 模式 2：本地模型模式（强制 Ollama + 硬件选模） ──
  if (strategy === 'localOnly') {
    return decideLocal(originalCloudTarget, strategy, ctx)
  }

  // ── 模式 3：线主本从（云端为主，简单任务分流 Ollama） ──
  if (strategy === 'cloudPrimary') {
    return decideCloudPrimary(originalCloudTarget, ctx)
  }

  // ── 模式 4：本主线从（Ollama 为主 + 明确失败降级云端） ──
  if (strategy === 'localPrimary') {
    return decideLocal(originalCloudTarget, strategy, ctx)
  }

  return {
    target: originalCloudTarget,
    reason: '未知策略，兜底线上模型',
    strategy: 'cloudOnly',
    reasonCode: 'unknown_strategy_fallback'
  }
}

// ─── 模式 2/4：Ollama 硬件选模 ──────────────────────────────────────
function decideLocal(originalCloudTarget: ChatTarget, strategy: ModelStrategy, ctx?: RouteContext): RouteDecision {
  const ollama = findOllamaProvider()
  const explicit = ollama ? explicitLocalModel(originalCloudTarget, ollama.id) : null
  let model = explicit ?? 'qwen2.5:3b-instruct-q4_K_M' // 没手选本地模型才走保守兜底
  let tier: string = 'entry'
  if (ollama && !explicit) {
    try {
      const hw = getHardwareInfo() // 应用启动时已探测，这里是读缓存
      const rule = pickByHardware(hw)
      if (rule.picks[0]?.id) model = rule.picks[0].id
      tier = rule.tier
    } catch { /* 硬件缓存还没好 → 用保守模型；手选模型不受影响 */ }
  }
  const cap = capabilityOf(ollama?.id, model, ctx)

  // 硬禁区：只有真实缓存明确报过支持，才允许本地承接；否则保持原保守口径。
  if (ctx?.agentMode && !toolsProven(cap)) {
    if (strategy === 'localOnly') {
      return {
        target: originalCloudTarget,
        reason: '本地模式 + ReAct Agent（需 tool use）→ Ollama 普遍不支持原生工具调用，硬失败',
        strategy,
        reasonCode: 'local_only_agent_unsupported',
        hardFail: true,
      }
    }
    return {
      target: originalCloudTarget,
      reason: '本主线从 + ReAct Agent（需 tool use）→ 云端',
      strategy,
      reasonCode: 'local_primary_agent_to_cloud',
    }
  }
  if (ctx?.hasAttachments && !visionProven(cap)) {
    if (strategy === 'localOnly') {
      return {
        target: originalCloudTarget,
        reason: '本地模式 + 有附件 → Ollama 无 vision 支持，硬失败',
        strategy,
        reasonCode: 'local_only_attachment_unsupported',
        hardFail: true,
      }
    }
    return {
      target: originalCloudTarget,
      reason: '本主线从 + 有附件 → 云端',
      strategy,
      reasonCode: 'local_primary_attachment_to_cloud',
    }
  }

  if (!ollama) {
    if (strategy === 'localOnly') {
      // 数据不出本机是硬约束：宁可明确失败，也绝不把这一轮内容发到云端。
      // target 仅占位——引擎在 run 入口见 hardFail 即拒绝，不会用它发起任何请求。
      return {
        target: originalCloudTarget,
        reason: '本地模式但 Ollama 未配置 → 硬失败（内容不出本机）',
        strategy,
        reasonCode: 'local_only_ollama_missing',
        hardFail: true,
      }
    }
    return {
      target: originalCloudTarget,
      reason: '本主线从但 Ollama 未配置，直接云端',
      strategy,
      reasonCode: 'local_primary_ollama_missing_fallback',
      fromFallback: true,
    }
  }

  const result: RouteDecision = {
    target: { providerId: ollama.id, model },
    reason: `${strategy === 'localPrimary' ? '本主线从' : '本地模式'}（Ollama · ${model}${explicit ? ' · 沿用手选' : ' · 硬件选模'} · tier=${tier}）`,
    strategy,
    reasonCode: 'local_selected',
    tier,
  }
  // 模式 4：只有从「手选云端模型」被切到本地时才存云端降级目标。
  // 手选的本来就是本地模型 ⇒ 没有云端目标可退，别把同一个本地 target 当云端降级。
  if (strategy === 'localPrimary' && !explicit) result.cloudFallbackTarget = originalCloudTarget
  return result
}

// ─── 模式 3：云端为主 + 简单任务分流 Ollama ──────────────────────
function decideCloudPrimary(originalCloudTarget: ChatTarget, ctx?: RouteContext): RouteDecision {
  // 用户手选了本地模型：无论任务被判成"云端档"还是"本地档"，都维持这个本地 target。
  // 旧代码在复杂任务/附件/无上下文分支里也返回同一个本地 target，理由却写"→ 云端"，
  // 日志与实际数据流对不上。这里先收口，手选优先，不再进入分流判断。
  const ollama = findOllamaProvider()
  const explicit = ollama ? explicitLocalModel(originalCloudTarget, ollama.id) : null
  if (explicit) {
    return {
      target: originalCloudTarget,
      reason: `线主本从 · 已手选本地模型 ${explicit}，保持本地（跳过任务分流）`,
      strategy: 'cloudPrimary',
      reasonCode: 'cloud_primary_explicit_local',
    }
  }

  // 没传 RouteContext → 保守跟云端（分流需要上下文信息）
  if (!ctx) {
    return {
      target: originalCloudTarget,
      reason: '线主本从（无上下文信息，默认云端）',
      strategy: 'cloudPrimary',
      reasonCode: 'cloud_primary_no_context',
    }
  }

  // Ollama 连没配 → 直接云端
  if (!ollama) {
    return {
      target: originalCloudTarget,
      reason: '线主本从 · Ollama 未配置 → 云端',
      strategy: 'cloudPrimary',
      reasonCode: 'cloud_primary_ollama_missing',
    }
  }

  // 到这里 explicit 必为空（上面已收口）；按硬件选模，再过能力/context 门禁。
  let model = 'qwen2.5:3b-instruct-q4_K_M'
  let tier: string = 'entry'
  try {
    const hw = getHardwareInfo()
    const rule = pickByHardware(hw)
    if (rule.picks[0]?.id) model = rule.picks[0].id
    tier = rule.tier
  } catch { /* 保守兜底 */ }
  const cap = capabilityOf(ollama.id, model, ctx)

  // ── 硬禁区：只有真实缓存明确报过支持才放行；否则仍走云端 ──
  if (ctx.agentMode && !toolsProven(cap)) {
    return {
      target: originalCloudTarget,
      reason: '线主本从 · ReAct Agent 需 tool use → 云端',
      strategy: 'cloudPrimary',
      reasonCode: 'cloud_primary_agent_unsupported',
    }
  }
  if (ctx.hasAttachments && !visionProven(cap)) {
    return {
      target: originalCloudTarget,
      reason: '线主本从 · 有附件 → 云端',
      strategy: 'cloudPrimary',
      reasonCode: 'cloud_primary_attachment_unsupported',
    }
  }

  const ollamaContext = ollamaContextWindow(model, cap)
  if (ctx.estTokens > ollamaContext * 0.8) {
    return {
      target: originalCloudTarget,
      reason: `线主本从 · 上下文 ${ctx.estTokens} tokens 超出 ${model} 窗口 → 云端`,
      strategy: 'cloudPrimary',
      reasonCode: 'cloud_primary_context_overflow',
    }
  }

  // ── 关键词分类：复杂任务 → 云端；简单任务 → Ollama ──
  const userInput = ctx.userInput.toLowerCase()

  // 先查复杂任务（优先级高）
  if (COMPLEX_TASK_PATTERNS.some(p => p.test(userInput))) {
    return {
      target: originalCloudTarget,
      reason: '线主本从 · 检测到复杂任务关键词 → 云端',
      strategy: 'cloudPrimary',
      reasonCode: 'cloud_primary_complex_task',
    }
  }
  // 路线④深化：关键词之外的保守复杂信号（代码块/长输入/多问句）同样走云端，
  // 宁可少分流也不把长上下文/多步推理误塞给本地小模型。
  if (hasComplexShape(ctx.userInput)) {
    return {
      target: originalCloudTarget,
      reason: '线主本从 · 检测到复杂任务信号（代码块/长输入/多问句）→ 云端',
      strategy: 'cloudPrimary',
      reasonCode: 'cloud_primary_complex_task',
    }
  }

  // 简单任务 → Ollama
  if (SIMPLE_TASK_PATTERNS.some(p => p.test(userInput))) {
    // 但 Ollama 模型不支持 tool use 时 + agentMode —— 已经在硬禁区挡住了
    return {
      target: { providerId: ollama.id, model },
      reason: `线主本从 · 简单任务分流 Ollama（${model} · tier=${tier}）`,
      strategy: 'cloudPrimary',
      reasonCode: 'cloud_primary_simple_task',
      tier,
    }
  }

  // 兜底：默认云端（保守原则）
  return {
    target: originalCloudTarget,
    reason: '线主本从 · 默认云端（未命中简单任务关键词）',
    strategy: 'cloudPrimary',
    reasonCode: 'cloud_primary_default_cloud',
  }
}

/**
 * 明确失败信号识别（模式 4 降级用）——engine.ts 第二阶段接入。
 *
 * 顺序安全：调用方 engine.ts 先判 isDefiniteFail 触发降级，再判 isToolsUnsupportedError
 * 触发文本协议——前者命中后 continue，后者永远不走。因此 HTTP 400 不能裸认，
 * 否则 Ollama "400 + tools not supported" 会误降级云端（本地小模型本来该走同端文本协议）。
 * 这里只把 400 跟模型级失败信号组合时才算明确失败。
 */
export function isDefiniteFail(e: unknown): boolean {
  const msg = (e as { message?: string; cause?: { code?: string } })?.message || ''
  const code = (e as { cause?: { code?: string } })?.cause?.code || ''
  const hay = (msg + ' ' + code).toLowerCase()
  // 模型/上下文/网络层失败（跟 400 组合或独立信号）
  const MODEL_SIGNS = [
    'model_not_found', 'model not found', 'not found',
    'context length exceeded', 'context_length_exceeded',
    'provider unreachable', 'provider disabled',
  ]
  if (MODEL_SIGNS.some((s) => hay.includes(s.toLowerCase()))) return true
  // 网络层（不跟 HTTP 绑定）
  if (['econnrefused', 'enetunreach', 'etimedout'].some((s) => hay.includes(s))) return true
  // HTTP 4xx/5xx 纯码：只在"不是 tools 不支持"的 400 才算（tools 不支持走文本协议，不降级）
  const HTTP_SIGNS = ['404', '500', '502', '503']
  if (HTTP_SIGNS.some((s) => hay.includes(s))) return true
  // HTTP 400 必须同时命中模型级失败
  if (hay.includes('400')) {
    if (MODEL_SIGNS.some((s) => hay.includes(s.toLowerCase()))) return true
  }
  return false
}

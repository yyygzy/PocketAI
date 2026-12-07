// 模型策略路由：读 model_strategy app_config，按四种模式产出 ChatTarget
// 设计原则：
//  - 引擎纯净：decideRoute 只做决策，不做 provider 可达性探测
//  - 降级友好：所有外部资源缺失都静默回退
//  - 同步优先：硬件探测走 Steward 的同步缓存 getHardwareInfo()（应用启动时已探测）
import { appConfigRepo } from '../db/repositories/app-config.repo'
import { providerRepo } from '../db/repositories/provider.repo'
import { pickByHardware } from '../steward/model-recommend'
import { getHardwareInfo } from '../steward/hardware'
import type { ChatTarget, ModelStrategy } from '../../shared/types'

export interface RouteDecision {
  /** 本 run 最终用哪个 ChatTarget */
  target: ChatTarget
  /** 路由理由（给日志 / 后续 AGENT_ROUTE_META 事件用） */
  reason: string
  /** 路由策略名 */
  strategy: ModelStrategy
  /** 是否是 Ollama 未配置触发的降级（模式 2/4） */
  fromFallback?: boolean
  /** 硬件档位（模式 2/4 且 Ollama 可选时填，给日志用） */
  tier?: string
}

/** 取所有已注册 provider 里 type === 'ollama' 的那条 */
function findOllamaProvider() {
  return providerRepo.list().find(p => p.type === 'ollama') || null
}

function isValidStrategy(s: unknown): s is ModelStrategy {
  return typeof s === 'string' &&
    (s === 'cloudOnly' || s === 'localOnly' || s === 'cloudPrimary' || s === 'localPrimary')
}

/** 读 model_strategy app_config（engine.ts 用的便捷函数） */
export function readStrategyConfig(): string | null {
  try {
    return appConfigRepo.get('model_strategy')
  } catch {
    return null
  }
}

/**
 * 核心路由决策函数——同步，无 IO。
 * 硬件探测走 Steward 应用启动时的缓存，不阻塞 run() 入口。
 */
export function decideRoute(
  /** 用户在 Chat 模块当前选的云端 target（ctx.target 原始值） */
  originalCloudTarget: ChatTarget,
  /** app_config.model_strategy 原始值（null/undefined → 默认 cloudOnly） */
  rawStrategy: string | null,
): RouteDecision {
  const strategy: ModelStrategy = isValidStrategy(rawStrategy) ? rawStrategy : 'cloudOnly'

  // ── 模式 1：线上模型模式（用户选的云端不动） ──
  if (strategy === 'cloudOnly') {
    return { target: originalCloudTarget, reason: '线上模型模式', strategy }
  }

  // ── 模式 2：本地模型模式（强制 Ollama + 硬件选模） ──
  if (strategy === 'localOnly') {
    return decideLocal(originalCloudTarget, strategy)
  }

  // ── 模式 3：线主本从（云端为主，简单任务分流 Ollama） ──
  // 第一阶段只搭架构——分流逻辑（关键词启发式）后续 commit 加
  if (strategy === 'cloudPrimary') {
    return {
      target: originalCloudTarget,
      reason: '线主本从模式（当前默认云端，分流规则后续启用）',
      strategy,
    }
  }

  // ── 模式 4：本主线从（Ollama 为主 + 明确失败降级云端） ──
  // 路由决策跟模式 2 一样，失败兜底在 engine.ts run() catch 里做
  if (strategy === 'localPrimary') {
    return decideLocal(originalCloudTarget, strategy)
  }

  // 兜底：未知枚举值 → 跟云端
  return { target: originalCloudTarget, reason: '未知策略，兜底线上模型', strategy: 'cloudOnly' }
}

/** 模式 2/4 共用的 Ollama 路由：硬件选模 + Ollama 未配置降级云端 */
function decideLocal(originalCloudTarget: ChatTarget, strategy: ModelStrategy): RouteDecision {
  const ollama = findOllamaProvider()
  if (!ollama) {
    return {
      target: originalCloudTarget,
      reason: strategy === 'localPrimary'
        ? '本主线从但 Ollama 未配置，直接云端'
        : '本地模式但 Ollama 未配置，降级云端',
      strategy,
      fromFallback: true,
    }
  }
  // 同步拿硬件信息 → pickByHardware → 主推荐模型 picks[0].id
  let model = 'qwen2.5:3b-instruct-q4_K_M' // 保守兜底
  let tier: string = 'entry'
  try {
    const hw = getHardwareInfo() // 应用启动时已探测，这里是读缓存
    const rule = pickByHardware(hw)
    if (rule.picks[0]?.id) model = rule.picks[0].id
    tier = rule.tier
  } catch {
    // 硬件缓存还没好 → 用保守模型
  }

  return {
    target: { providerId: ollama.id, model },
    reason: `${strategy === 'localPrimary' ? '本主线从' : '本地模式'}（Ollama · ${model} · tier=${tier}）`,
    strategy,
    tier,
  }
}

/** 明确失败信号识别（模式 4 降级用）——engine.ts 第二阶段接入 */
export function isDefiniteFail(e: unknown): boolean {
  const msg = (e as { message?: string; cause?: { code?: string } })?.message || ''
  const code = (e as { cause?: { code?: string } })?.cause?.code || ''
  const hay = (msg + ' ' + code).toLowerCase()
  const SIGNS = [
    'econnrefused', 'enetunreach', 'etimedout',
    'model_not_found', 'context length exceeded', 'context_length_exceeded',
    '404', 'provider unreachable', 'provider disabled',
  ]
  return SIGNS.some(s => hay.includes(s.toLowerCase()))
}

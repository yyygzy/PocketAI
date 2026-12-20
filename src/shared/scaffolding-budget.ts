// 脚手架执行预算（阶段 3：随能力档位伸缩的"拐杖/放手"开关）
//
// 背景：产品提升路线第 ① 条要让执行脚手架随模型能力伸缩——
//   - 小模型（small）：多给步数、多给重规划预算、保留前置规划（拐杖）；
//   - 强模型（strong）：收紧步数、默认不主动规划，把规划权交回模型自身（放手）。
//
// 本文件只做"档位 → 一组预算数字"的纯映射，不含 IO、不含控制流。谁消费、怎么接线，
// 由 engine / planning / replanning 决定。与 scaffolding-tier.ts（判定）配套：
// tier 先判出来，再查本表拿到预算。
//
// 零回归纪律：standard 档的预算**逐字等于改造前的硬编码常量**
// （MAX_STEPS=10、REPLAN_EXTRA_STEPS=5、MAX_PLAN_STEPS=12、MAX_LOCAL_REPLANS=2）。
// 于是"不传档位 / 中档 / 未知档位"三条路径行为完全不变；明确判为 small 的运行加厚拐杖、
// 明确判为 strong 的运行收紧。本地无 B 数、无窗口的测试端点判为 small，会得到更宽松的预算。
//
// 两套体系不可混：本表管"能力档的执行脚手架"，local-capacity.ts 的容量档管"显存→委派上限"，
// 两表互不 import（见 agent-bucket-defaults.test.ts 钉住的硬件档表）。

import type { ScaffoldingTier } from './scaffolding-tier'

/** 一档对应的执行预算。所有字段都是"上限/偏好"，不是安全护栏。 */
export interface ScaffoldingBudget {
  /** 主循环初始步数上限（engine 的 MAX_STEPS） */
  maxSteps: number
  /** 首次触顶重规划追加的步数（engine 的 REPLAN_EXTRA_STEPS） */
  replanExtraSteps: number
  /** 前置规划/局部重规划允许的最大步骤数（planning 的 MAX_PLAN_STEPS） */
  maxPlanSteps: number
  /** 一轮对话最多几次局部重规划（replanning 的 MAX_LOCAL_REPLANS） */
  maxLocalReplans: number
  /** 是否默认跳过前置规划阶段（strong 档把规划权交回模型） */
  skipPlanningByDefault: boolean
}

/** 中档：改造前现值，逐字不动。冻结防跨 run 误改。 */
const STANDARD_BUDGET: ScaffoldingBudget = Object.freeze({
  maxSteps: 10,
  replanExtraSteps: 5,
  maxPlanSteps: 12,
  maxLocalReplans: 2,
  skipPlanningByDefault: false
})

/**
 * 小档：比中档多给步数/重规划预算/规划步数，保留前置规划（拐杖加厚）。
 * 小模型靠多试几步、多纠偏几轮来补能力，所以四项上限都高于 standard；
 * 但仍是有界预算，不是无限重试。冻结防跨 run 误改。
 */
const SMALL_BUDGET: ScaffoldingBudget = Object.freeze({
  maxSteps: 12,
  replanExtraSteps: 6,
  maxPlanSteps: 14,
  maxLocalReplans: 3,
  skipPlanningByDefault: false
})

/** 强档：收紧步数与重规划预算，默认不主动规划。冻结防跨 run 误改。 */
const STRONG_BUDGET: ScaffoldingBudget = Object.freeze({
  maxSteps: 8,
  replanExtraSteps: 3,
  maxPlanSteps: 8,
  maxLocalReplans: 1,
  skipPlanningByDefault: true
})

/**
 * 档位 → 预算。纯函数，返回冻结的共享常量（同档引用相等，无法被误改污染其它 run）。
 * 未传 / 未知档位一律走 standard（现值），保证任何遗漏接线的调用点零回归。
 */
export function resolveScaffoldingBudget(tier?: ScaffoldingTier | null): ScaffoldingBudget {
  if (tier === 'strong') return STRONG_BUDGET
  if (tier === 'small') return SMALL_BUDGET
  return STANDARD_BUDGET
}

/**
 * 阶段 4：把本轮脚手架决定打包成可观测快照，供 DONE 事件携带。
 * 纯函数——输入档位与最终 system prompt 文本，输出结构固定的快照；
 * 让"strong 精简、standard/small 不缩水"能被单函数钉住，不必跑 engine。
 * promptChars 取档位选出的脚手架模板长度（不含工具清单/知识渲染），
 * 纯粹反映档位决定的脚手架体量。
 */
export function buildScaffoldingObservation(
  tier: ScaffoldingTier,
  promptText: string
): {
  tier: ScaffoldingTier
  promptChars: number
  budget: ScaffoldingBudget
} {
  return {
    tier,
    promptChars: promptText.length,
    budget: resolveScaffoldingBudget(tier)
  }
}

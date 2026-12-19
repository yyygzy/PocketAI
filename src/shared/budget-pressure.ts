// 路线④阶段2：预算状态 → 路由压力快照的纯判定（无任何 IO/依赖，主进程与单测共用）。
import type { RouteBudgetSnapshot } from './model-route-codes'

/** 预算软预警阈值：花费达到上限 80% 触发（与 usage-service 的 BUDGET_WARN_RATIO 同源） */
export const ROUTE_BUDGET_WARN_RATIO = 0.8
/** 路线④阶段4：设置页可配的预警分流阈值（百分比，1–99），缺省 80 */
export const ROUTE_BUDGET_DIVERT_DEFAULT_THRESHOLD_PERCENT = 80

/** pickRouteBudgetPressure 只需要预算状态里的这几个字段（结构化类型，避免与 usage-service 循环依赖） */
export interface RouteBudgetStatusLike {
  hardBlock: boolean
  warn: boolean
  daily: number | null
  monthly: number | null
  todayCost: number
  monthCost: number
}

/**
 * 把预算状态压成「路由前压力快照」。
 * 规则：
 *  - 硬停优先：开启硬阻断且 daily/monthly 任一已花 >= 上限 → hard_stop（daily 先于 monthly）；
 *  - 否则软预警：开启软预警且 daily/monthly 任一已花 >= 上限 warnRatio（默认 80%）→ warn（上限需 >0）；
 *  - 都没开/都没到 → null（按无压力处理，路由行为不变）。
 * warnRatio 由设置页阈值（百分比 / 100）传入，缺省保持 0.8。
 */
export function pickRouteBudgetPressure(
  status: RouteBudgetStatusLike,
  warnRatio: number = ROUTE_BUDGET_WARN_RATIO
): Omit<RouteBudgetSnapshot, 'currency'> | null {
  const ratio = Number.isFinite(warnRatio) && warnRatio > 0 && warnRatio < 1 ? warnRatio : ROUTE_BUDGET_WARN_RATIO
  if (status.hardBlock) {
    if (status.daily !== null && status.todayCost >= status.daily) {
      return { level: 'hard_stop', scope: 'daily', cost: status.todayCost, limit: status.daily }
    }
    if (status.monthly !== null && status.monthCost >= status.monthly) {
      return { level: 'hard_stop', scope: 'monthly', cost: status.monthCost, limit: status.monthly }
    }
  }
  if (status.warn) {
    if (status.daily !== null && status.daily > 0 && status.todayCost >= status.daily * ratio) {
      return { level: 'warn', scope: 'daily', cost: status.todayCost, limit: status.daily }
    }
    if (status.monthly !== null && status.monthly > 0 && status.monthCost >= status.monthly * ratio) {
      return { level: 'warn', scope: 'monthly', cost: status.monthCost, limit: status.monthly }
    }
  }
  return null
}

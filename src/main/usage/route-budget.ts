// 路线④阶段2：路由前读取预算压力快照（唯一 IO 入口，供引擎与普通对话共用）。
//
// 读不到（DB/配置异常、测试里 usageService 被局部桩掉）一律按「无压力」处理：
// 预算分流是成本优化，不该让主流程失败，也不能让路由在测试/异常场景下变脸。
import { usageService } from './usage-service'
import { appConfigRepo } from '../db/repositories/app-config.repo'
import { pickRouteBudgetPressure, ROUTE_BUDGET_WARN_RATIO } from '../../shared/budget-pressure'
import { getUsagePricing } from './pricing-config'
import type { RouteBudgetSnapshot } from '../../shared/model-route-codes'

export function readRouteBudgetSnapshot(): RouteBudgetSnapshot | null {
  try {
    // 路线④阶段4：设置页开关关闭 → 不做预算压力分流（硬阻断仍由既有 checkHardBudget 负责）
    let enabled = true
    try {
      enabled = appConfigRepo.isRouteBudgetDivertEnabled()
    } catch {
      enabled = true
    }
    if (!enabled) return null
    // 阈值百分比来自设置页；部分测试局部桩掉 appConfigRepo 时回退到默认 80%
    let warnRatio = ROUTE_BUDGET_WARN_RATIO
    try {
      warnRatio = appConfigRepo.getRouteBudgetDivertThresholdPercent() / 100
    } catch {
      warnRatio = ROUTE_BUDGET_WARN_RATIO
    }
    const pricing = getUsagePricing()
    const pressure = pickRouteBudgetPressure(usageService.getBudgetStatus(pricing.prices), warnRatio)
    return pressure ? { ...pressure, currency: pricing.currency } : null
  } catch {
    return null
  }
}

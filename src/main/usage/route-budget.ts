// 路线④阶段2：路由前读取预算压力快照（唯一 IO 入口，供引擎与普通对话共用）。
//
// 读不到（DB/配置异常、测试里 usageService 被局部桩掉）一律按「无压力」处理：
// 预算分流是成本优化，不该让主流程失败，也不能让路由在测试/异常场景下变脸。
import { usageService } from './usage-service'
import { pickRouteBudgetPressure } from '../../shared/budget-pressure'
import { getUsagePricing } from './pricing-config'
import type { RouteBudgetSnapshot } from '../../shared/model-route-codes'

export function readRouteBudgetSnapshot(): RouteBudgetSnapshot | null {
  try {
    const pricing = getUsagePricing()
    const pressure = pickRouteBudgetPressure(usageService.getBudgetStatus(pricing.prices))
    return pressure ? { ...pressure, currency: pricing.currency } : null
  } catch {
    return null
  }
}

// 工具目录模式开关（U-07 第三步，默认关）。
//
// 只在「分组裁剪面 + 用户显式开启」时把常驻组 schema 换成「即时工具 + 目录 + tools_load」。
// 这是开销偏好不是安全属性：读不出来一律关，绝不在用户没选时悄悄改工具面。
import { appConfigRepo } from '../db/repositories/app-config.repo'

const K_TOOL_CATALOG = 'agent.tool_catalog_enabled'

export function isToolCatalogEnabled(): boolean {
  try {
    return appConfigRepo.get(K_TOOL_CATALOG) === '1'
  } catch {
    return false
  }
}

/** 写后回读：回读不一致按失败处理，不让界面误以为目录模式已经生效 */
export function setToolCatalogEnabled(on: boolean): boolean {
  try {
    appConfigRepo.set(K_TOOL_CATALOG, on ? '1' : '0')
    return isToolCatalogEnabled() === on
  } catch {
    return false
  }
}

export function getToolCatalogPrefs(): { enabled: boolean } {
  return { enabled: isToolCatalogEnabled() }
}

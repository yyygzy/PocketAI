// 通用 app_config 表读写——renderer 层 Settings 模块的统一入口
// 所有"按 key 存取任意字符串值"的渲染层需求都走这里，别在别处直接写 SQL
import { IPC } from '../../../shared/types'
import { appConfigRepo } from '../../db/repositories/app-config.repo'
import { safeHandle, argsSchema, z } from '../safe-handle'

/** 允许 renderer 层读写的 key 白名单——硬编码防注入渲染任意键 */
const ALLOWED_KEYS = new Set<string>([
  'model_strategy',
])

function checkKey(key: string): void {
  if (!ALLOWED_KEYS.has(key)) {
    throw new Error(`app_config key 不在允许白名单里: ${key}`)
  }
}

export function registerAppConfigHandlers(): void {
  safeHandle(
    IPC.APP_CONFIG_GET,
    (_e, key: string) => {
      checkKey(key)
      // 与模型策略路由同口径：读当前平台生效值，override 优先
      return appConfigRepo.getEffective(key)
    },
    argsSchema(z.string()),
  )

  safeHandle(
    IPC.APP_CONFIG_SET,
    (_e, key: string, value: string) => {
      checkKey(key)
      // model_strategy 的读口是 getEffective（platform override 优先）；写口必须写同一层，
      // 否则 + 号菜单点了新策略，实际路由仍按旧 override 走。
      if (key === 'model_strategy') appConfigRepo.setOverride(key, value)
      else appConfigRepo.set(key, value)
      return true
    },
    argsSchema(z.string(), z.string()),
  )
}

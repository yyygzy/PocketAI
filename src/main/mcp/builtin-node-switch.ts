// 内置 Node 运行时全局开关（U-06 批次②）
//
// app_config 键 `mcp_builtin_node_enabled`（'1'/'0'，默认关——失败关闭：
// 未显式打开时 MCP stdio 的裸 node/npx 命令只走系统 PATH，行为与旧版一致）。
// 打开后 manager 启动 stdio runtime==='node' 的 server 时把便携 Node 目录
// 前置到子进程 PATH，裸 node/npm/npx 命中便携版（照 python venvBinDir 手法）。
//
// 独立成模块、不进 node-runtime.ts：node-runtime 的单元测试不该被拖进
// 「配置 → 数据库 → electron」依赖链（outbound-policy.ts 同样的取舍）。
import { appConfigRepo } from '../db/repositories/app-config.repo'
import { createLogger } from '../logger'

const log = createLogger('mcp')

export const MCP_BUILTIN_NODE_ENABLED_KEY = 'mcp_builtin_node_enabled'

let readFailureLogged = false

/** 内置 Node 解析开关（DB 未开/读失败按默认关处理，只记一次 warn） */
export function isBuiltinNodeEnabled(): boolean {
  try {
    return appConfigRepo.get(MCP_BUILTIN_NODE_ENABLED_KEY) === '1'
  } catch (e) {
    if (!readFailureLogged) {
      readFailureLogged = true
      log.warn(`内置 Node 开关读取失败（按默认关处理）: ${e instanceof Error ? e.message : String(e)}`)
    }
    return false
  }
}

export function setBuiltinNodeEnabled(on: boolean): void {
  appConfigRepo.set(MCP_BUILTIN_NODE_ENABLED_KEY, on ? '1' : '0')
}

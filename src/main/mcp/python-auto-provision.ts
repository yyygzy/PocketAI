// 便携 Python 自动配置（v91 便携 MCP 第二期 P2）
//
// 全局开关 `mcp_python_auto_provision`（'1'/'0'，默认关——失败关闭：
// 启动路径上不隐式联网，未显式打开时行为与一期完全一致）。
//
// 打开后：启动 interpreterRef='portable' 且声明了 pip 依赖的 Python MCP Server 时，
// 若当前平台便携解释器未就位 → 自动下载；若 venv 环境 stale/none → 自动安装依赖。
// 失败不静默重试：错误经 manager 的启动错误通道抛给 UI；安装细节走既有
// pythonEnvService 事件流（表单可见逐行日志，凭据脱敏）。
import { appConfigRepo } from '../db/repositories/app-config.repo'
import { createLogger } from '../logger'
import { downloadPortablePython, getPortablePythonInfo } from '../python-runtime'
import { pythonEnvService } from './python-env'
import type { McpServerRecord } from '../../shared/types'

const log = createLogger('mcp')

export const MCP_PYTHON_AUTO_PROVISION_KEY = 'mcp_python_auto_provision'

let readFailureLogged = false

/** 自动配置开关（DB 未开/读失败按默认关处理，只记一次 warn） */
export function isAutoProvisionEnabled(): boolean {
  try {
    return appConfigRepo.get(MCP_PYTHON_AUTO_PROVISION_KEY) === '1'
  } catch (e) {
    if (!readFailureLogged) {
      readFailureLogged = true
      log.warn(`便携 Python 自动配置开关读取失败（按默认关处理）: ${e instanceof Error ? e.message : String(e)}`)
    }
    return false
  }
}

export function setAutoProvisionEnabled(on: boolean): void {
  appConfigRepo.set(MCP_PYTHON_AUTO_PROVISION_KEY, on ? '1' : '0')
}

/** 多个 server 同时冷启动时的下载去重：同一个进程内共用一次下载 promise */
let ongoingDownload: Promise<unknown> | null = null

async function ensurePortablePython(): Promise<void> {
  if (getPortablePythonInfo().exists) return
  if (!ongoingDownload) {
    ongoingDownload = downloadPortablePython().finally(() => {
      ongoingDownload = null
    })
  }
  await ongoingDownload
}

/**
 * 启动前自动就位便携环境（仅 portable ref + stdio/python + 有依赖 + 开关开启）。
 * 其他情况一律 no-op，不改旧行为。ready/installing 时不重复安装。
 */
export async function autoProvision(record: McpServerRecord): Promise<void> {
  if (
    record.transport !== 'stdio' ||
    record.runtime !== 'python' ||
    record.interpreterRef !== 'portable' ||
    (record.pythonPackages ?? []).length === 0
  ) {
    return
  }
  if (!isAutoProvisionEnabled()) return

  await ensurePortablePython()
  const state = await pythonEnvService.getEnvState(record)
  if (state.status === 'ready' || state.status === 'installing') return

  // 与 IPC 安装入口共用操作锁：并发的「删除 server」会被拒绝而不是与安装抢同一目录
  await pythonEnvService.withServerOp(record.id, () => pythonEnvService.installForServer(record))
}

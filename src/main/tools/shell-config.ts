// shell_exec 工具的全局策略配置（app_config KV）
//
// - agent.shell_enabled：'1' 开启；缺省/其它=关闭（默认安全）
// - agent.shell_policy ：'confirm'（默认，逐条确认）| 'auto-safe'（仅危险确认）
//
// 注意：这是「受限终端」而非沙箱——即使开启，命令仍以应用自身权限运行，
// 安全依赖工作目录锚定 + 命令分类 + 用户审批。
import { appConfigRepo } from '../db/repositories/app-config.repo'
import type { ShellConfig, ShellPolicy } from '../../shared/types'
import { shellConfigSchema } from '../../shared/schemas/agent'
import { errMsg } from '../error'

const KEY_ENABLED = 'agent.shell_enabled'
const KEY_POLICY = 'agent.shell_policy'

/**
 * 终端策略读不出来（app_config 读库失败等）。
 * registry.classify 捕获后按「继续询问」（confirm/POLICY_UNAVAILABLE）处理，
 * 不与「参数不合法」的 deny(BAD_ARGS) 混为一谈；原始异常只进日志，不进 UI。
 */
export class PolicyUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`shell policy read failed: ${errMsg(cause)}`)
    this.name = 'PolicyUnavailableError'
  }
}

/** 读取终端策略；非法/缺省值回退到安全默认；读取失败抛 PolicyUnavailableError（fail-closed 的「继续询问」） */
export function getShellConfig(): ShellConfig {
  try {
    const enabled = appConfigRepo.get(KEY_ENABLED) === '1'
    const policyRaw = appConfigRepo.get(KEY_POLICY)
    const policy: ShellPolicy = policyRaw === 'auto-safe' ? 'auto-safe' : 'confirm'
    return { enabled, policy }
  } catch (err) {
    throw new PolicyUnavailableError(err)
  }
}

/** 保存终端策略（字段白名单 + 值域校验） */
export function setShellConfig(input: Partial<ShellConfig>): ShellConfig {
  const patch = shellConfigSchema.parse(input)
  if (typeof patch.enabled === 'boolean') {
    appConfigRepo.set(KEY_ENABLED, patch.enabled ? '1' : '0')
  }
  if (patch.policy === 'confirm' || patch.policy === 'auto-safe') {
    appConfigRepo.set(KEY_POLICY, patch.policy)
  }
  return getShellConfig()
}

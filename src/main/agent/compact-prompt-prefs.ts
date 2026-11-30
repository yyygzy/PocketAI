// 精简系统提示词开关（U-07 第二步，默认关）。
//
// 只在「分组裁剪面 + 用户显式开启」时替代平台默认提示词，助手自定义模板永远优先。
// 这是开销偏好不是安全属性：读不出来一律关，绝不在用户没选时悄悄改提示词面。
import { appConfigRepo } from '../db/repositories/app-config.repo'

const K_COMPACT_PROMPT = 'agent.compact_prompt_enabled'

export function isCompactAgentPromptEnabled(): boolean {
  try {
    return appConfigRepo.get(K_COMPACT_PROMPT) === '1'
  } catch {
    return false
  }
}

/** 写后回读：回读不一致按失败处理，不让界面误以为精简版已经生效 */
export function setCompactAgentPromptEnabled(on: boolean): boolean {
  try {
    appConfigRepo.set(K_COMPACT_PROMPT, on ? '1' : '0')
    return isCompactAgentPromptEnabled() === on
  } catch {
    return false
  }
}

export function getCompactAgentPromptPrefs(): { enabled: boolean } {
  return { enabled: isCompactAgentPromptEnabled() }
}

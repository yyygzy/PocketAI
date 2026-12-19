// 路线④深化：非对话 LLM 调用（知识库问答/翻译等）的「隐私数据不出机」分流判定。
//
// 为什么单独一层：这些入口不走 decideRoute（它们没有「简单/复杂/云端优先」那套策略，
// 目标是用户当场选的），只需要复用「敏感内容 → 本地能不能接」这一段判定；
// 把配置读取、扫描文本拼接、tokens 估算收在这里，调用方只拿最终目标。
import { appConfigRepo } from '../db/repositories/app-config.repo'
import { getModelCapabilitiesSync } from './model-capability-cache'
import { pickPrivacyImageLocalTarget, pickPrivacyLocalTarget, isLocalProvider, type PrivacyLocalTarget } from './model-router'
import { estimateRouteTokens } from './token-estimate'
import { buildPrivacyScanText } from '../../shared/privacy-signal'
import { createLogger } from '../logger'

const log = createLogger('privacy-divert')

export interface PrivacyDivertRequest {
  /** 本轮用户输入（问题/待译文本） */
  userInput: string
  /** 额外并入扫描的文本（例如知识库注入正文）；只参与隐私判定，不影响复杂度 */
  extraText?: string
  /** 本轮是否含图片附件（决定本地 vision 硬禁区是否生效） */
  hasImageAttachments?: boolean
  /** 调用方当前选定的 provider：已经是本地 Ollama 时不再改道（配过听用户，不换模型） */
  currentProviderId?: string
}

/**
 * 隐私开关开启且本轮命中敏感内容、本地通过能力/上下文门禁 ⇒ 返回本地目标；否则 null。
 * 任何异常都按「不分流」处理（不改变既有行为）。
 */
export function resolvePrivacyLocalTarget(req: PrivacyDivertRequest): PrivacyLocalTarget | null {
  try {
    if (!appConfigRepo.isRoutePrivacyLocalEnabled()) return null
    // 用户当场选的就是本地 Ollama：尊重选择，不再换成自动挑的本地模型（数据本来就没出机）
    if (req.currentProviderId && isLocalProvider(req.currentProviderId)) return null
    const scanText = buildPrivacyScanText(
      req.userInput,
      req.extraText ? [{ type: 'text', data: req.extraText }] : []
    )
    const local = pickPrivacyLocalTarget({
      userInput: req.userInput,
      privacyScanText: scanText,
      hasAttachments: !!req.hasImageAttachments,
      hasImageAttachments: !!req.hasImageAttachments,
      agentMode: false,
      estTokens: estimateRouteTokens({ userInput: req.userInput, systemPrompt: req.extraText }),
      capabilitiesFor: getModelCapabilitiesSync,
      privacyLocalEnabled: true
    })
    if (local) log.info(`[route] 隐私敏感内容分流本地（非对话调用）：${local.reason}`)
    return local
  } catch {
    return null
  }
}

/**
 * 图片类调用（OCR/识图）的隐私分流：图片无法做内容级判定，开关开启且本地 vision 过硬门禁即改走本地。
 * 任何异常都按「不分流」处理。
 */
export function resolvePrivacyImageLocalTarget(currentProviderId?: string): PrivacyLocalTarget | null {
  try {
    if (!appConfigRepo.isRoutePrivacyLocalEnabled()) return null
    if (currentProviderId && isLocalProvider(currentProviderId)) return null
    const local = pickPrivacyImageLocalTarget({
      userInput: '',
      hasAttachments: true,
      hasImageAttachments: true,
      agentMode: false,
      estTokens: 0,
      capabilitiesFor: getModelCapabilitiesSync,
      privacyLocalEnabled: true
    })
    if (local) log.info(`[route] 隐私图片分流本地（非对话调用）：${local.reason}`)
    return local
  } catch {
    return null
  }
}

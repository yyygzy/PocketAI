// 路线④深化：非对话 LLM 调用（知识库问答/翻译等）的「隐私数据不出机」分流判定。
//
// 为什么单独一层：这些入口不走 decideRoute（它们没有「简单/复杂/云端优先」那套策略，
// 目标是用户当场选的），只需要复用「敏感内容 → 本地能不能接」这一段判定；
// 把配置读取、扫描文本拼接、tokens 估算收在这里，调用方只拿最终目标。
import { appConfigRepo } from '../db/repositories/app-config.repo'
import { getModelCapabilitiesSync } from './model-capability-cache'
import { pickPrivacyImageLocalTarget, pickPrivacyLocalTarget, isLocalProvider, type PrivacyLocalTarget } from './model-router'
import { estimateRouteTokens } from './token-estimate'
import { buildPrivacyScanText, detectPrivacySignal } from '../../shared/privacy-signal'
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

/** 隐私分流判定结果：区分「未触发」「已改走本地」「命中但本地接不了」三种情况 */
export type PrivacyDivertOutcome =
  | { status: 'none' }
  | { status: 'diverted'; target: PrivacyLocalTarget; signalLabel: string }
  | { status: 'blocked'; signalLabel: string }

/**
 * 隐私分流完整判定：开关开启且命中敏感内容时，本地过门禁 ⇒ diverted；
 * 本地接不了 ⇒ blocked（调用方必须硬失败，不得把敏感内容发往云端）；其余情况 ⇒ none。
 * 任何异常都按「不分流」处理（不改变既有行为）。
 */
export function resolvePrivacyDivert(req: PrivacyDivertRequest): PrivacyDivertOutcome {
  try {
    if (!appConfigRepo.isRoutePrivacyLocalEnabled()) return { status: 'none' }
    // 用户当场选的就是本地 Ollama：尊重选择，不再换成自动挑的本地模型（数据本来就没出机）
    if (req.currentProviderId && isLocalProvider(req.currentProviderId)) return { status: 'none' }
    const scanText = buildPrivacyScanText(
      req.userInput,
      req.extraText ? [{ type: 'text', data: req.extraText }] : []
    )
    const signal = detectPrivacySignal(scanText)
    if (!signal) return { status: 'none' }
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
    if (!local) {
      log.warn(`[route] 隐私敏感内容（${signal.label}）命中，但本地模型无法承接本轮，拒绝发送云端`)
      return { status: 'blocked', signalLabel: signal.label }
    }
    log.info(`[route] 隐私敏感内容分流本地（非对话调用）：${local.reason}`)
    return { status: 'diverted', target: local, signalLabel: signal.label }
  } catch {
    return { status: 'none' }
  }
}

/**
 * 隐私开关开启且本轮命中敏感内容、本地通过能力/上下文门禁 ⇒ 返回本地目标；否则 null。
 * 仅需要「是否改走本地」的调用方用这个；需要区分「命中但本地接不了」的调用方用 resolvePrivacyDivert。
 */
export function resolvePrivacyLocalTarget(req: PrivacyDivertRequest): PrivacyLocalTarget | null {
  const outcome = resolvePrivacyDivert(req)
  return outcome.status === 'diverted' ? outcome.target : null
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

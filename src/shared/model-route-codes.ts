// 模型路由决策的原因码（唯一真源，路线④阶段1）
//
// decideRoute 的每个分支都落一个稳定的机器可读原因码：日志、DONE 事件的 routeMeta、
// 后续阶段的预算分流/离线回落/界面提示都按码判断，不再去比对中文 reason 文案。
// 阶段4 界面接入时为每个码补四语文案（届时由 i18n-parity 守）。
export const ROUTE_REASON_CODES = [
  'cloud_only',
  'unknown_strategy_fallback',
  'local_only_agent_unsupported',
  'local_primary_agent_to_cloud',
  'local_only_attachment_unsupported',
  'local_primary_attachment_to_cloud',
  'local_only_ollama_missing',
  'local_primary_ollama_missing_fallback',
  'local_selected',
  'cloud_primary_explicit_local',
  'cloud_primary_no_context',
  'cloud_primary_ollama_missing',
  'cloud_primary_agent_unsupported',
  'cloud_primary_attachment_unsupported',
  'cloud_primary_context_overflow',
  'cloud_primary_complex_task',
  'cloud_primary_simple_task',
  'cloud_primary_default_cloud'
] as const

export type RouteReasonCode = (typeof ROUTE_REASON_CODES)[number]

/**
 * 路由决策时的预估成本快照（路线④阶段1）。
 * 按用户本地配置的单价与路由估算 tokens 计算；未配单价或本地模型恒为 0 且 priced=false。
 */
export interface RouteEstimatedCost {
  currency: 'CNY' | 'USD'
  /** 路由估算的输入 tokens（含历史/附件/系统提示/工具面） */
  inputTokens: number
  /** 路由估算的输出 tokens */
  outputTokens: number
  /** 预估费用（币种见 currency；未配价计 0） */
  amount: number
  /** 是否命中计价表（false = 未配价或本地模型，amount 恒为 0） */
  priced: boolean
}

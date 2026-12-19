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
  'cloud_primary_default_cloud',
  // 路线④阶段2：云端预算压力（预警/硬停）→ 分流本地 Ollama
  'budget_warn_to_local',
  'budget_hard_stop_to_local',
  // 路线④阶段3：云端明确网络不可达 → 回落本地 Ollama（仅云端优先普通对话）
  'cloud_unreachable_to_local',
  // 路线④深化：隐私敏感内容 → 自动分流本地 Ollama（cloudPrimary 且开关开启）
  'privacy_sensitive_to_local'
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

/**
 * 路由前的预算压力快照（路线④阶段2）。
 * 调用方在路由前同步读好注入 RouteContext；decideRoute 本身仍然无 IO。
 * level：
 *  - hard_stop：用户开启金额硬停且当前周期已达上限（优先）
 *  - warn：开启软预警且当前周期已达 80% 阈值（或硬停未开启但已超限）
 */
export interface RouteBudgetSnapshot {
  level: 'hard_stop' | 'warn'
  /** 触发压力的周期（daily 优先于 monthly） */
  scope: 'daily' | 'monthly'
  /** 该周期已花费 */
  cost: number
  /** 该周期上限 */
  limit: number
  /** 金额币种（与计价配置同源） */
  currency: 'CNY' | 'USD'
}

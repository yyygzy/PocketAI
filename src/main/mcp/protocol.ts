// MCP 协议版本双栈（U-09）：协议版本唯一事实源 + initialize 协商。
//
// 全仓无 MCP SDK（自研最小子集），协议版本此前硬编码两处且必须手工保持一致
// （manager 的 initialize 请求体 + http-transport 的协议版本头）——现在收口到本文件。
//
// 双栈策略（不放弃旧 server，台账 U-09 纪律）：
//  1. initialize 先带最新受支持版本（2026-07-28，无状态模型时代）探测；
//  2. server 明确拒绝（JSON-RPC error / stdio 文本 code 负数）→ 回退最旧受支持版本
//     （2024-11-05）重试一次；再失败则原样向外抛（走既有错误分类与人话化）；
//  3. server 回包宣告版本：
//     - 受支持版本 → 采用；
//     - 中间年代的官方日期版本（如 2025-06-18）→ 如实采用。最小子集
//       （initialize/tools/list/tools/call）形状在这些版本间稳定，拒绝只会把
//       本来能用的 server 挡在门外；实际版本照旧进审计（mcp_call_log.protocol_version）；
//     - 不可解读（形状不对或纯乱串）→ 按本次请求版本记（兼容 v1 行为：不懂协商的 server）；
//     - 形似版本号但两者都不是（含数字的怪版本）→ 抛 McpProtocolVersionMismatchError
//       （人话文案即可行动提示，error-hints 原样放行）。
//
// 本文件零内部依赖：不 import json-rpc（manager 的单测桩不导出它，错误识别用结构判据）。

/** 本端能主动发起 initialize 的协议版本，新→旧排列 */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2026-07-28', '2024-11-05'] as const

export type SupportedProtocolVersion = (typeof SUPPORTED_PROTOCOL_VERSIONS)[number]

export const LATEST_PROTOCOL_VERSION: SupportedProtocolVersion = SUPPORTED_PROTOCOL_VERSIONS[0]
export const OLDEST_PROTOCOL_VERSION: SupportedProtocolVersion = '2024-11-05'

/**
 * 从 initialize 回包里解析 server 宣告的协议版本。
 * 外部输入：只接受短的可打印 ASCII（日期式版本号 / 语义版本），形状不对返回 null
 * ——不让 server 把任意字符串塞进审计库或面板 tooltip（与 v1 收窄口径一致）。
 */
export function parseProtocolVersionReply(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null
  const raw = (result as { protocolVersion?: unknown }).protocolVersion
  if (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.length <= 32 &&
    /^[A-Za-z0-9._-]+$/.test(raw)
  ) {
    return raw
  }
  return null
}

export function isSupportedProtocolVersion(v: string): boolean {
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(v)
}

/** 官方年代版本（日期式）：最小子集兼容，如实记录、不拒绝 */
export function isKnownEraVersion(v: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(v)
}

/**
 * initialize 是否被 server 以 JSON-RPC error 明确拒绝（而非网络/超时/进程类失败）。
 * 结构判据而非 instanceof：
 *  - http：McpBusinessError（name 标记 + code 字段）；
 *  - stdio：业务错误是纯文本 Error，以 "(code=-N)" 结尾（负数 = JSON-RPC 错误码；
 *    正数是进程退出码，绝不能当协商失败重试）。
 * transport / timeout / auth 类错误不在此列：重试无意义。
 */
export function isInitializeRejectedByServer(e: unknown): boolean {
  if (!(e instanceof Error)) return false
  if (e.name === 'McpBusinessError' && typeof (e as { code?: unknown }).code === 'number') {
    return true
  }
  return /\(code=-\d+\)\s*$/.test(e.message)
}

/** 两条 era 都谈不拢时抛出；message 即用户可行动的人话（error-hints 原样放行） */
export class McpProtocolVersionMismatchError extends Error {
  /** server 宣告的版本（已过 ASCII 收窄，可安全展示） */
  readonly serverVersion: string
  constructor(serverVersion: string) {
    super(
      `连接器协议版本不匹配：它宣告 ${serverVersion}，本端支持 ${SUPPORTED_PROTOCOL_VERSIONS.join(' / ')}。请更新该连接器服务端，或联系其提供方确认兼容版本。`
    )
    this.name = 'McpProtocolVersionMismatchError'
    this.serverVersion = serverVersion
  }
}

export interface ProtocolNegotiationResult {
  /** 本次连接实际采用的协议版本（审计用；回包缺失/不可解读时 = 请求版本） */
  version: string
  /** initialize 实际发出的版本（可能因回退而与 LATEST 不同） */
  requested: string
}

/**
 * initialize 协商：新 era 优先，被拒回退旧 era 各试一次。
 * 抛出的错误分三类：
 *  - transport/timeout/auth 等 → 原样抛（不重试）；
 *  - server 拒绝且重试仍拒绝 → 抛第二次的错误（原样）；
 *  - 回包宣告形似版本号但不可兼容的版本 → 抛 McpProtocolVersionMismatchError。
 */
export async function negotiateProtocolVersion(
  doInitialize: (version: string) => Promise<unknown>,
  log?: (msg: string) => void
): Promise<ProtocolNegotiationResult> {
  const first = await attempt(doInitialize, LATEST_PROTOCOL_VERSION)
  if (!first.ok) {
    if (!isInitializeRejectedByServer(first.error)) throw first.error
    log?.(
      `initialize(${LATEST_PROTOCOL_VERSION}) 被 server 拒绝，回退 ${OLDEST_PROTOCOL_VERSION} 重试一次`
    )
    // 回退重试：这次再失败就直接向外抛，交给既有错误分类/人话化
    const second = await attempt(doInitialize, OLDEST_PROTOCOL_VERSION)
    if (!second.ok) throw second.error
    return conclude(second.reply, OLDEST_PROTOCOL_VERSION)
  }
  return conclude(first.reply, LATEST_PROTOCOL_VERSION)
}

async function attempt(
  doInitialize: (version: string) => Promise<unknown>,
  version: string
): Promise<{ ok: true; reply: unknown } | { ok: false; error: unknown }> {
  try {
    return { ok: true, reply: await doInitialize(version) }
  } catch (e) {
    return { ok: false, error: e }
  }
}

function conclude(reply: unknown, requested: string): ProtocolNegotiationResult {
  const declared = parseProtocolVersionReply(reply)
  if (declared === null) {
    // 回包缺失/形状不对 → server 不懂协商，按本次请求版本记（真正使用的就是它）
    return { version: requested, requested }
  }
  if (isSupportedProtocolVersion(declared) || isKnownEraVersion(declared)) {
    return { version: declared, requested }
  }
  if (/\d/.test(declared)) {
    // 形似版本号的声明（如 v9.9.9-beta）：明确不兼容，给人话错误
    throw new McpProtocolVersionMismatchError(declared)
  }
  // 纯乱串（如 'x'）：与形状不对同口径，server 不懂协商，按请求版本放行（v1 行为）
  return { version: requested, requested }
}

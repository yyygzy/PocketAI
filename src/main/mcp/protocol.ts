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

/** 严格无状态 server（2026-07-28：无 initialize 握手，改 server/discover）——本端暂不支持 */
export class McpStatelessServerUnsupportedError extends Error {
  constructor() {
    super(
      '该连接器只支持无状态 MCP（2026-07-28：不再提供 initialize 握手，改用 server/discover），当前版本客户端暂不支持这种形态。请等待客户端后续版本支持，或联系连接器提供方确认是否提供兼容形态。'
    )
    this.name = 'McpStatelessServerUnsupportedError'
  }
}

/** 提取 initialize 拒绝错误的 JSON-RPC 错误码（http 结构化 .code / stdio 文本 (code=-N)） */
function jsonRpcErrorCodeOf(e: unknown): number | null {
  if (!(e instanceof Error)) return null
  if (e.name === 'McpBusinessError') {
    const c = (e as { code?: unknown }).code
    if (typeof c === 'number') return c
  }
  const m = /\(code=(-\d+)\)\s*$/.exec(e.message)
  return m ? Number(m[1]) : null
}

// ─── 结果类型与 MRTR（SEP-2322，2026-07-28 剩余档） ──────────────

export type McpResultType = 'complete' | 'input_required'

/**
 * 结果必带 resultType（"complete" 终态 / "input_required" MRTR 中间结果）。
 * 兼容规则（规范 MUST）：缺失或非法 → 视为 'complete'——旧版 server 的结果照常处理。
 */
export function resolveResultType(result: unknown): McpResultType {
  if (result && typeof result === 'object') {
    const rt = (result as { resultType?: unknown }).resultType
    if (rt === 'complete' || rt === 'input_required') return rt
  }
  return 'complete'
}

/** MRTR 中间结果：本端不支持自动应答，转成可行动的人话错误（不改变连接状态） */
export class McpInputRequiredError extends Error {
  /** server 请求的补充类型（已知词白名单收窄，其余记 unknown；只作展示不入日志原文） */
  readonly requestKinds: string[]
  constructor(requestKinds: string[]) {
    super(
      `该连接器在工具调用中请求补充信息（MCP MRTR input_required${requestKinds.length > 0 ? `：${requestKinds.join('/')}` : ''}），当前版本暂不支持自动应答。请检查该工具是否依赖 sampling/elicitation/roots 能力，或联系连接器提供方。`
    )
    this.name = 'McpInputRequiredError'
    this.requestKinds = requestKinds
  }
}

/** 从 MRTR 中间结果收窄 inputRequests 的类型标签（外部输入：只留已知词，防注入进展示文案） */
export function inputRequestKindsOf(result: unknown): string[] {
  if (!result || typeof result !== 'object') return []
  const reqs = (result as { inputRequests?: unknown }).inputRequests
  if (!Array.isArray(reqs)) return []
  const known = new Set(['sampling', 'elicitation', 'roots'])
  const out = new Set<string>()
  for (const r of reqs) {
    if (!r || typeof r !== 'object') continue
    const o = r as { type?: unknown; method?: unknown }
    const t = typeof o.type === 'string' ? o.type : typeof o.method === 'string' ? o.method : null
    if (t) out.add(known.has(t.toLowerCase()) ? t.toLowerCase() : 'unknown')
  }
  return Array.from(out)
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
    if (!second.ok) {
      // 两个 era 都被「Method not found」（-32601）拒绝：server 大概率是无状态形态
      // （2026-07-28 移除了 initialize 握手），本端暂不支持——给人话错误而不是裸 -32601
      const c1 = jsonRpcErrorCodeOf(first.error)
      const c2 = jsonRpcErrorCodeOf(second.error)
      if (c1 === -32601 && c2 === -32601) throw new McpStatelessServerUnsupportedError()
      throw second.error
    }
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

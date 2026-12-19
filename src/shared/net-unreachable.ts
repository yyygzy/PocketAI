// 路线④阶段3：判断一个异常是否属于「明确的网络不可达」（用于云端优先普通对话的本地回落）。
//
// 只认明确的连接层失败（DNS 失败 / 连接被拒绝 / 网络或主机不可达 / fetch failed）。
// 保守排除：
//  - HTTP 4xx/5xx（服务端可达但拒绝/报错，不是网络不可达）；
//  - 超时类（ETIMEDOUT/AbortError）：可能只是慢，不是不可达，交给原错误链路；
//  - 内容/鉴权/配额类错误。
// 宁可漏判（保持原报错），不可误判（把服务端错误悄悄切到本地掩盖问题）。
const UNREACHABLE_CODES = [
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN'
] as const

const UNREACHABLE_PATTERNS = [
  'econnrefused',
  'enotfound',
  'eai_again',
  'enetunreach',
  'ehostunreach',
  'enetdown',
  'fetch failed',
  'network error',
  'failed to fetch',
  'getaddrinfo',
  'socket hang up',
  '网络不可达',
  '主机不可达',
  '连接被拒绝',
  '无法解析主机'
] as const

export function isNetworkUnreachableError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false
  const err = e as { message?: unknown; code?: unknown; cause?: unknown }
  const parts: string[] = []
  if (typeof err.code === 'string') parts.push(err.code)
  if (typeof err.message === 'string') parts.push(err.message)
  const cause = err.cause as { code?: unknown; message?: unknown } | undefined
  if (cause && typeof cause === 'object') {
    if (typeof cause.code === 'string') parts.push(cause.code)
    if (typeof cause.message === 'string') parts.push(cause.message)
  }
  const hay = parts.join(' ').toLowerCase()
  if (UNREACHABLE_CODES.some((c) => hay.includes(c.toLowerCase()))) return true
  return UNREACHABLE_PATTERNS.some((p) => hay.includes(p))
}

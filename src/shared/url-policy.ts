// 出网目标的协议口径（Provider baseUrl / 本地推理服务共用）
//
// 缺协议时补 https 而非 http：补错方向会让 Bearer Key 与全部上下文明文上网。
// 回环 http 是 Ollama / LM Studio 等本地服务的既有惯例，放行。
// 主机名口径与 schemas/mcp.ts 的 pip 源例外一致（同一组回环地址）。

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/** 取小写主机名与端口（缺协议按 https 补）；无法解析返回 null */
export function urlHostAndPort(raw: string): { host: string; port: string } | null {
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
    return { host: u.hostname.toLowerCase(), port: u.port }
  } catch {
    return null
  }
}

/** 取小写主机名（IPv6 带方括号）；无法解析返回 null */
export function urlHost(raw: string): string | null {
  return urlHostAndPort(raw)?.host ?? null
}

export function isLoopbackHost(host: string | null): boolean {
  return !!host && LOOPBACK_HOSTS.has(host)
}

/**
 * 主机名是否指向本机/内网（`URL.hostname` 口径：IPv6 字面量带方括号）。
 *
 * IPv4 私有段沿用既有口径；IPv6 字面量按地址段判定——环回/未指定与 :: 开头的
 * IPv4 映射/兼容段（`[::ffff:10.0.0.1]` 会被 URL 归一化成 `[::ffff:a00:1]`）、
 * ULA `fc00::/7`、链路本地 `fe80::/10`、组播 `ff00::/8`、NAT64 `64:ff9b::/96`、6to4 `2002::/16`。
 * 只对带方括号的 IPv6 字面量判 `f[cd]/fe80`：旧实现对任意主机名做前缀匹配，
 * 会把 `fdroid.org` / `fcc.gov` 这类公网域名误判成内网。
 */
export function isPrivateNetworkHost(host: string | null | undefined): boolean {
  const h = String(host ?? '').trim().toLowerCase()
  if (!h) return false
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true
  if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(h)) return true
  if (/^169\.254\./.test(h) || /^0\.0\.0\.0$/.test(h)) return true
  if (h.startsWith('[') && h.endsWith(']')) {
    const ip = h.slice(1, -1).split('%')[0] ?? ''
    if (!ip) return true
    if (ip.startsWith('::')) return true
    if (/^f[cd]/i.test(ip)) return true
    if (/^fe[89ab]/i.test(ip)) return true
    if (/^ff/i.test(ip)) return true
    if (/^64:ff9b::/i.test(ip) || /^2002:/i.test(ip)) return true
  }
  return false
}

/** 无协议头 → 按回环例外补 scheme；已带协议原样返回 */
export function ensureScheme(raw: string): string {
  if (/^https?:\/\//i.test(raw)) return raw
  return `${isLoopbackHost(urlHost(raw)) ? 'http' : 'https'}://${raw}`
}

/** 风险态：显式 http:// 且目标不是回环（将以明文携带 API Key） */
export function isPlainRemoteHttp(raw: string): boolean {
  if (!/^http:\/\//i.test(raw)) return false
  return !isLoopbackHost(urlHost(raw))
}

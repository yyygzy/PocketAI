// 把统一出网闸 safeFetch 适配成 fetch(RequestInit) 形态，供仍以 fetchImpl 注入的
// OAuth 发现/令牌调用点使用（M10）：逐跳 DNS 校验 + IP pinning + 禁止重定向 + 有界响应体。
import { safeFetch } from './safe-fetch'
import { isLoopbackHost } from '../../shared/url-policy'

function normalizeHeaders(init?: RequestInit): Record<string, string> | undefined {
  const h = init?.headers
  if (!h) return undefined
  if (typeof Headers !== 'undefined' && h instanceof Headers) return Object.fromEntries(h.entries())
  if (Array.isArray(h)) return Object.fromEntries(h)
  return h as Record<string, string>
}

/**
 * OAuth 端点校验明确允许本机回环用 http，但 safeFetch 默认拒私网。
 * 这里只对"实际请求 URL 本身"是回环时放行它自己的 origin；
 * 重定向仍被 maxRedirects:0 拒绝，回环放行不会继承到别的地址。
 */
function loopbackOriginOf(input: RequestInfo | URL): string | undefined {
  const text = input instanceof URL ? input.toString() : typeof input === 'string' ? input : input.url
  try {
    const u = new URL(text)
    if (u.protocol !== 'http:') return undefined
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return isLoopbackHost(host) ? u.origin : undefined
  } catch {
    return undefined
  }
}

export async function safeFetchLike(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const rawBody = init?.body
  const body = typeof rawBody === 'string'
    ? rawBody
    : Buffer.isBuffer(rawBody)
      ? rawBody.toString('utf8')
      : undefined
  const target = input instanceof URL ? input.toString() : typeof input === 'string' ? input : input.url
  const res = await safeFetch(target, {
    method: init?.method ?? 'GET',
    headers: normalizeHeaders(init),
    body,
    signal: init?.signal ?? undefined,
    maxRedirects: 0,
    maxBytes: 1024 * 1024,
    allowPrivateOrigin: loopbackOriginOf(input),
    useProxy: true
  })
  return new Response(res.body as unknown as BodyInit, { status: res.status, headers: res.headers })
}

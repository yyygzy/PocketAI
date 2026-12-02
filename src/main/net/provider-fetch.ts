// provider 客户端出网统一入口：把全局 fetch 换到 safeFetch 的 SSRF/DNS-pin/字节上限链，
// 同时保留 fetch 的 Response 形态（SSE 仍需流式 body，不能走整份缓冲的 safeFetch）。
import { isPrivateHostname, safeFetchResponse, type SafeFetchOptions } from './safe-fetch'

/** 与 provider 原有的三档超时中「总时长」同口径；safeFetch 自己不再用 15s 默认值掐断长流 */
export const PROVIDER_FETCH_TIMEOUT_MS = 180_000
/** 单次响应硬上限：正常对话/向量/模型列表远低于此，只兜住异常端点 */
export const PROVIDER_FETCH_MAX_BYTES = 20 * 1024 * 1024

function normalizeHeaders(init?: RequestInit): Record<string, string> | undefined {
  const h = init?.headers
  if (!h) return undefined
  if (typeof Headers !== 'undefined' && h instanceof Headers) return Object.fromEntries(h.entries())
  if (Array.isArray(h)) return Object.fromEntries(h)
  return h as Record<string, string>
}

function bodyOf(init?: RequestInit): string | Buffer | undefined {
  const raw = init?.body
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw
  return undefined
}

/**
 * 用户配置的 Base URL 属于显式动作，允许跟随代理设置；但绝不跟随重定向，
 * 避免 Authorization / x-api-key 被 301/302 带到第三方主机。
 */
export function providerFetch(
  url: string,
  init: RequestInit = {},
  extra: SafeFetchOptions = {}
): Promise<Response> {
  // 用户可把 baseUrl 配到本机 LM Studio / Ollama /v1：只对这一个精确 origin 放行环回，
  // 重定向换 origin 后 safeFetch 仍按 SSRF 规则拒绝（baseUrl 属显式用户配置）。
  let allowPrivateOrigin: string | undefined
  try {
    const u = new URL(url)
    if (isPrivateHostname(u.hostname)) allowPrivateOrigin = u.origin
  } catch {
    // URL 非法交给 safeFetch 统一报错，这里不抢它的错误文案
  }
  return safeFetchResponse(url, {
    method: init.method ?? 'GET',
    headers: normalizeHeaders(init),
    body: bodyOf(init),
    signal: init.signal ?? undefined,
    maxRedirects: 0,
    timeoutMs: PROVIDER_FETCH_TIMEOUT_MS,
    maxBytes: PROVIDER_FETCH_MAX_BYTES,
    useProxy: true,
    allowPrivateOrigin,
    ...extra
  })
}

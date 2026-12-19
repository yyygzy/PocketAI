// 路线④阶段3：网络不可达错误分类器的纯单测（保守判定：明确不可达才回落，其余一律不回落）。
import { describe, it, expect } from 'vitest'
import { isNetworkUnreachableError } from '../src/shared/net-unreachable'

describe('isNetworkUnreachableError（明确网络不可达判定）', () => {
  it('明确不可达：连接被拒绝 / DNS 失败 / 网络或主机不可达 / fetch failed', () => {
    expect(isNetworkUnreachableError(new Error('connect ECONNREFUSED 127.0.0.1:443'))).toBe(true)
    expect(isNetworkUnreachableError(new Error('getaddrinfo ENOTFOUND api.example.com'))).toBe(true)
    expect(isNetworkUnreachableError(new Error('getaddrinfo EAI_AGAIN api.example.com'))).toBe(true)
    expect(isNetworkUnreachableError(new Error('connect ENETUNREACH'))).toBe(true)
    expect(isNetworkUnreachableError(new Error('connect EHOSTUNREACH'))).toBe(true)
    expect(isNetworkUnreachableError(new Error('ENETDOWN'))).toBe(true)
    expect(isNetworkUnreachableError(new Error('fetch failed'))).toBe(true)
    expect(isNetworkUnreachableError(new Error('Network Error'))).toBe(true)
    expect(isNetworkUnreachableError(new Error('Failed to fetch'))).toBe(true)
    expect(isNetworkUnreachableError(new Error('SafeFetch 连接被拒绝（connect ECONNREFUSED 1.2.3.4:443）'))).toBe(true)
    expect(isNetworkUnreachableError(new Error('网络不可达，请检查网络连接'))).toBe(true)
  })

  it('错误挂在 cause 上也能识别（Node fetch / undici 常见形态）', () => {
    const err = Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND' } })
    expect(isNetworkUnreachableError(err)).toBe(true)
    const err2 = Object.assign(new Error('request failed'), { cause: { code: 'ECONNREFUSED' } })
    expect(isNetworkUnreachableError(err2)).toBe(true)
  })

  it('保守排除：HTTP 4xx/5xx、超时、鉴权/配额、普通错误、空值都不算不可达', () => {
    expect(isNetworkUnreachableError(new Error('HTTP 500: Internal Server Error'))).toBe(false)
    expect(isNetworkUnreachableError(new Error('HTTP 503 Service Unavailable'))).toBe(false)
    expect(isNetworkUnreachableError(new Error('401 Unauthorized: invalid api key'))).toBe(false)
    expect(isNetworkUnreachableError(new Error('429 Too Many Requests: quota exceeded'))).toBe(false)
    expect(isNetworkUnreachableError(new Error('Request timed out after 60000ms (ETIMEDOUT)'))).toBe(false)
    expect(isNetworkUnreachableError(new Error('Aborted'))).toBe(false)
    expect(isNetworkUnreachableError(new Error('模型返回了非法 JSON'))).toBe(false)
    expect(isNetworkUnreachableError(null)).toBe(false)
    expect(isNetworkUnreachableError(undefined)).toBe(false)
    expect(isNetworkUnreachableError('fetch failed')).toBe(false)
  })
})

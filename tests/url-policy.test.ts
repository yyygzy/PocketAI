// SEC-16：Provider baseUrl 的协议口径
//
// 两处收口都在这里验：
// - shared/url-policy：缺协议补 https（回环例外补 http）、明文远程 http 识别
// - providers/types.normalizeBaseUrl：实际出网 URL 的拼装结果
// 判据口径与 schemas/mcp.ts 的 pip 源例外、channels/gateway-base.ts 的回环例外一致。
import { describe, it, expect } from 'vitest'
import { ensureScheme, isPlainRemoteHttp, isLoopbackHost, isPrivateNetworkHost, urlHost, urlHostAndPort } from '../src/shared/url-policy'
import { normalizeBaseUrl } from '../src/main/providers/types'

describe('ensureScheme', () => {
  it('远程地址缺协议 → 补 https，不再默认明文', () => {
    expect(ensureScheme('api.deepseek.com/v1')).toBe('https://api.deepseek.com/v1')
  })

  it('回环地址缺协议 → 补 http（Ollama / LM Studio 的既有惯例）', () => {
    expect(ensureScheme('localhost:11434/v1')).toBe('http://localhost:11434/v1')
    expect(ensureScheme('127.0.0.1:1234/v1')).toBe('http://127.0.0.1:1234/v1')
    expect(ensureScheme('[::1]:11434/v1')).toBe('http://[::1]:11434/v1')
  })

  it('已带协议 → 原样返回，不擅自升级用户显式写的 http', () => {
    expect(ensureScheme('http://192.168.1.20:8000/v1')).toBe('http://192.168.1.20:8000/v1')
    expect(ensureScheme('https://open.bigmodel.cn/api/paas/v4')).toBe('https://open.bigmodel.cn/api/paas/v4')
  })

  it('无法解析的输入 → 仍按 https 补（宁可连不上，不明文带 Key）', () => {
    expect(ensureScheme('not a url')).toBe('https://not a url')
  })
})

describe('isPlainRemoteHttp（要求确认的风险态）', () => {
  it('远程 http → true', () => {
    expect(isPlainRemoteHttp('http://api.example.com/v1')).toBe(true)
    expect(isPlainRemoteHttp('http://192.168.1.20:11434/v1')).toBe(true)
  })

  it('回环 http → false（本地服务不打扰）', () => {
    expect(isPlainRemoteHttp('http://localhost:11434/v1')).toBe(false)
    expect(isPlainRemoteHttp('http://127.0.0.1:1234/v1')).toBe(false)
    expect(isPlainRemoteHttp('http://[::1]:11434/v1')).toBe(false)
  })

  it('https 与空/畸形输入 → false', () => {
    expect(isPlainRemoteHttp('https://api.openai.com/v1')).toBe(false)
    expect(isPlainRemoteHttp('')).toBe(false)
    expect(isPlainRemoteHttp('api.openai.com/v1')).toBe(false)
  })

  it('localhost 前缀伪装域名仍算远程', () => {
    expect(isPlainRemoteHttp('http://localhost.evil.example/v1')).toBe(true)
  })
})

describe('urlHost / isLoopbackHost', () => {
  it('大小写与端口无关', () => {
    expect(urlHost('http://LOCALHOST:11434/v1')).toBe('localhost')
    expect(isLoopbackHost(urlHost('https://127.0.0.1'))).toBe(true)
    expect(isLoopbackHost(urlHost('https://example.com'))).toBe(false)
    expect(isLoopbackHost(null)).toBe(false)
  })
})

// §316：本地槽位的队列键要用「主机名＋端口」，而判「是不是本机」用的是主机名——
// 两者必须出自同一份读法，否则同一个服务器的两种写法会各排一条队（见 local-slot-loopback-origin-316）
describe('urlHostAndPort', () => {
  it('主机名折大小写、端口原样带出；缺协议按 https 补（与 urlHost 同一份读法）', () => {
    expect(urlHostAndPort('http://LOCALHOST:11434/v1')).toEqual({ host: 'localhost', port: '11434' })
    expect(urlHostAndPort('127.0.0.1:11434/v1')).toEqual({ host: '127.0.0.1', port: '11434' })
    expect(urlHostAndPort('[::1]:11434/v1')).toEqual({ host: '[::1]', port: '11434' })
  })

  it('不写端口与写默认端口是同一个键（否则同机同服务会因为写法分家）', () => {
    expect(urlHostAndPort('http://127.0.0.1/v1')).toEqual({ host: '127.0.0.1', port: '' })
    expect(urlHostAndPort('http://127.0.0.1:80/v1')).toEqual({ host: '127.0.0.1', port: '' })
    expect(urlHostAndPort('https://example.com:443/v1')).toEqual({ host: 'example.com', port: '' })
  })

  it('解析不了 → null，与 urlHost 同时失败（不是各判各的）', () => {
    expect(urlHostAndPort('not a url')).toBeNull()
    expect(urlHost('not a url')).toBeNull()
  })
})

describe('normalizeBaseUrl', () => {
  it('缺协议的远程地址规范化为 https + /v1', () => {
    expect(normalizeBaseUrl('api.deepseek.com')).toBe('https://api.deepseek.com/v1')
  })

  it('末尾斜杠去掉，已有版本段不重复补', () => {
    expect(normalizeBaseUrl('https://api.openai.com/v1/')).toBe('https://api.openai.com/v1')
  })

  it('本地服务缺协议仍是 http，不被改坏', () => {
    expect(normalizeBaseUrl('localhost:11434')).toBe('http://localhost:11434/v1')
  })
})

// V4-Iter-595：OAuth 端点 / 远程目录地址共用的私网判定
describe('isPrivateNetworkHost', () => {
  it('IPv4 私有段、回环、链路本地、未指定、localhost 都算内网', () => {
    for (const h of ['127.0.0.1', '10.0.0.8', '192.168.1.2', '172.16.0.1', '172.31.255.255', '169.254.169.254', '0.0.0.0', 'localhost', 'foo.localhost']) {
      expect(isPrivateNetworkHost(h), h).toBe(true)
    }
    expect(isPrivateNetworkHost('172.32.0.1')).toBe(false)
    expect(isPrivateNetworkHost('8.8.8.8')).toBe(false)
    expect(isPrivateNetworkHost('')).toBe(false)
    expect(isPrivateNetworkHost(null)).toBe(false)
  })

  it('公网域名以 fc/fd/fe80 开头不再被误判（fdroid.org / fcc.gov）', () => {
    expect(isPrivateNetworkHost('fdroid.org')).toBe(false)
    expect(isPrivateNetworkHost('fcc.gov')).toBe(false)
    expect(isPrivateNetworkHost('fe80.example.com')).toBe(false)
  })

  it('IPv6 字面量：ULA / 链路本地 / 组播 / IPv4 映射与兼容段都算内网', () => {
    for (const h of [
      '[::1]',
      '[::]',
      '[fc00::1]',
      '[fd12:3456::1]',
      '[fe80::1]',
      '[ff02::1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:10.0.0.1]',
      '[::ffff:192.168.1.1]',
      '[::192.168.1.1]',
      '[64:ff9b::7f00:1]',
      '[2002:7f00:1::]'
    ]) {
      expect(isPrivateNetworkHost(h), h).toBe(true)
    }
  })

  it('公网 IPv6 仍放行', () => {
    expect(isPrivateNetworkHost('[2606:4700:4700::1111]')).toBe(false)
  })
})

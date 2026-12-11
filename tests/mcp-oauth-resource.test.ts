// U-10 安全向小步：RFC 8707 resource 绑定 + 换授权服务器作废旧注册与 token。
// 这里只钉纯函数与「service 确实把 resource 带进两个 token 请求」的接线点；
// 真实 AS 的 audience 行为无法在单测里模拟，靠服务端保证。
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildOauthAuthorizationUrl,
  normalizeOauthResource,
  oauthIssuerChanged
} from '../src/shared/mcp-oauth'

describe('normalizeOauthResource（RFC 8707 / RFC 9728 resource）', () => {
  it('去掉末尾斜杠与 fragment，保留 path 与 query', () => {
    expect(normalizeOauthResource('https://mcp.example.com/mcp/')).toBe('https://mcp.example.com/mcp')
    expect(normalizeOauthResource('https://mcp.example.com/mcp#frag')).toBe('https://mcp.example.com/mcp')
    expect(normalizeOauthResource('https://mcp.example.com/a/b?x=1')).toBe('https://mcp.example.com/a/b?x=1')
    expect(normalizeOauthResource('https://mcp.example.com')).toBe('https://mcp.example.com')
  })

  it('允许 loopback 的 http（本地开发 server），拒绝其他非法形态', () => {
    expect(normalizeOauthResource('http://127.0.0.1:3000/mcp')).toBe('http://127.0.0.1:3000/mcp')
    expect(normalizeOauthResource('https://user:pw@mcp.example.com/mcp')).toBeNull()
    expect(normalizeOauthResource('ftp://mcp.example.com/mcp')).toBeNull()
    expect(normalizeOauthResource('not a url')).toBeNull()
    expect(normalizeOauthResource('')).toBeNull()
    expect(normalizeOauthResource(null)).toBeNull()
  })
})

describe('buildOauthAuthorizationUrl', () => {
  const base = {
    authorizationEndpoint: 'https://auth.example.com/authorize',
    clientId: 'client-1',
    redirectUri: 'http://127.0.0.1:33418/callback',
    state: 'st',
    codeChallenge: 'ch'
  }

  it('授权请求带 PKCE、state、scope 与 resource', () => {
    const u = new URL(
      buildOauthAuthorizationUrl({ ...base, scope: 'mcp:read', resource: 'https://mcp.example.com/mcp' })
    )
    expect(u.searchParams.get('response_type')).toBe('code')
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')
    expect(u.searchParams.get('state')).toBe('st')
    expect(u.searchParams.get('scope')).toBe('mcp:read')
    expect(u.searchParams.get('resource')).toBe('https://mcp.example.com/mcp')
  })

  it('没有 resource/scope 时不带这两个参数（老 server 兼容）', () => {
    const u = new URL(buildOauthAuthorizationUrl(base))
    expect(u.searchParams.has('resource')).toBe(false)
    expect(u.searchParams.has('scope')).toBe(false)
  })

  it('非法授权端点与缺失 client_id 直接拒绝', () => {
    expect(() =>
      buildOauthAuthorizationUrl({ ...base, authorizationEndpoint: 'http://auth.example.com/authorize' })
    ).toThrow(/https|授权端点/)
    expect(() => buildOauthAuthorizationUrl({ ...base, clientId: '' })).toThrow(/client_id/)
  })
})

describe('oauthIssuerChanged', () => {
  it('两侧都非空且不等才算换了授权服务器', () => {
    expect(oauthIssuerChanged('https://a.example.com', 'https://b.example.com')).toBe(true)
    expect(oauthIssuerChanged('https://a.example.com', 'https://a.example.com')).toBe(false)
    expect(oauthIssuerChanged(null, 'https://b.example.com')).toBe(false)
    expect(oauthIssuerChanged('https://a.example.com', undefined)).toBe(false)
    expect(oauthIssuerChanged('', '  ')).toBe(false)
  })
})

describe('service 接线（换 AS 作废 + 两个 token 请求都带 resource）', () => {
  const source = readFileSync(
    path.resolve(__dirname, '../src/main/mcp/oauth/service.ts'),
    'utf8'
  )

  it('issuer 变化时清库并放弃旧 client 注册', () => {
    expect(source).toContain('oauthIssuerChanged(existing.issuer, config.issuer)')
    expect(source).toContain('this.deps.repo.clear(serverId)')
    expect(source).toContain('config.clientId = null')
  })

  it('授权码与刷新请求都带 resource，并落库', () => {
    expect(source).toContain('...(pending.config.resource ? { resource: pending.config.resource } : {})')
    expect(source).toContain('...(rec.resource ? { resource: rec.resource } : {})')
    expect(source).toContain('resource: cfg.resource')
  })

  it('resolveConfig 内部换 AS 时 resource/scope/client 都不从 existing 兜底（防旧 AS 凭据沿用到新 AS）', () => {
    expect(source).toContain('const issuerChanged = oauthIssuerChanged(existing?.issuer, issuer)')
    // issuerChanged=true 时 resource 只从 discovered 或 server url 推导，不碰 existing.resource
    expect(source).toContain(
      'resource: issuerChanged\n        ? (discovered?.resource ?? normalizeOauthResource(record.url))'
    )
    // clientId/clientSecret/tokenEndpointAuthMethod 同样条件跳过 existing
    expect(source).toContain('clientId: m.clientId ?? (issuerChanged ? null : existing?.clientId) ?? null')
    expect(source).toContain(
      'tokenEndpointAuthMethod: issuerChanged ? null : existing?.tokenEndpointAuthMethod ?? null'
    )
  })
})

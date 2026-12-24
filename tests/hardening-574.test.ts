// V4-Iter-574 加固回归：
// 1) createZip 输出流 error 必须被捕获（不再未捕获异常 + Promise 永挂）
// 2) stableStringify 兄弟共享子对象不再误判为循环引用（摘要哈希一致）
// 3) rangeWindow 按日历日加减，DST 切换日不再偏一小时
// 4) RFC 8414 带路径 issuer 的 well-known 地址插在 origin 与 path 之间
// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { get: () => null, set: () => {}, delete: () => {} }
}))

import { createZip } from '../src/main/tools/archive-process'
import { summarizeMcpResult } from '../src/main/mcp/call-summary'
import { rangeWindow } from '../src/main/tools/calendar-ics'
import { discoverOauthConfig } from '../src/main/mcp/oauth/discovery'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })
}

describe('createZip — 输出流异步错误不使主进程崩溃（V4-Iter-574）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-zip-574-'))
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('输出目录不存在时返回 ok:false 与 ENOENT，而不是挂起或抛未捕获异常', async () => {
    const src = path.join(root, 'a.txt')
    fs.writeFileSync(src, 'hello', 'utf8')
    const res = await createZip({ inputs: [src], output: path.join(root, 'missing-dir', 'out.zip') })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain('ENOENT')
  })
})

describe('summarizeMcpResult — 兄弟节点共享引用不是循环引用（V4-Iter-574）', () => {
  it('共享子对象与结构等价的独立副本产生相同摘要', () => {
    const shared = { x: 1, y: 'v' }
    const a = summarizeMcpResult({ content: [{ type: 'text', data: { p: shared, q: shared } }] })!
    const b = summarizeMcpResult({
      content: [{ type: 'text', data: { p: { x: 1, y: 'v' }, q: { x: 1, y: 'v' } } }]
    })!
    expect(a).toBe(b)
  })

  it('真正的循环引用仍被安全占位，不栈溢出', () => {
    const cycle: Record<string, unknown> = { x: 1 }
    cycle.self = cycle
    expect(() => summarizeMcpResult({ content: [{ type: 'text', data: cycle }] })).not.toThrow()
    expect(summarizeMcpResult({ content: [{ type: 'text', data: cycle }] })).toMatch(
      /^result#[0-9a-f]{12} 0:text#[0-9a-f]{12}$/
    )
  })
})

describe('rangeWindow — DST 切换日按日历日边界（V4-Iter-574）', () => {
  const origTz = process.env.TZ
  beforeEach(() => {
    process.env.TZ = 'America/New_York'
  })
  afterEach(() => {
    if (origTz === undefined) delete process.env.TZ
    else process.env.TZ = origTz
    vi.useRealTimers()
  })

  it('春令时 2026-03-08：today 止点是 3/9 00:00，tomorrow 起止 3/9 00:00→3/10 00:00', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 2, 8, 12, 0, 0))
    const today = rangeWindow('today')
    expect(today.from.toString()).toContain('Sun Mar 08 2026 00:00:00')
    expect(today.to!.toString()).toContain('Mon Mar 09 2026 00:00:00')
    const tomorrow = rangeWindow('tomorrow')
    expect(tomorrow.from.toString()).toContain('Mon Mar 09 2026 00:00:00')
    expect(tomorrow.to!.toString()).toContain('Tue Mar 10 2026 00:00:00')
  })

  it('春令时 2026-03-08（周日）：this-week 为 3/2 00:00 → 3/9 00:00', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 2, 8, 12, 0, 0))
    const week = rangeWindow('this-week')
    expect(week.from.toString()).toContain('Mon Mar 02 2026 00:00:00')
    expect(week.to!.toString()).toContain('Mon Mar 09 2026 00:00:00')
  })
})

describe('discoverOauthConfig — 带路径 issuer 的 well-known 地址（V4-Iter-574）', () => {
  it('RFC 8414：issuer https://auth.example.com/tenant 先查 /.well-known/oauth-authorization-server/tenant', async () => {
    const requested: string[] = []
    const fetchImpl = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      requested.push(url)
      if (init?.method === 'POST') return new Response('', { status: 404 })
      if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource') {
        return jsonResponse({ authorization_servers: ['https://auth.example.com/tenant'] })
      }
      if (url === 'https://auth.example.com/.well-known/oauth-authorization-server/tenant') {
        return jsonResponse({
          issuer: 'https://auth.example.com/tenant',
          authorization_endpoint: 'https://auth.example.com/tenant/authorize',
          token_endpoint: 'https://auth.example.com/tenant/token'
        })
      }
      return new Response('not found', { status: 404 })
    }
    const cfg = await discoverOauthConfig('https://mcp.example.com/mcp', fetchImpl)
    expect(cfg.issuer).toBe('https://auth.example.com/tenant')
    expect(cfg.authorizationEndpoint).toBe('https://auth.example.com/tenant/authorize')
    expect(requested).toContain('https://auth.example.com/.well-known/oauth-authorization-server/tenant')
  })

  it('OIDC 回退同样带路径：/.well-known/openid-configuration/tenant', async () => {
    const fetchImpl = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (init?.method === 'POST') return new Response('', { status: 404 })
      if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource') {
        return jsonResponse({ authorization_servers: ['https://auth.example.com/tenant'] })
      }
      if (url === 'https://auth.example.com/.well-known/openid-configuration/tenant') {
        return jsonResponse({
          issuer: 'https://auth.example.com/tenant',
          authorization_endpoint: 'https://auth.example.com/tenant/authorize',
          token_endpoint: 'https://auth.example.com/tenant/token',
          scopes_supported: ['openid']
        })
      }
      return new Response('not found', { status: 404 })
    }
    const cfg = await discoverOauthConfig('https://mcp.example.com/mcp', fetchImpl)
    expect(cfg.issuer).toBe('https://auth.example.com/tenant')
    expect(cfg.scope).toBe('openid')
  })
})

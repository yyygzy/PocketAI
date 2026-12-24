// V4-Iter-577 加固回归：
// 1) OAuth finishAuthorization 在 postToken 在途被取消/重发时，旧流程不得写回凭据
// 2) SSE 旧连接在 DNS 校验被新 endpoint 取代后失败，不得清掉新连接状态或回连旧地址
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'

const H = vi.hoisted(() => ({
  codes: [] as Array<{ resolve: (v: { code: string; state: string }) => void }>,
  states: [] as string[],
  saves: [] as Array<Record<string, unknown>>,
  marks: [] as unknown[],
  dnss: [] as Array<{ url: string; resolve: (v: string) => void; reject: (e: Error) => void }>,
  tokenCalls: 0
}))

async function waitFor(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 30 && !pred(); i++) await new Promise((r) => setImmediate(r))
}

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} })
}))
vi.mock('../src/main/db/repositories/mcp-server.repo', () => ({ mcpServerRepo: { get: () => null } }))
vi.mock('../src/main/db/repositories/mcp-oauth.repo', () => ({
  mcpOauthRepo: {
    get: () => null,
    listViews: () => [],
    getView: () => null,
    clear: () => {},
    save: () => {},
    markNeedsReauth: () => {},
    setTokens: () => {},
    delete: () => {}
  }
}))
vi.mock('../src/main/net/external-links', () => ({ openExternalSecure: () => {} }))
vi.mock('../src/main/mcp/oauth/discovery', () => ({
  discoverOauthConfig: async () => { throw new Error('manual endpoints only') }
}))
vi.mock('../src/main/mcp/oauth/loopback', () => ({
  OAuthLoopbackServer: class {
    state: string
    constructor(state: string) { this.state = state; H.states.push(state) }
    start(): Promise<void> { return Promise.resolve() }
    get redirectUri(): string { return 'http://127.0.0.1:43210/callback' }
    close(): void {}
    cancel(): void {}
    waitForCode(): Promise<{ code: string; state: string }> {
      return new Promise((resolve) => H.codes.push({ resolve }))
    }
  }
}))
vi.mock('../src/main/net/safe-fetch', () => ({
  resolveAndValidate: (u: URL): Promise<string> =>
    new Promise((resolve, reject) => H.dnss.push({ url: u.toString(), resolve, reject })),
  safeFetch: () => Promise.resolve(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })),
  SafeFetchError: class extends Error {}
}))

import { McpOauthService } from '../src/main/mcp/oauth/service'
import { HttpJsonRpcClient } from '../src/main/mcp/http-transport'

const manual = {
  issuer: 'https://auth.example.com',
  authorizationEndpoint: 'https://auth.example.com/authorize',
  tokenEndpoint: 'https://auth.example.com/token',
  clientId: 'pre-registered'
}

describe('McpOauthService.finishAuthorization — postToken 在途取消不写回凭据（V4-Iter-577）', () => {
  it('取消授权后旧 token 响应到达，repo.save / markFailed 均不被调用', async () => {
    H.codes.length = 0
    H.states.length = 0
    H.saves.length = 0
    H.marks.length = 0
    H.tokenCalls = 0
    let resolveToken!: (r: Response) => void
    const svc = new McpOauthService({
      getServer: () => ({
        id: 's1',
        name: 's1',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        authMode: 'oauth'
      } as never),
      openUrl: () => {},
      now: () => 1_700_000_000_000,
      fetchImpl: ((_input: string | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          H.tokenCalls++
          return new Promise<Response>((resolve) => { resolveToken = resolve })
        }
        return Promise.resolve(new Response('', { status: 404 }))
      }) as never,
      repo: {
        get: () => null,
        listViews: () => [],
        getView: () => null,
        clear: () => {},
        save: (rec: Record<string, unknown>) => H.saves.push(rec),
        markNeedsReauth: () => {},
        setTokens: () => {},
        delete: () => {},
        markFailed: (...args: unknown[]) => H.marks.push(args)
      } as never
    })
    const p = svc.beginAuth('s1', manual)
    // 放行 resolveConfig / loopback.start 微任务，直到 waitForCode 挂起
    await Promise.resolve()
    await Promise.resolve()
    expect(H.codes).toHaveLength(1)
    H.codes[0]!.resolve({ code: 'code1', state: H.states[0]! })
    // 放行到 postToken 挂起
    await waitFor(() => H.tokenCalls > 0)
    svc.cancelAuth('s1')
    resolveToken(new Response(JSON.stringify({ access_token: 'old-secret', expires_in: 3600 }), { status: 200 }))
    await p
    expect(H.saves).toEqual([])
    expect(H.marks).toEqual([])
  })
})

describe('HttpJsonRpcClient — SSE endpoint 切换竞态（V4-Iter-577）', () => {
  it('旧连接的 DNS 校验失败不得清掉新连接的 sseAbortController / sseLastEndpoint', async () => {
    H.dnss.length = 0
    const client = new HttpJsonRpcClient({
      url: 'https://mcp.example.com/mcp',
      checkHostAllowed: () => undefined
    } as never)
    const connect = (client as unknown as { connectSseEndpoint: (u: string) => void }).connectSseEndpoint.bind(client)
    connect('https://old.example.com/sse')
    connect('https://new.example.com/sse')
    expect(H.dnss.map((d) => d.url)).toEqual(['https://old.example.com/sse', 'https://new.example.com/sse'])

    const acNew = (client as unknown as { sseAbortController: unknown }).sseAbortController
    H.dnss[0]!.reject(new Error('DNS failed for old'))
    await Promise.resolve()
    await Promise.resolve()
    expect((client as unknown as { sseAbortController: unknown }).sseAbortController).toBe(acNew)
    expect((client as unknown as { sseLastEndpoint: string }).sseLastEndpoint).toBe('https://new.example.com/sse')
    expect((client as unknown as { sseReconnectTimer?: unknown }).sseReconnectTimer).toBeUndefined()
    // 清理新连接挂起的 DNS 校验，避免遗留 Promise
    H.dnss[1]!.resolve('93.184.216.34')
    await Promise.resolve()
    // 只 abort 新连接并标记已关闭，避免触发真实 shutdown 请求
    ;(client as unknown as { closed: boolean }).closed = true
    ;(client as unknown as { sseAbortController: AbortController }).sseAbortController.abort()
  })
})

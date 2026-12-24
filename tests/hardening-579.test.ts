// V4-Iter-579 加固回归：OAuth doRefresh 在途被清除/重发时不得写回旧凭据
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'

const H = vi.hoisted(() => ({
  record: null as Record<string, unknown> | null,
  saves: [] as Array<Record<string, unknown>>,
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
    get: () => H.record,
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

import { McpOauthService } from '../src/main/mcp/oauth/service'

describe('McpOauthService.doRefresh — 刷新在途被清除不写回（V4-Iter-579）', () => {
  it('postToken 在途 clear 后，旧刷新响应到达不得复活 authorized 状态', async () => {
    H.record = {
      serverId: 's1',
      accessToken: 'at-old',
      refreshToken: 'rt-old',
      tokenType: 'Bearer',
      scope: null,
      expiresAt: 1000,
      issuer: 'https://auth.example.com',
      clientId: 'cid',
      clientSecret: null,
      tokenEndpoint: 'https://auth.example.com/token',
      authorizationEndpoint: 'https://auth.example.com/authorize',
      revocationEndpoint: null,
      registrationEndpoint: null,
      status: 'authorized',
      lastError: null
    }
    H.saves.length = 0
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
        get: () => H.record,
        listViews: () => [],
        getView: () => null,
        clear: () => { H.record = null },
        save: (patch: Record<string, unknown>) => {
          H.saves.push(patch)
          H.record = { ...(H.record ?? {}), ...patch } as Record<string, unknown>
        },
        markNeedsReauth: () => {},
        setTokens: () => {},
        delete: () => {},
        markFailed: () => {}
      } as never
    })

    const p = svc.refresh('s1')
    await waitFor(() => H.tokenCalls > 0)
    await svc.clear('s1')
    resolveToken(new Response(JSON.stringify({ access_token: 'at-new', refresh_token: 'rt-new' }), { status: 200 }))
    await p
    expect(H.record).toBeNull()
    expect(H.saves).toEqual([])
  })
})

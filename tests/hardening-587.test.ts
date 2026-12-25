// @vitest-environment node
// V4-Iter-587：OAuth refresh 响应省略 expires_in 时不得沿用旧的已过期 expiresAt，避免每次请求刷新风暴
import { describe, it, expect, vi } from 'vitest'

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
    start(): Promise<void> { return Promise.resolve() }
    close(): void {}
    cancel(): void {}
    waitForCode(): Promise<never> { return new Promise(() => {}) }
  }
}))

import { McpOauthService } from '../src/main/mcp/oauth/service'

describe('McpOauthService.refresh — 省略 expires_in 不沿用过期时间（V4-Iter-587）', () => {
  it('refresh 返回新 token 但无 expires_in 时保存 expiresAt=null，与初始换取同口径', async () => {
    const now = 1_700_000_000_000
    const expired = {
      serverId: 's1',
      issuer: 'https://auth.example.com',
      tokenEndpoint: 'https://auth.example.com/token',
      clientId: 'pre-registered',
      accessToken: 'old-secret',
      refreshToken: 'refresh-1',
      tokenType: 'Bearer',
      scope: null,
      resource: null,
      expiresAt: now - 10_000,
      status: 'authorized',
      lastError: null
    }
    let current: Record<string, unknown> | null = { ...expired }
    const saves: Array<Record<string, unknown>> = []
    const svc = new McpOauthService({
      getServer: () => null,
      openUrl: () => {},
      now: () => now,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ access_token: 'new-secret' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })) as never,
      repo: {
        get: () => current as never,
        listViews: () => [],
        getView: () => null,
        clear: () => {},
        save: (rec: Record<string, unknown>) => {
          saves.push(rec)
          current = { ...current, ...rec }
        },
        markNeedsReauth: () => {},
        setTokens: () => {},
        delete: () => {}
      } as never
    })
    await svc.refresh('s1')
    expect(saves).toHaveLength(1)
    expect(saves[0]).toMatchObject({ accessToken: 'new-secret', expiresAt: null, status: 'authorized' })
  })
})

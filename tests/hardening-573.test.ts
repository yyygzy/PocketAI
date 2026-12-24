// V4-Iter-573 加固回归：OAuthLoopbackServer.start() 首次 listen 失败后字段名残留，
// 导致再次 start() 直接早退且 redirectUri 停在 http://127.0.0.1:0/...。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { h } = vi.hoisted(() => ({
  h: { listenCalls: 0, failFirst: true, servers: [] as Array<{ errorCbs: Array<(e: Error) => void> }> }
}))

vi.mock('node:http', () => ({
  createServer: () => {
    const srv = {
      errorCbs: [] as Array<(e: Error) => void>,
      once: (evt: string, cb: (e: Error) => void) => {
        if (evt === 'error') srv.errorCbs.push(cb)
      },
      listen: (_port: number, _host: string, cb: () => void) => {
        h.listenCalls += 1
        if (h.failFirst && h.listenCalls === 1) {
          setImmediate(() => srv.errorCbs.forEach((f) => f(Object.assign(new Error('EADDRINUSE'), { code: 'EADDRINUSE' }))))
        } else {
          setImmediate(cb)
        }
      },
      address: () => ({ port: 45678 }),
      close: () => {}
    }
    h.servers.push(srv)
    return srv
  }
}))

import { OAuthLoopbackServer } from '../src/main/mcp/oauth/loopback'

beforeEach(() => {
  h.listenCalls = 0
  h.failFirst = true
  h.servers.length = 0
})

describe('OAuthLoopbackServer.start 失败后允许重试', () => {
  it('首次 listen 报 EADDRINUSE 后，第二次 start() 真正重新监听并拿到端口', async () => {
    const srv = new OAuthLoopbackServer('state-1')
    await expect(srv.start()).rejects.toThrow('EADDRINUSE')
    expect(srv.redirectUri).toBe('http://127.0.0.1:0/mcp/oauth/callback')
    await srv.start()
    expect(h.listenCalls).toBe(2)
    expect(srv.redirectUri).toBe('http://127.0.0.1:45678/mcp/oauth/callback')
    srv.close()
  })

  it('正常首次启动不受影响，close 后不再持有 server', async () => {
    h.failFirst = false
    const srv = new OAuthLoopbackServer('state-2')
    await srv.start()
    expect(h.listenCalls).toBe(1)
    expect(srv.redirectUri).toBe('http://127.0.0.1:45678/mcp/oauth/callback')
    srv.close()
  })
})

// @vitest-environment node
// V4-Iter-557：OAuth 元数据数组过滤 / zip 条目流提前关闭不挂起 / .mts/.cts 推断 parser
import { describe, it, expect } from 'vitest'
import { PassThrough } from 'node:stream'
import { discoverOauthConfig } from '../src/main/mcp/oauth/discovery'
import { readEntryBounded } from '../src/main/mcp/zip-entry'
import { formatCode } from '../src/main/tools/code-format'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })
}

describe('OAuth 元数据发现 — 数组只认字符串（V4-Iter-557）', () => {
  it('scopes_supported 混入 null/数字/对象时不污染 scope', async () => {
    const fetchImpl = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (init?.method === 'POST') return new Response('', { status: 404 })
      if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource') {
        return jsonResponse({
          authorization_servers: ['https://auth.example.com'],
          scopes_supported: [null, 'read', 123, { a: 1 }, '  ']
        })
      }
      if (url.startsWith('https://auth.example.com/.well-known/oauth-authorization-server')) {
        return jsonResponse({
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token',
          scopes_supported: ['openid']
        })
      }
      return new Response('not found', { status: 404 })
    }
    const cfg = await discoverOauthConfig('https://mcp.example.com/mcp', fetchImpl)
    expect(cfg.scope).toBe('read')
    expect(cfg.authorizationEndpoint).toBe('https://auth.example.com/authorize')
  })

  it('authorization_servers 全是非字符串时回退到 MCP origin，而不是 issuer="null"', async () => {
    const fetchImpl = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (init?.method === 'POST') return new Response('', { status: 404 })
      if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource') {
        return jsonResponse({ authorization_servers: [null, 42, {}], scopes_supported: ['read'] })
      }
      if (url.startsWith('https://mcp.example.com/.well-known/oauth-authorization-server')) {
        // 不带 issuer：结果里的 issuer 只能来自回退的 origin
        return jsonResponse({
          authorization_endpoint: 'https://mcp.example.com/authorize',
          token_endpoint: 'https://mcp.example.com/token'
        })
      }
      return new Response('not found', { status: 404 })
    }
    const cfg = await discoverOauthConfig('https://mcp.example.com/mcp', fetchImpl)
    expect(cfg.issuer).toBe('https://mcp.example.com')
  })
})

describe('zip 条目读取 — 流提前关闭必须结束 Promise（V4-Iter-557）', () => {
  function fakeEntry(stream: NodeJS.ReadableStream) {
    return { stream: () => stream } as unknown as Parameters<typeof readEntryBounded>[0]
  }

  it('正常 end 仍按原样返回字节', async () => {
    const stream = new PassThrough()
    const p = readEntryBounded(fakeEntry(stream), 1024)
    stream.end(Buffer.from('hello'))
    await expect(p).resolves.toEqual(Buffer.from('hello'))
  })

  it('超限仍立即拒绝', async () => {
    const stream = new PassThrough()
    const p = readEntryBounded(fakeEntry(stream), 4)
    stream.end(Buffer.from('hello world'))
    await expect(p).rejects.toThrow(/上限/)
  })

  it('流在完成前被 destroy（无 error）时明确拒绝，不永久挂起', async () => {
    const stream = new PassThrough()
    const p = readEntryBounded(fakeEntry(stream), 1024)
    stream.destroy()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), 1000)
    })
    const outcome = await Promise.race([
      p.then(
        () => 'resolved',
        (e: Error) => e.message
      ),
      timeout
    ])
    if (timer) clearTimeout(timer)
    expect(outcome).toMatch(/中断/)
  })
})

describe('code_format — .mts/.cts 推断为 typescript parser（V4-Iter-557）', () => {
  it('.mts 文件按 typescript 格式化，不落回 babel 报语法错', async () => {
    const out = await formatCode({ code: 'const x:number=1\n', filepath: 'src/a.mts' })
    expect(out.parser).toBe('typescript')
    expect(out.formatted).toContain('const x: number = 1')
  })

  it('.cts 同样走 typescript parser', async () => {
    const out = await formatCode({ code: 'const y:string="a"\n', filepath: 'src/b.cts' })
    expect(out.parser).toBe('typescript')
    expect(out.formatted).toContain("const y: string = 'a'")
  })
})

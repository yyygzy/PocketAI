// V4-Iter-533：MCP stdio / HTTP 协议边界加固回归
//
// 外部 server 的输出不可信：JSON.parse 可能给出 null / 数字 / 数组 / 非 2.0 包。
// 旧实现 stdio 侧 `'id' in msg` 抛 TypeError 冲出 stdout data 回调，
// HTTP 侧 `msg.error` 抛 TypeError 被归类为 network 错误触发无意义重连。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'

const cpMocks = vi.hoisted(() => ({
  children: [] as Array<{
    pid: number
    stdin: { writable: boolean; write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> }
    stdout: PassThrough
    stderr: PassThrough
    kill: ReturnType<typeof vi.fn>
    emit: (event: string, ...args: unknown[]) => boolean
  }>
}))

vi.mock('node:child_process', () => ({
  spawn: () => {
    let child: any
    const stdin = {
      writable: true,
      write: vi.fn((chunk: string | Buffer) => {
        const line = String(chunk)
        try {
          const m = JSON.parse(line)
          if (m.method === 'shutdown') {
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\n')
            setTimeout(() => child.emit('exit', 0, null), 0)
          }
        } catch {
          // 非 JSON 行忽略
        }
        return true
      }),
      end: vi.fn()
    }
    child = Object.assign(new EventEmitter(), {
      pid: 4321,
      stdin,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true)
    })
    cpMocks.children.push(child)
    return child
  }
}))

const fetchMocks = vi.hoisted(() => ({
  impl: (async () => ({})) as (url: string, init: Record<string, any>) => Promise<any>
}))

vi.mock('../src/main/net/safe-fetch', () => ({
  SafeFetchError: class SafeFetchError extends Error {},
  safeFetch: (url: string, init: Record<string, any>) => fetchMocks.impl(url, init)
}))

import { StdioJsonRpcClient, McpTransportError } from '../src/main/mcp/json-rpc'
import { HttpJsonRpcClient } from '../src/main/mcp/http-transport'

function httpResponse(body: string, contentType: string): any {
  return {
    status: 200,
    headers: { 'content-type': contentType },
    body: Buffer.from(body),
    finalUrl: 'https://example.com/mcp'
  }
}

beforeEach(() => {
  cpMocks.children = []
})

describe('StdioJsonRpcClient — stdio 协议边界（V4-Iter-533）', () => {
  it('P0：非对象/非 2.0/畸形 JSON-RPC 行不抛 TypeError，按 stdout 日志处理且合法响应照常解析', async () => {
    const logs: Array<{ stream: string; line: string }> = []
    const notifications: unknown[] = []
    const c = new StdioJsonRpcClient({
      command: 'fake',
      onLog: (stream, line) => logs.push({ stream, line })
    })
    c.onNotification((n) => notifications.push(n))
    await c.spawn()
    const child = cpMocks.children[0]!
    const p = c.request('tools/list', {})

    const badLines = [
      'null',
      '42',
      '"oops"',
      '[]',
      '{"jsonrpc":"1.0","id":1,"result":{}}',
      '{"jsonrpc":"2.0","id":{},"result":{}}',
      '{"jsonrpc":"2.0","method":123}'
    ]
    for (const line of badLines) child.stdout.write(line + '\n')
    child.stdout.write('{"jsonrpc":"2.0","method":"notifications/progress","params":{"n":1}}\n')
    child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n')

    await expect(p).resolves.toEqual({ tools: [] })
    expect(notifications).toEqual([
      { jsonrpc: '2.0', method: 'notifications/progress', params: { n: 1 } }
    ])
    expect(logs.map((l) => l.line)).toEqual(badLines)
    await c.shutdown(10)
  })

  it('P2：shutdown 后即使 exit 事件未到，也不能再发请求', async () => {
    const c = new StdioJsonRpcClient({ command: 'fake' })
    await c.spawn()
    const child = cpMocks.children[0]!
    await c.shutdown(10)
    expect(c.transportClosed).toBe(true)
    await expect(c.request('tools/list')).rejects.toThrow('JSON-RPC 通道已关闭')
    // 关闭过程确实发过 shutdown 请求（shutdown 会先停 stdout reader，故不等回包）
    expect(child.stdin.write.mock.calls.some((call) => String(call[0]).includes('"shutdown"'))).toBe(true)
  })
})

describe('HttpJsonRpcClient — HTTP 响应边界（V4-Iter-533）', () => {
  it('P1：直接 JSON 与 SSE result 的畸形响应统一归 protocol，不冒充 network 触发重连', async () => {
    const badBodies = [
      'null',
      '42',
      '[]',
      '{"jsonrpc":"1.0","id":1,"result":{}}',
      '{"jsonrpc":"2.0","id":1,"error":{"code":"oops","message":"x"}}'
    ]
    for (const body of badBodies) {
      fetchMocks.impl = async () => httpResponse(body, 'application/json')
      const direct = new HttpJsonRpcClient({ url: 'https://example.com/mcp' })
      await expect(direct.request('tools/list')).rejects.toMatchObject({
        name: 'McpTransportError',
        kind: 'protocol'
      })

      fetchMocks.impl = async () =>
        httpResponse(`event: result\ndata: ${body}\n\n`, 'text/event-stream')
      const sse = new HttpJsonRpcClient({ url: 'https://example.com/mcp' })
      await expect(sse.request('tools/list')).rejects.toMatchObject({
        name: 'McpTransportError',
        kind: 'protocol'
      })
    }
  })

  it('P1：合法 error 响应仍走 McpBusinessError，正常 result 不受影响', async () => {
    fetchMocks.impl = async () =>
      httpResponse('{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"无效请求"}}', 'application/json')
    const c = new HttpJsonRpcClient({ url: 'https://example.com/mcp' })
    await expect(c.request('tools/list')).rejects.toThrow('无效请求 (code=-32600)')

    fetchMocks.impl = async () =>
      httpResponse('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', 'application/json')
    await expect(new HttpJsonRpcClient({ url: 'https://example.com/mcp' }).request('tools/list')).resolves.toEqual({
      ok: true
    })
    expect(new McpTransportError('protocol', 'x').kind).toBe('protocol')
  })
})

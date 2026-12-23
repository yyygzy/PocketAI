// V4-Iter-536：网络出站与沙箱执行链路加固回归
import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'

const E = vi.hoisted(() => ({
  openExternal: vi.fn(async () => {}),
  guards: [] as Array<(details: { url: string }, cb: (r: { cancel: boolean }) => void) => void>,
  destroyed: [] as Array<() => void>,
  fromPartitionCalls: 0
}))

vi.mock('electron', () => ({
  shell: { openExternal: E.openExternal },
  session: {
    fromPartition: () => {
      E.fromPartitionCalls += 1
      return {
        webRequest: {
          onBeforeRequest: (h: (d: { url: string }, cb: (r: { cancel: boolean }) => void) => void) => {
            E.guards.push(h)
          }
        },
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
        on: (event: string, cb: () => void) => {
          if (event === 'destroyed') E.destroyed.push(cb)
        }
      }
    }
  }
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../src/main/net/outbound-policy', () => ({
  assertOutboundHostAllowed: () => {}
}))

import {
  safeFetch,
  safeFetchResponse,
  stripCredentialHeaders
} from '../src/main/net/safe-fetch'
import { readTextLimited } from '../src/main/net/bounded-read'
import { safeFetchLike } from '../src/main/net/fetch-like'
import { denyNewWindows } from '../src/main/net/external-links'
import { ensureNetworkGuard } from '../src/main/sandbox/js-eval-runner'

const tmpDirs: string[] = []

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  E.openExternal.mockClear()
})

async function withLocalServer(
  handler: http.RequestListener,
  run: (origin: string) => Promise<void>
): Promise<void> {
  const srv = http.createServer(handler)
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as net.AddressInfo).port
  try {
    await run(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
}

describe('safeFetch 下载与流式边界（V4-Iter-536）', () => {
  it('P1：sinkFile 下载带背压且等 fd 关闭后才 resolve，紧接着读文件即完整', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-536-'))
    tmpDirs.push(dir)
    const target = path.join(dir, 'download.bin')
    const body = Buffer.from('A'.repeat(128 * 1024))
    await withLocalServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(body)
    }, async (origin) => {
      await safeFetch(`${origin}/dl`, {
        allowPrivateOrigin: origin,
        sinkFile: target,
        maxBytes: 1024 * 1024,
        timeoutMs: 5000
      })
      // 若在 'finish' 即 resolve，Windows 下这个文件读取/重命名可能撞 EPERM 或读到半截
      expect(fs.readFileSync(target).equals(body)).toBe(true)
    })
  })

  it('P1：重复 Content-Length（"100, 100"）不再因 NaN 跳过超限预检', async () => {
    await withLocalServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': '4096, 4096' })
      res.end('tiny')
    }, async (origin) => {
      // Node 的 HTTP 解析器会直接拒收畸形重复 Content-Length；即便放行也由 declaredContentLength 兜住上限
      await expect(safeFetch(`${origin}/dup`, {
        allowPrivateOrigin: origin,
        maxBytes: 100,
        timeoutMs: 3000
      })).rejects.toThrow()
    })
  })

  it('P2：safeFetchResponse 的流 cancel() 不再抛 TypeError（符合 WHATWG 契约）', async () => {
    await withLocalServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: one\n\n')
      setTimeout(() => res.end(), 50)
    }, async (origin) => {
      const res = await safeFetchResponse(`${origin}/sse`, {
        allowPrivateOrigin: origin,
        maxBytes: 1024,
        timeoutMs: 3000
      })
      await expect(res.body!.cancel()).resolves.toBeUndefined()
    })
  })

  it('P2：跨 origin 重定向剥离 x-api-key / x-goog-api-key 等私有凭据头', () => {
    const headers: Record<string, string> = {
      Authorization: 'Bearer secret',
      'x-api-key': 'sk-ant',
      'X-GOOG-API-KEY': 'AIza',
      'api-key': 'az',
      'X-Auth-Token': 'tok',
      Cookie2: '$Version=1',
      'X-Trace': 'keep'
    }
    expect(stripCredentialHeaders(headers).sort()).toEqual(
      ['Authorization', 'X-GOOG-API-KEY', 'X-Auth-Token', 'Cookie2', 'api-key', 'x-api-key'].sort()
    )
    expect(headers).toEqual({ 'X-Trace': 'keep' })
  })
})

describe('readTextLimited 有界读取（V4-Iter-536）', () => {
  it('P1：Content-Length 超限时先取消底层响应体再抛错', async () => {
    const cancel = vi.fn(async () => {})
    const res = {
      headers: new Headers({ 'content-length': '1000' }),
      body: new ReadableStream({ cancel }),
      text: vi.fn()
    } as unknown as Response
    await expect(readTextLimited(res, 100, '元数据')).rejects.toThrow('元数据超过上限')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(res.text).not.toHaveBeenCalled()
  })

  it('P1：无 body 流的 fetch 桩回退 text() 时仍按字节上限复核', async () => {
    const res = {
      headers: new Headers(),
      text: async () => 'x'.repeat(200)
    } as unknown as Response
    await expect(readTextLimited(res, 100, '回退体')).rejects.toThrow('回退体超过上限')
  })

  it('P1：重复 Content-Length 也能在流式预检阶段拦住', async () => {
    const cancel = vi.fn(async () => {})
    const res = {
      headers: new Headers({ 'content-length': '4096, 4096' }),
      body: new ReadableStream({ cancel })
    } as unknown as Response
    await expect(readTextLimited(res, 100)).rejects.toThrow('超过上限')
    expect(cancel).toHaveBeenCalledTimes(1)
  })
})

describe('safeFetchLike / 导航 / 沙箱守卫（V4-Iter-536）', () => {
  it('P2：URLSearchParams 与 TypedArray body 按标准 fetch 语义发出，不支持的类型显式拒绝', async () => {
    const seen: string[] = []
    await withLocalServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += String(chunk)
      seen.push(raw)
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok')
    }, async (origin) => {
      await expect(safeFetchLike(`${origin}/form`, {
        method: 'POST',
        body: new URLSearchParams({ a: '1', b: '2' })
      })).resolves.toBeInstanceOf(Response)
      expect(seen[0]).toBe('a=1&b=2')
      await expect(safeFetchLike(`${origin}/bytes`, {
        method: 'POST',
        body: new Uint8Array(Buffer.from('hello'))
      })).resolves.toBeInstanceOf(Response)
      expect(seen[1]).toBe('hello')
      await expect(safeFetchLike(`${origin}/bad`, {
        method: 'POST',
        body: new FormData() as unknown as BodyInit
      })).rejects.toThrow('不支持的 body 类型')
      expect(seen).toHaveLength(2)
    })
  })

  it('P2：opaque-origin 下 javascript:/同路径 不再被当成同文件导航放行', () => {
    let navigateHandler: ((e: { preventDefault: () => void }, url: string) => void) | null = null
    const preventDefault = vi.fn()
    const wc = {
      setWindowOpenHandler: () => {},
      on: (event: string, fn: (e: { preventDefault: () => void }, url: string) => void) => {
        if (event === 'will-navigate') navigateHandler = fn
      },
      getURL: () => 'file:///C:/app/index.html'
    }
    denyNewWindows(wc as unknown as Electron.WebContents)
    navigateHandler!({ preventDefault }, 'javascript:/C:/app/index.html')
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(E.openExternal).not.toHaveBeenCalled()
  })

  it('P0：沙箱 session 被销毁后重建时重新挂载禁网守卫，不让 SEC-17 静默失效', () => {
    E.guards.length = 0
    E.destroyed.length = 0
    E.fromPartitionCalls = 0
    ensureNetworkGuard()
    expect(E.fromPartitionCalls).toBe(1)
    expect(E.guards).toHaveLength(1)
    // Electron 回收内存态 partition 时触发 destroyed
    for (const cb of E.destroyed.splice(0)) cb()
    ensureNetworkGuard()
    expect(E.fromPartitionCalls).toBe(2)
    expect(E.guards).toHaveLength(2)
    let decision: { cancel: boolean } | null = null
    E.guards[1]!({ url: 'https://example.com' }, (r) => { decision = r })
    expect(decision).toEqual({ cancel: true })
  })
})

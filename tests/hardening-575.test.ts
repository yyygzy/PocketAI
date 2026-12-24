// V4-Iter-575 加固回归：
// 1) 知识库 CSV 解析未闭合引号显式报错（与 format-convert 同口径）
// 2) format-convert 非引号字段中段裸引号按字面字符收下（如 `27" 屏`）
// 3) PDF / 图片写失败清理 wx 原子占位文件，不留 0 字节/半截输出
// 4) OAuth beginAuth 并发竞态：被取代的旧流程立即关闭回环、不打开浏览器、不写失败状态
// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PDFDocument } from 'pdf-lib'

const H = vi.hoisted(() => ({
  starts: [] as Array<{ promise: Promise<void>; resolve: () => void; reject: (e: Error) => void }>,
  closed: 0,
  cancels: 0,
  opened: [] as string[],
  failures: [] as string[],
  failImageWrite: false
}))

vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof import('node:fs')>()
  const base = (actual as { default?: typeof actual }).default ?? actual
  const writeFileSync = ((...args: unknown[]) => {
    if (H.failImageWrite && typeof args[0] === 'number') throw new Error('ENOSPC')
    return (base.writeFileSync as (...a: unknown[]) => unknown)(...args)
  }) as typeof base.writeFileSync
  return { ...actual, default: { ...base, writeFileSync }, writeFileSync }
})

vi.mock('sharp', () => {
  class FakePipe {
    resize(): this { return this }
    png(): this { return this }
    toBuffer(): Promise<Buffer> { return Promise.resolve(Buffer.from('fake-image-bytes')) }
    metadata(): Promise<{ width: number; height: number; format: string }> {
      return Promise.resolve({ width: 2, height: 2, format: 'png' })
    }
  }
  const sharp = (_input: unknown): FakePipe => new FakePipe()
  return { default: sharp }
})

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
    constructor(state: string) { this.state = state }
    start(): Promise<void> {
      let resolve!: () => void
      let reject!: (e: Error) => void
      const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
      H.starts.push({ promise, resolve, reject })
      return promise
    }
    get redirectUri(): string { return 'http://127.0.0.1:43210/callback' }
    close(): void { H.closed++ }
    cancel(): void { H.cancels++ }
    waitForCode(): Promise<never> { return new Promise(() => {}) }
  }
}))

import { parseDocumentBytes } from '../src/main/knowledge/parsers/index'
import { convertFormat } from '../src/main/tools/format-convert'
import { mergePdf } from '../src/main/tools/pdf-process'
import { runImageProcess } from '../src/main/tools/image-process'
import { McpOauthService } from '../src/main/mcp/oauth/service'

const dirs: string[] = []
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-hardening-575-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  vi.restoreAllMocks()
  H.failImageWrite = false
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('知识库 CSV — 未闭合引号不再静默吞并后续行（V4-Iter-575）', () => {
  it('"a,b\\nc,d 抛 [CSV_UNTERMINATED_QUOTE]', async () => {
    await expect(
      parseDocumentBytes('broken.csv', new TextEncoder().encode('"a,b\nc,d'))
    ).rejects.toThrow(/\[CSV_UNTERMINATED_QUOTE\]/)
  })

  it('合法引号字段与跨行引号照常解析', async () => {
    const r = await parseDocumentBytes(
      'ok.csv',
      new TextEncoder().encode('name,note\n"x,y","line1\nline2"')
    )
    expect(r.text).toContain('name: x,y | note: line1\nline2')
  })
})

describe('format-convert — 非引号字段中段字面引号（V4-Iter-575）', () => {
  it('5" screen 不再误开引号状态吞并后续行', () => {
    const out = convertFormat({ from: 'csv', to: 'json', input: 'name,note\nAlice,5" screen\nBob,ok' })
    expect(JSON.parse(out.output)).toEqual([
      { name: 'Alice', note: '5" screen' },
      { name: 'Bob', note: 'ok' }
    ])
  })

  it('字段起始的未闭合引号仍被拦截（565 契约不变）', () => {
    expect(() => convertFormat({ from: 'csv', to: 'json', input: 'a,b\n"x,2' })).toThrow(
      /\[CSV_UNTERMINATED_QUOTE\]/
    )
  })
})

describe('wx 原子占位写失败不留半成品（V4-Iter-575）', () => {
  it('PDF 写盘抛 ENOSPC 时不留 0 字节输出文件', async () => {
    const dir = tempDir()
    const a = path.join(dir, 'a.pdf')
    const doc = await PDFDocument.create()
    doc.addPage([120, 120])
    fs.writeFileSync(a, Buffer.from(await doc.save()))
    const out = path.join(dir, 'out.pdf')

    vi.spyOn(fs.promises, 'open').mockResolvedValue({
      writeFile: async () => { throw new Error('ENOSPC') },
      close: async () => {}
    } as unknown as fs.promises.FileHandle)

    const r = await mergePdf({ inputs: [a], output: out })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('ENOSPC')
    expect(fs.existsSync(out)).toBe(false)
  })

  it('图片写盘抛 ENOSPC 时不留 0 字节输出文件', async () => {
    const dir = tempDir()
    const src = path.join(dir, 'in.png')
    fs.writeFileSync(src, Buffer.from('src'))
    const out = path.join(dir, 'out.png')
    H.failImageWrite = true

    await expect(runImageProcess({ input: src, operations: [{ type: 'resize', width: 10 }], output: out })).rejects.toThrow(
      /ENOSPC/
    )
    expect(fs.existsSync(out)).toBe(false)
  })
})

describe('McpOauthService.beginAuth — 并发取代旧流程（V4-Iter-575）', () => {
  const manual = {
    issuer: 'https://auth.example.com',
    authorizationEndpoint: 'https://auth.example.com/authorize',
    tokenEndpoint: 'https://auth.example.com/token',
    clientId: 'pre-registered'
  }

  it('两次并发 beginAuth 只有最新一次打开浏览器，旧回环被 close 且失败状态不写库', async () => {
    H.starts.length = 0
    H.closed = 0
    H.opened.length = 0
    H.failures.length = 0
    const svc = new McpOauthService({
      getServer: () => ({
        id: 's1',
        name: 's1',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        authMode: 'oauth'
      } as never),
      openUrl: (url) => H.opened.push(url),
      repo: {
        get: () => null,
        listViews: () => [],
        getView: () => null,
        clear: () => {},
        save: () => {},
        markNeedsReauth: () => {},
        setTokens: () => {},
        delete: () => {},
        markFailed: (...args: unknown[]) => H.failures.push(String(args[1]))
      } as never
    })
    const p1 = svc.beginAuth('s1', manual)
    // 放行 resolveConfig 的微任务，让 p1 真正进入 loopback.start()，再模拟用户重复点击
    await Promise.resolve()
    const p2 = svc.beginAuth('s1', manual)
    await Promise.resolve()
    p1.catch((e) => H.failures.push(`p1:${e.message}`))
    p2.catch((e) => H.failures.push(`p2:${e.message}`))
    expect(H.failures).toEqual([])
    expect(H.starts).toHaveLength(2)
    H.starts[0]!.resolve()
    await p1
    expect(H.closed).toBe(1)
    expect(H.opened).toHaveLength(0)
    H.starts[1]!.resolve()
    await p2
    expect(H.opened).toHaveLength(1)
    expect(H.failures).toHaveLength(0)
  })
})

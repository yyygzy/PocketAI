// 图片格式魔数嗅探：b64 与 URL 两条取图路径统一按真实字节决定扩展名
//
// 覆盖：
//  - sniffImageExt 对 PNG/JPEG/GIF/WebP 与非法数据的判定；
//  - b64 返回 JPEG 时落盘扩展名为 .jpg（不再固定 .png）；
//  - b64 非法内容直接拒绝、不落盘不写历史；
//  - URL 返回 octet-stream 但字节是 WebP → 按真实格式落 .webp；
//  - URL 伪造 image/png 但字节不是图片 → 拒绝。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const H = vi.hoisted(() => ({
  result: {} as { b64?: string; url?: string },
  fetchRes: {
    status: 200,
    headers: {} as Record<string, string>,
    body: Buffer.alloc(0)
  },
  writes: [] as { abs: string; buf: Buffer }[],
  adds: [] as unknown[],
  AdapterCtor: null as unknown as new () => { generateImages(): Promise<unknown> }
}))

const { MOCK_DATA_DIR } = vi.hoisted(() => ({
  MOCK_DATA_DIR: ['C:', 'pocketai-test-data'].join(process.platform === 'win32' ? '\\' : '/')
}))

vi.mock('node:fs', async (orig) => {
  const a = await orig<typeof import('node:fs')>()
  const base = (a as { default?: typeof a }).default ?? a
  const fsMock = { ...base, mkdirSync: () => {}, existsSync: () => false, rmSync: () => {} }
  return { ...a, default: fsMock, mkdirSync: fsMock.mkdirSync, existsSync: fsMock.existsSync, rmSync: fsMock.rmSync }
})
vi.mock('electron', () => ({
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  dialog: {}
}))
vi.mock('../src/main/portable', () => ({ DATA_DIR: MOCK_DATA_DIR }))
vi.mock('../src/main/tools/fs-tools', () => ({ assertWithinWorkspaceByRealpath: () => {} }))
vi.mock('../src/main/files/atomic-write', () => ({
  writeFileAtomicSync: (p: string, buf: Buffer) => {
    H.writes.push({ abs: String(p), buf: Buffer.from(buf) })
  }
}))
vi.mock('../src/main/providers/openai-compatible', () => {
  class Adapter {
    async generateImages(): Promise<unknown> {
      return H.result
    }
  }
  H.AdapterCtor = Adapter
  return { OpenAICompatibleAdapter: Adapter }
})
vi.mock('../src/main/providers/manager', () => ({
  providerManager: { getAdapter: () => new H.AdapterCtor(), getRecord: () => ({ name: 'P', enabled: true }) }
}))
vi.mock('../src/main/db/repositories/image.repo', () => ({
  IMAGE_HISTORY_LIMIT: 200,
  imageRepo: {
    add: (r: unknown) => {
      H.adds.push(r)
      return { id: 'img-1', ...(r as object) }
    },
    count: () => 0,
    listOldest: () => [],
    delete: () => {}
  }
}))
vi.mock('../src/main/net/safe-fetch', () => ({ safeFetch: async () => H.fetchRes }))
vi.mock('../src/main/error', () => ({ errMsg: (e: unknown) => String(e) }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { isRoutePrivacyLocalEnabled: () => false }
}))

import { runImageGenerate, sniffImageExt } from '../src/main/images/image-service'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF = Buffer.from('GIF89a-rest', 'ascii')
const WEBP = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WEBP', 'ascii'), Buffer.from('data')])

const payload = {
  requestId: 'req-sniff-1',
  providerId: 'p1',
  model: 'm',
  prompt: 'a cat',
  size: '1024x1024'
}

beforeEach(() => {
  H.result = {}
  H.fetchRes = { status: 200, headers: {}, body: Buffer.alloc(0) }
  H.writes = []
  H.adds = []
})

describe('sniffImageExt 魔数判定', () => {
  it('识别 PNG / JPEG / GIF / WebP', () => {
    expect(sniffImageExt(PNG)).toBe('.png')
    expect(sniffImageExt(JPEG)).toBe('.jpg')
    expect(sniffImageExt(GIF)).toBe('.gif')
    expect(sniffImageExt(WEBP)).toBe('.webp')
  })

  it('非图片或长度不足 → null', () => {
    expect(sniffImageExt(Buffer.from('not an image'))).toBeNull()
    expect(sniffImageExt(Buffer.alloc(0))).toBeNull()
    expect(sniffImageExt(Buffer.from([0x89, 0x50]))).toBeNull()
    expect(sniffImageExt(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('AVI ')]))).toBeNull()
  })
})

describe('runImageGenerate 按真实格式决定扩展名', () => {
  it('b64 返回 JPEG → 落盘 .jpg', async () => {
    H.result = { b64: JPEG.toString('base64') }
    const res = await runImageGenerate(payload as never)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.record.fileName).toMatch(/^images\/\d{4}-\d{2}\/[0-9a-f-]+\.jpg$/)
    expect(H.writes).toHaveLength(1)
    expect(H.writes[0]!.abs.endsWith('.jpg')).toBe(true)
    expect(H.writes[0]!.buf.equals(JPEG)).toBe(true)
  })

  it('b64 内容不是图片 → 拒绝且不落盘、不写历史', async () => {
    H.result = { b64: Buffer.from('plain text not image').toString('base64') }
    const res = await runImageGenerate(payload as never)
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.error).toContain('有效格式')
    expect(H.writes).toHaveLength(0)
    expect(H.adds).toHaveLength(0)
  })

  it('URL 响应头是 octet-stream 但字节为 WebP → 按真实格式落 .webp', async () => {
    H.result = { url: 'https://cdn.example.com/img' }
    H.fetchRes = { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: WEBP }
    const res = await runImageGenerate(payload as never)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.record.fileName).toMatch(/^images\/\d{4}-\d{2}\/[0-9a-f-]+\.webp$/)
    expect(H.writes[0]!.abs.endsWith('.webp')).toBe(true)
  })

  it('URL 伪造 image/png 但字节不是图片 → 拒绝且不落盘', async () => {
    H.result = { url: 'https://cdn.example.com/fake' }
    H.fetchRes = { status: 200, headers: { 'content-type': 'image/png' }, body: Buffer.from('<html>nope</html>') }
    const res = await runImageGenerate(payload as never)
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.error).toContain('不支持的图片类型')
    expect(H.writes).toHaveLength(0)
    expect(H.adds).toHaveLength(0)
  })
})

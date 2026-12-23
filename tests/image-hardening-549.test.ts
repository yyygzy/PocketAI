// V4-Iter-549 图片模块加固回归：
// ① b64_json 带 data URL 前缀（部分兼容网关）先剥前缀再解码（旧实现解成乱码报「不是有效格式」）；
// ② getImageFile 先 stat 判 20MB 上限再读文件（旧实现整份读进内存后才拒）；
// ③ defaultImageFileName 超长截断保留完整扩展名、不切代理对、清尾部点/空格、规避 Windows 保留名。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const H = vi.hoisted(() => ({
  result: {} as { b64?: string; url?: string },
  writes: [] as { abs: string; buf: Buffer }[],
  adds: [] as unknown[],
  stat: { size: 0 } as { size: number },
  exists: true,
  fileBuf: Buffer.alloc(0) as Buffer,
  reads: 0,
  AdapterCtor: null as unknown as new () => { generateImages(): Promise<unknown> }
}))

const { MOCK_DATA_DIR } = vi.hoisted(() => ({
  MOCK_DATA_DIR: ['C:', 'pocketai-test-data'].join(process.platform === 'win32' ? '\\' : '/')
}))

vi.mock('node:fs', async (orig) => {
  const a = await orig<typeof import('node:fs')>()
  const base = (a as { default?: typeof a }).default ?? a
  const fsMock = {
    ...base,
    mkdirSync: () => {},
    existsSync: () => H.exists,
    rmSync: () => {},
    statSync: () => H.stat,
    readFileSync: () => {
      H.reads += 1
      return H.fileBuf
    }
  }
  return {
    ...a,
    default: fsMock,
    mkdirSync: fsMock.mkdirSync,
    existsSync: fsMock.existsSync,
    rmSync: fsMock.rmSync,
    statSync: fsMock.statSync,
    readFileSync: fsMock.readFileSync
  }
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
    get: () => ({ id: 'img-1', fileName: 'images/2026-12/x.png' }),
    add: (r: unknown) => {
      H.adds.push(r)
      return { id: 'img-1', ...(r as object) }
    },
    count: () => 0,
    listOldest: () => [],
    delete: () => {}
  }
}))
vi.mock('../src/main/net/safe-fetch', () => ({ safeFetch: async () => ({ status: 200, headers: {}, body: Buffer.alloc(0) }) }))
vi.mock('../src/main/error', () => ({ errMsg: (e: unknown) => String(e) }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { isRoutePrivacyLocalEnabled: () => false }
}))

import { runImageGenerate, getImageFile } from '../src/main/images/image-service'
import { defaultImageFileName } from '../src/main/images/data-url'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
const MAX_BYTES = 20 * 1024 * 1024
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

const payload = {
  requestId: 'req-549',
  providerId: 'p1',
  model: 'm',
  prompt: 'a cat',
  size: '1024x1024' as const
}

beforeEach(() => {
  H.result = {}
  H.writes = []
  H.adds = []
  H.stat = { size: 0 }
  H.exists = true
  H.fileBuf = Buffer.alloc(0)
  H.reads = 0
})

describe('runImageGenerate — b64_json 带 data URL 前缀', () => {
  it('data:image/png;base64, 前缀被剥掉，落盘字节与原图一致、扩展名按真实字节', async () => {
    H.result = { b64: `data:image/png;base64,${PNG.toString('base64')}` }
    const r = await runImageGenerate(payload)
    expect(r.ok).toBe(true)
    expect(H.writes).toHaveLength(1)
    expect(H.writes[0]!.buf.equals(PNG)).toBe(true)
    expect(H.writes[0]!.abs.endsWith('.png')).toBe(true)
    expect(H.adds).toHaveLength(1)
  })

  it('前缀声明 jpeg 但字节是 PNG ⇒ 仍按魔数落 .png（前缀不参与格式判定）', async () => {
    H.result = { b64: `data:image/jpeg;base64,${PNG.toString('base64')}\n` }
    const r = await runImageGenerate(payload)
    expect(r.ok).toBe(true)
    expect(H.writes[0]!.abs.endsWith('.png')).toBe(true)
    expect(H.writes[0]!.buf.equals(PNG)).toBe(true)
  })
})

describe('getImageFile — 先 stat 再读', () => {
  it('文件超过 20MB ⇒ 直接拒绝且一次都不读文件内容', () => {
    H.stat = { size: MAX_BYTES + 1 }
    H.fileBuf = PNG
    const r = getImageFile('img-1')
    expect(r).toEqual({ ok: false, error: '图片超过 20MB 上限' })
    expect(H.reads).toBe(0)
  })

  it('正常大小 ⇒ 读出并生成 dataUrl', () => {
    H.stat = { size: PNG.length }
    H.fileBuf = PNG
    const r = getImageFile('img-1')
    expect(r.ok).toBe(true)
    expect(r.dataUrl).toBe(`data:image/png;base64,${PNG.toString('base64')}`)
    expect(H.reads).toBe(1)
  })
})

describe('defaultImageFileName — 截断保扩展名 / 不切代理对 / 规避保留名', () => {
  it('超长带扩展名：保留完整 .png，只截主名', () => {
    const out = defaultImageFileName(`${'a'.repeat(130)}.png`, 'png')
    expect(out).toBe(`${'a'.repeat(116)}.png`)
    expect(out.length).toBeLessThanOrEqual(120)
    expect(out.endsWith('.png')).toBe(true)
  })

  it('超长无扩展名：截主名后按 mime 补扩展名', () => {
    expect(defaultImageFileName('a'.repeat(500), 'png')).toBe(`${'a'.repeat(120)}.png`)
  })

  it('上限边界落 emoji 半对时退一位，不产生孤立代理项', () => {
    const out = defaultImageFileName(`${'a'.repeat(119)}😀tail`, 'png')
    expect(out).toBe(`${'a'.repeat(119)}.png`)
    expect(LONE_SURROGATE.test(out)).toBe(false)
  })

  it('尾部点/空格被清掉；Windows 保留设备名前置下划线', () => {
    expect(defaultImageFileName('report. ', 'png')).toBe('report.png')
    expect(defaultImageFileName('CON', 'png')).toBe('_CON.png')
    expect(defaultImageFileName('com1.jpg', 'jpg')).toBe('_com1.jpg')
  })

  it('既有清洗口径不变：防穿越、已有扩展名保留', () => {
    expect(defaultImageFileName('photo.jpg', 'jpg')).toBe('photo.jpg')
    expect(defaultImageFileName('截图', 'png')).toBe('截图.png')
    const cleaned = defaultImageFileName('../../etc/passwd?.png', 'png')
    expect(cleaned).not.toContain('..')
    expect(cleaned).not.toContain('/')
    expect(cleaned).not.toContain('\\')
    expect(cleaned.endsWith('.png')).toBe(true)
  })
})

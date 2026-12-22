// 绘图模块第一批改进（主进程侧）：
//  · 入参不合法统一返回 { ok:false }，不再向调用方抛异常；
//  · 服务商不存在 / 已禁用时直接拒绝，不调适配器（防已缓存适配器绕过禁用）；
//  · 另存为默认文件名带时间戳并按扩展名给过滤器。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const H = vi.hoisted(() => ({
  adapterCtor: null as unknown as new () => { generateImages(): Promise<unknown> },
  getAdapterCalls: 0,
  generateCalls: 0,
  resolveGenerate: null as ((v: unknown) => void) | null,
  provider: { name: 'PROBE-P', enabled: true },
  providerThrows: false,
  fileExists: true,
  copyCalls: 0,
  saveDialogOpts: null as Record<string, unknown> | null,
  saveDialogResult: { canceled: true } as { canceled: boolean; filePath?: string },
  record: { id: 'img-1', fileName: 'images/2026-12/a.png' } as { id: string; fileName: string } | null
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
    existsSync: () => H.fileExists,
    rmSync: () => {},
    copyFileSync: () => { H.copyCalls++ }
  }
  return {
    ...a,
    default: fsMock,
    mkdirSync: fsMock.mkdirSync,
    existsSync: fsMock.existsSync,
    rmSync: fsMock.rmSync,
    copyFileSync: fsMock.copyFileSync
  }
})
vi.mock('electron', () => ({
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  dialog: {
    showSaveDialog: async (_win: unknown, opts: Record<string, unknown>) => {
      H.saveDialogOpts = opts
      return H.saveDialogResult
    }
  }
}))
vi.mock('../src/main/portable', () => ({ DATA_DIR: MOCK_DATA_DIR }))
vi.mock('../src/main/tools/fs-tools', () => ({ assertWithinWorkspaceByRealpath: () => {} }))
vi.mock('../src/main/files/atomic-write', () => ({ writeFileAtomicSync: () => {} }))
vi.mock('../src/main/providers/openai-compatible', () => {
  class Adapter {
    generateImages(): Promise<unknown> {
      H.generateCalls++
      return new Promise((r) => { H.resolveGenerate = r })
    }
  }
  H.adapterCtor = Adapter
  return { OpenAICompatibleAdapter: Adapter }
})
vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: () => {
      H.getAdapterCalls++
      return new H.adapterCtor()
    },
    getRecord: () => {
      if (H.providerThrows) throw new Error('Provider 不存在: p1')
      return H.provider
    }
  }
}))
vi.mock('../src/main/db/repositories/image.repo', () => ({
  IMAGE_HISTORY_LIMIT: 200,
  imageRepo: {
    add: (r: unknown) => ({ id: 'img-1', ...(r as object) }),
    get: () => H.record,
    count: () => 0,
    listOldest: () => [],
    delete: () => {}
  }
}))
vi.mock('../src/main/net/safe-fetch', () => ({ safeFetch: async () => ({}) }))
vi.mock('../src/main/error', () => ({ errMsg: (e: unknown) => String(e) }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { isRoutePrivacyLocalEnabled: () => false }
}))

import { runImageGenerate, abortImageGenerate, saveImageAs } from '../src/main/images/image-service'

const payload = {
  requestId: 'req-batch1-1',
  providerId: 'p1',
  model: 'm',
  prompt: 'a cat',
  size: '1024x1024'
}

beforeEach(() => {
  H.getAdapterCalls = 0
  H.generateCalls = 0
  H.resolveGenerate = null
  H.provider = { name: 'PROBE-P', enabled: true }
  H.providerThrows = false
  H.fileExists = true
  H.copyCalls = 0
  H.saveDialogOpts = null
  H.saveDialogResult = { canceled: true }
  H.record = { id: 'img-1', fileName: 'images/2026-12/a.png' }
})

describe('入参不合法统一返回 { ok:false }', () => {
  it('缺 requestId ⇒ 不抛异常，返回请求参数不合法，不调适配器', async () => {
    const res = await runImageGenerate({ ...payload, requestId: '' } as never)
    expect(res.ok).toBe(false)
    expect(res.ok ? '' : res.error).toContain('请求参数不合法')
    expect(H.getAdapterCalls).toBe(0)
    expect(H.generateCalls).toBe(0)
  })

  it('prompt 超过 4000 字符 ⇒ 返回请求参数不合法，不调适配器', async () => {
    const res = await runImageGenerate({ ...payload, prompt: 'x'.repeat(4001) } as never)
    expect(res.ok).toBe(false)
    expect(res.ok ? '' : res.error).toContain('请求参数不合法')
    expect(H.getAdapterCalls).toBe(0)
  })
})

describe('服务商启用状态校验', () => {
  it('服务商已禁用 ⇒ 直接拒绝，不调适配器', async () => {
    H.provider = { name: 'PROBE-P', enabled: false }
    const res = await runImageGenerate(payload as never)
    expect(res).toEqual({ ok: false, error: '服务商已禁用: PROBE-P' })
    expect(H.getAdapterCalls).toBe(0)
    expect(H.generateCalls).toBe(0)
  })

  it('服务商不存在 ⇒ 返回服务商不存在，不调适配器', async () => {
    H.providerThrows = true
    const res = await runImageGenerate(payload as never)
    expect(res).toEqual({ ok: false, error: '服务商不存在' })
    expect(H.getAdapterCalls).toBe(0)
    expect(H.generateCalls).toBe(0)
  })

  it('反向对照：服务商启用 ⇒ 正常调适配器', async () => {
    const p = runImageGenerate(payload as never)
    expect(H.getAdapterCalls).toBe(1)
    expect(H.generateCalls).toBe(1)
    // 收尾：中止并回包，避免挂起
    abortImageGenerate(payload.requestId)
    H.resolveGenerate!({ b64: 'iVBORw0KGgo=' })
    const res = await p
    expect(res.ok).toBe(false)
  })
})

describe('另存为默认文件名与过滤器', () => {
  it('png ⇒ 默认名 pocketai-YYYYMMDD-HHmmss.png，过滤器 PNG', async () => {
    const res = await saveImageAs({} as never, 'img-1')
    expect(res.ok).toBe(true)
    expect(H.saveDialogOpts?.defaultPath).toMatch(/^pocketai-\d{8}-\d{6}\.png$/)
    expect(H.saveDialogOpts?.filters).toEqual([{ name: 'PNG', extensions: ['png'] }])
  })

  it('jpg ⇒ 扩展名保留，过滤器 JPEG', async () => {
    H.record = { id: 'img-1', fileName: 'images/2026-12/a.jpg' }
    const res = await saveImageAs({} as never, 'img-1')
    expect(res.ok).toBe(true)
    expect(H.saveDialogOpts?.defaultPath).toMatch(/^pocketai-\d{8}-\d{6}\.jpg$/)
    expect(H.saveDialogOpts?.filters).toEqual([{ name: 'JPEG', extensions: ['jpg'] }])
  })

  it('文件不存在 ⇒ 不弹对话框，返回图片文件已不存在', async () => {
    H.fileExists = false
    const res = await saveImageAs({} as never, 'img-1')
    expect(res).toEqual({ ok: false, error: '图片文件已不存在' })
    expect(H.saveDialogOpts).toBeNull()
  })
})

// 绘图模块第二批改进（主进程侧）：
//  · 已知模型只接受自身支持的尺寸，未知模型沿用全集；
//  · 用户选择的质量参数透传到适配器，未选择时不下发。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const H = vi.hoisted(() => ({
  generateCalls: 0,
  lastParams: null as Record<string, unknown> | null,
  getAdapterCalls: 0,
  provider: { name: 'PROBE-P', enabled: true }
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
    existsSync: () => true,
    rmSync: () => {}
  }
  return { ...a, default: fsMock, mkdirSync: fsMock.mkdirSync, existsSync: fsMock.existsSync, rmSync: fsMock.rmSync }
})
vi.mock('electron', () => ({
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  dialog: { showSaveDialog: async () => ({ canceled: true }) }
}))
vi.mock('../src/main/portable', () => ({ DATA_DIR: MOCK_DATA_DIR }))
vi.mock('../src/main/tools/fs-tools', () => ({ assertWithinWorkspaceByRealpath: () => {} }))
vi.mock('../src/main/files/atomic-write', () => ({ writeFileAtomicSync: () => {} }))
vi.mock('../src/main/providers/openai-compatible', () => {
  class Adapter {
    generateImages(params: Record<string, unknown>): Promise<unknown> {
      H.generateCalls++
      H.lastParams = params
      // PNG 魔数，sniffImageExt 能识别即可
      return Promise.resolve({ b64: 'iVBORw0KGgo=' })
    }
  }
  return { OpenAICompatibleAdapter: Adapter }
})
vi.mock('../src/main/providers/manager', async () => {
  // 必须复用被 mock 的同一个类，image-service 的 instanceof 才成立
  const { OpenAICompatibleAdapter } = await import('../src/main/providers/openai-compatible')
  return {
    providerManager: {
      getAdapter: () => {
        H.getAdapterCalls++
        return new OpenAICompatibleAdapter('')
      },
      getRecord: () => H.provider
    }
  }
})
vi.mock('../src/main/db/repositories/image.repo', () => ({
  IMAGE_HISTORY_LIMIT: 200,
  imageRepo: {
    add: (r: unknown) => ({ id: 'img-b2', ...(r as object) }),
    get: () => null,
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

import { runImageGenerate } from '../src/main/images/image-service'

const payload = {
  requestId: 'req-batch2-1',
  providerId: 'p1',
  model: 'gpt-image-1.5',
  prompt: 'a cat',
  size: '1024x1536'
}

beforeEach(() => {
  H.generateCalls = 0
  H.lastParams = null
  H.getAdapterCalls = 0
  H.provider = { name: 'PROBE-P', enabled: true }
})

describe('模型尺寸约束', () => {
  it('已知模型收到不支持的尺寸 ⇒ 拒绝，不调适配器', async () => {
    const res = await runImageGenerate({ ...payload, size: '1024x1792' } as never)
    expect(res.ok).toBe(false)
    expect(res.ok ? '' : res.error).toContain('不支持尺寸')
    expect(H.generateCalls).toBe(0)
  })

  it('未知模型沿用全集 ⇒ 放行旧尺寸', async () => {
    const res = await runImageGenerate({ ...payload, model: 'custom-image-v1', size: '1792x1024' } as never)
    expect(res.ok, res.ok ? '' : res.error).toBe(true)
    expect(H.generateCalls).toBe(1)
  })

  it('白名单外尺寸 ⇒ 仍被 schema 拒绝', async () => {
    const res = await runImageGenerate({ ...payload, size: '2048x2048' } as never)
    expect(res.ok).toBe(false)
    expect(res.ok ? '' : res.error).toContain('请求参数不合法')
  })
})

describe('质量参数透传', () => {
  it('显式选择 high ⇒ 下发给适配器', async () => {
    const res = await runImageGenerate({ ...payload, quality: 'high' } as never)
    expect(res.ok, res.ok ? '' : res.error).toBe(true)
    expect(H.lastParams).toMatchObject({ model: 'gpt-image-1.5', size: '1024x1536', quality: 'high' })
  })

  it('未选择 ⇒ 不下发 quality（老模型兼容）', async () => {
    const res = await runImageGenerate(payload as never)
    expect(res.ok, res.ok ? '' : res.error).toBe(true)
    // 属性值为 undefined，适配器据此不下发该字段
    expect(H.lastParams?.quality).toBeUndefined()
  })
})

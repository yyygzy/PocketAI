// image-service 中止竞态：generateImages 在飞时用户点「停止」，回包落地后
// 不得再落盘写历史。signal.aborted 只传给了 await，await 返回后必须复查。
// 通过 mock 注入可控 adapter + repo，验证 abort 后 add/write 均不发生。
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'

const H = vi.hoisted(() => ({
  addCalls: [] as unknown[],
  writeCalls: 0,
  generateCalls: 0,
  resolveGenerate: null as ((v: unknown) => void) | null,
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
  writeFileAtomicSync: () => { H.writeCalls++ }
}))
vi.mock('../src/main/providers/openai-compatible', () => {
  class Adapter {
    generateImages(): Promise<unknown> {
      H.generateCalls++
      return new Promise((r) => { H.resolveGenerate = r })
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
    add: (r: unknown) => { H.addCalls.push(r); return { id: '1', ...(r as object) } },
    count: () => 0, listOldest: () => [], delete: () => {}
  }
}))
vi.mock('../src/main/net/safe-fetch', () => ({ safeFetch: async () => ({}) }))
vi.mock('../src/main/error', () => ({ errMsg: (e: unknown) => String(e) }))
// 图像生成隐私门禁：本用例聚焦中止语义，显式关掉开关确保走正常生成路径
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { isRoutePrivacyLocalEnabled: () => false }
}))

import { runImageGenerate, abortImageGenerate } from '../src/main/images/image-service'

beforeReset()

function beforeReset() {
  H.addCalls = []
  H.writeCalls = 0
  H.generateCalls = 0
  H.resolveGenerate = null
}

const payload = {
  requestId: 'req-abort-1',
  providerId: 'p1',
  model: 'm',
  prompt: 'a cat',
  size: '1024x1024'
}

describe('runImageGenerate 中止后不落盘', () => {
  it('generateImages 在飞时中止，回包后不写历史、不落盘', async () => {
    beforeReset()
    const p = runImageGenerate(payload as never)
    // generateImages 已在 await 之前同步发起
    expect(H.generateCalls).toBe(1)

    // 用户在回包到达前点「停止」
    abortImageGenerate(payload.requestId)
    H.resolveGenerate!({ b64: 'iVBORw0KGgo=' })

    const res = await p
    expect(res).toEqual({ ok: false, aborted: true, error: '已停止' })
    expect(H.addCalls).toEqual([])
    expect(H.writeCalls).toBe(0)
  })
})

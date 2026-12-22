// 图像生成的隐私数据不出机门禁。
// 图像生成本地无替代（Ollama 无生图能力），隐私开关开启且 prompt 命中敏感信号时
// 只能阻断、不能分流或静默发云端——与知识库云端 embedding 的拒绝口径一致。
// 关键是验证「阻断时适配器根本没被调用」，而不是只看返回了错误。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const H = vi.hoisted(() => ({
  generateCalls: 0,
  privacyOn: false,
  AdapterCtor: null as unknown as new () => { generateImages(): Promise<unknown> }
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
vi.mock('../src/main/portable', () => ({ DATA_DIR: 'C:pocketai-test-data' }))
vi.mock('../src/main/tools/fs-tools', () => ({ assertWithinWorkspaceByRealpath: () => {} }))
vi.mock('../src/main/files/atomic-write', () => ({ writeFileAtomicSync: () => {} }))
vi.mock('../src/main/providers/openai-compatible', () => {
  class Adapter {
    generateImages(): Promise<unknown> {
      H.generateCalls++
      return Promise.resolve({ b64: 'cG5n' })
    }
  }
  H.AdapterCtor = Adapter
  return { OpenAICompatibleAdapter: Adapter }
})
vi.mock('../src/main/providers/manager', () => ({
  providerManager: {
    getAdapter: () => new H.AdapterCtor(),
    getRecord: () => ({ name: 'P', enabled: true })
  }
}))
vi.mock('../src/main/db/repositories/image.repo', () => ({
  IMAGE_HISTORY_LIMIT: 200,
  imageRepo: { add: () => ({}), count: () => 0, listOldest: () => [], delete: () => {} }
}))
vi.mock('../src/main/net/safe-fetch', () => ({ safeFetch: async () => ({}) }))
vi.mock('../src/main/error', () => ({ errMsg: (e: unknown) => String(e) }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { isRoutePrivacyLocalEnabled: () => H.privacyOn }
}))

import { runImageGenerate } from '../src/main/images/image-service'

beforeEach(() => {
  H.generateCalls = 0
  H.privacyOn = false
})

const payload = (prompt: string) => ({
  requestId: `req-${Math.random()}`,
  providerId: 'p1',
  model: 'm',
  prompt,
  size: '1024x1024'
})

describe('图像生成隐私门禁', () => {
  it('开关开 + 敏感 prompt：阻断，且适配器从未被调用', async () => {
    H.privacyOn = true
    const res = await runImageGenerate(payload('画一张图，收件人手机号 13812345678') as never)
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('本应被隐私门禁阻断')
    expect(res.error).toContain('隐私模式已开启')
    expect(H.generateCalls).toBe(0)
  })

  it('开关开 + 普通 prompt：放行，请求正常发出', async () => {
    H.privacyOn = true
    await runImageGenerate(payload('一只坐在窗边的猫') as never)
    expect(H.generateCalls).toBe(1)
  })

  it('开关关 + 敏感 prompt：放行（开关缺省关，不打扰既有流程）', async () => {
    H.privacyOn = false
    await runImageGenerate(payload('画一张图，收件人手机号 13812345678') as never)
    expect(H.generateCalls).toBe(1)
  })
})

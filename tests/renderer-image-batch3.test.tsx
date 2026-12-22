// 绘图模块第三批改进（渲染端）：服务商清单刷新后的选择收敛。
// 旧实现每次 loadProviders 都把选中服务商弹回第一家，且模型不跟着回退 ⇒ 下拉空白 + 模型串行；
// 现通过 resolveImageProviderSelection 保留仍启用的选择，失效才回退首个启用服务商。
// @vitest-environment jsdom
import { beforeEach, describe, it, expect } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai, pocketaiCalls } from './helpers/renderer'
import { ImageModule, resolveImageProviderSelection } from '../src/renderer/src/modules/image/ImageModule'
import { zh } from '../src/renderer/src/i18n/zh'
import type { ImageRecord, ProviderRecord } from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!

const mkProvider = (id: string, name: string, model: string, enabled = true): ProviderRecord => ({
  id,
  type: 'openai-compatible',
  name,
  baseUrl: 'https://example.invalid/v1',
  apiKeys: [],
  models: [model],
  enabled,
  createdAt: 1
})
const A = mkProvider('p-a', 'PROBE-A', 'model-a')
const B = mkProvider('p-b', 'PROBE-B', 'model-b')

const record: ImageRecord = {
  id: 'img-b3',
  prompt: 'a cat',
  model: 'model-a',
  providerId: A.id,
  providerName: A.name,
  size: '1024x1024',
  fileName: 'images/2026-12/img-b3.png',
  bytes: 2048,
  createdAt: 1760000000000
}

function stubAll(list: ProviderRecord[]) {
  stubPocketai({
    listProviders: () => list,
    listImages: () => [],
    abortImage: () => ({ ok: true }),
    getImageFile: () => ({ ok: true, dataUrl: 'data:image/png;base64,PROBE' }),
    generateImage: () => ({ ok: true, record, durationMs: 10 })
  })
}

beforeEach(() => {
  Element.prototype.scrollTo = () => {}
})

describe('resolveImageProviderSelection — 清单刷新选择收敛', () => {
  it('首次进入（curId 为空）⇒ 选首个启用服务商', () => {
    const r = resolveImageProviderSelection([A, B], '')
    expect(r.providerId).toBe(A.id)
    expect(r.currentStillEnabled).toBe(false)
    expect(r.next?.id).toBe(A.id)
  })

  it('当前服务商仍启用 ⇒ 保留选择，不弹回第一家', () => {
    const r = resolveImageProviderSelection([A, B], B.id)
    expect(r.providerId).toBe(B.id)
    expect(r.currentStillEnabled).toBe(true)
    expect(r.next?.id).toBe(B.id)
  })

  it('当前服务商被禁用/移除 ⇒ 回退首个启用服务商并重置模型', () => {
    const disabledB = mkProvider('p-b', 'PROBE-B', 'model-b', false)
    expect(resolveImageProviderSelection([A, disabledB], B.id).next?.id).toBe(A.id)
    expect(resolveImageProviderSelection([A], B.id)).toMatchObject({
      providerId: A.id,
      currentStillEnabled: false
    })
  })

  it('没有启用服务商 ⇒ 清空选择', () => {
    const r = resolveImageProviderSelection([mkProvider('p-a', 'A', 'm', false)], A.id)
    expect(r.providerId).toBe('')
    expect(r.next).toBeUndefined()
  })
})

describe('渲染端初始加载', () => {
  it('选中首个启用服务商并回填其首个启用模型，生成载荷正确', async () => {
    stubAll([A, B])
    mountWithProviders(<ImageModule />)
    await screen.findByText('PROBE-A')
    expect((screen.getByPlaceholderText(L('image.modelPlaceholder')) as HTMLInputElement).value).toBe('model-a')

    fireEvent.change(screen.getByPlaceholderText(L('image.promptPlaceholder')), { target: { value: 'a cat' } })
    fireEvent.click(screen.getByRole('button', { name: /生成$/ }))
    await waitFor(() => {
      const call = pocketaiCalls().find((c) => c.fn === 'generateImage')
      expect(call).toBeDefined()
      expect(call!.args[0]).toMatchObject({ providerId: A.id, model: 'model-a' })
    })
  })
})

// 绘图模块第二批改进（渲染层行为）：
//  · 已知模型只列出其支持的尺寸；
//  · 显式选择的质量随生成请求透传。
// @vitest-environment jsdom
import { beforeEach, describe, it, expect } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai, pocketaiCalls } from './helpers/renderer'
import { ImageModule } from '../src/renderer/src/modules/image/ImageModule'
import { zh } from '../src/renderer/src/i18n/zh'
import type { ImageRecord, ProviderRecord } from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!

const PROVIDER: ProviderRecord = {
  id: 'p-img',
  type: 'openai-compatible',
  name: 'PROBE-PROVIDER',
  baseUrl: 'https://example.invalid/v1',
  apiKeys: [],
  models: ['gpt-image-1.5'],
  enabled: true,
  createdAt: 1
}

const record: ImageRecord = {
  id: 'img-b2',
  prompt: 'a cat',
  model: 'gpt-image-1.5',
  providerId: PROVIDER.id,
  providerName: PROVIDER.name,
  size: '1024x1024',
  fileName: 'images/2026-12/img-b2.png',
  bytes: 2048,
  createdAt: 1760000000000
}

beforeEach(() => {
  Element.prototype.scrollTo = () => {}
  stubPocketai({
    listProviders: () => [PROVIDER],
    listImages: () => [],
    abortImage: () => ({ ok: true }),
    getImageFile: () => ({ ok: true, dataUrl: 'data:image/png;base64,PROBE' }),
    generateImage: () => ({ ok: true, record, durationMs: 10 })
  })
  mountWithProviders(<ImageModule />)
})

describe('按模型过滤尺寸', () => {
  it('gpt-image-1.5 ⇒ 尺寸下拉不含其不支持的 1024x1792', async () => {
    fireEvent.click(await screen.findByTitle(L('image.sizeHint')))
    const options = await screen.findAllByRole('option')
    const labels = options.map((o) => o.textContent ?? '')
    expect(labels).toContain('1024x1536')
    expect(labels).not.toContain('1024x1792')
  })
})

describe('质量参数透传', () => {
  it('选择 high ⇒ generateImage 的载荷带 quality: high', async () => {
    fireEvent.change(await screen.findByPlaceholderText(L('image.promptPlaceholder')), {
      target: { value: 'a cat' }
    })
    fireEvent.click(screen.getByTitle(L('image.qualityHint')))
    fireEvent.click(await screen.findByText('high'))
    fireEvent.click(screen.getByRole('button', { name: /生成$/ }))
    await waitFor(() => {
      const call = pocketaiCalls().find((c) => c.fn === 'generateImage')
      expect(call).toBeDefined()
      expect(call!.args[0]).toMatchObject({ quality: 'high', size: '1024x1024' })
    })
  })
})

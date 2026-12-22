// 绘图模块第一批改进（渲染层行为）：
//  · 删除失败提示「删除失败」而不是「生成失败」；
//  · 预览弹窗另存为 / 打开位置 / 外部打开 reject 时收口成提示，不再成为未处理拒绝；
//  · 重新生成时原服务商已禁用/不存在 ⇒ 回退到首个启用服务商并提示，不把失效 provider 回填。
// @vitest-environment jsdom
import { beforeEach, describe, it, expect } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai, pocketaiCalls } from './helpers/renderer'
import { ImageModule } from '../src/renderer/src/modules/image/ImageModule'
import { zh } from '../src/renderer/src/i18n/zh'
import type { ImageListItem, ImageRecord, ProviderRecord } from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!
/** 行内瞬时提示（flash）没有 role=alert，按它的样式类取文本 */
const notices = (): string[] =>
  Array.from(document.querySelectorAll('span[class*="bg-[var(--color-danger-bg)]"], span[class*="bg-[var(--color-success-bg)]"]'))
    .map((e) => (e.textContent ?? '').trim())

const PROVIDER: ProviderRecord = {
  id: 'p-img',
  type: 'openai-compatible',
  name: 'PROBE-PROVIDER',
  baseUrl: 'https://example.invalid/v1',
  apiKeys: [],
  models: ['PROBE-MODEL'],
  enabled: true,
  createdAt: 1
}

const record = (over: Partial<ImageRecord> = {}): ImageRecord => ({
  id: 'img-1',
  prompt: 'PROBE-PROMPT',
  model: 'PROBE-MODEL',
  providerId: PROVIDER.id,
  providerName: PROVIDER.name,
  size: '1024x1024',
  fileName: 'images/2026-10/img-1.png',
  bytes: 2048,
  createdAt: 1760000000000,
  ...over
})
const item = (over: Partial<ImageRecord> = {}): ImageListItem => ({ ...record(over), thumbDataUrl: null })

const baseStubs = (over: Record<string, (...a: unknown[]) => unknown> = {}): Record<string, (...a: unknown[]) => unknown> => ({
  listProviders: () => [PROVIDER],
  listImages: () => [],
  abortImage: () => ({ ok: true }),
  ...over
})

/** 打开预览弹窗（图已读到，避免被加载态挡住按钮） */
const openPreview = async (over: Record<string, (...a: unknown[]) => unknown> = {}): Promise<void> => {
  stubPocketai(baseStubs({
    listImages: () => [item()],
    getImageFile: () => ({ ok: true, dataUrl: 'data:image/png;base64,PROBE' }),
    ...over
  }))
  mountWithProviders(<ImageModule />)
  fireEvent.click(await screen.findByTitle('PROBE-PROMPT'))
  await screen.findByRole('button', { name: new RegExp(L('image.saveAs')) })
}

beforeEach(() => {
  // jsdom 没有 Element.scrollTo，重新生成会滚回顶部
  Element.prototype.scrollTo = () => {}
})

describe('删除失败文案', () => {
  it('deleteImage 抛错 ⇒ 提示「删除失败」，不出现「生成失败」', async () => {
    await openPreview({
      deleteImage: () => { throw new Error('DELETE_BOOM') }
    })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(L('common.delete')) }))
    fireEvent.click(await screen.findByRole('button', { name: L('common.confirm') }))
    await waitFor(() =>
      expect(notices().some((a) => a.includes(L('image.deleteFailed')) && a.includes('DELETE_BOOM'))).toBe(true)
    )
    expect(notices().some((a) => a.includes(L('image.generateFailed')))).toBe(false)
  })
})

describe('预览弹窗三个异步按钮 reject 收口', () => {
  it('saveImageAs reject ⇒ 提示保存失败', async () => {
    await openPreview({ saveImageAs: () => Promise.reject(new Error('SAVE_BOOM')) })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(L('image.saveAs')) }))
    await waitFor(() =>
      expect(notices().some((a) => a.includes(L('image.saveFailed')) && a.includes('SAVE_BOOM'))).toBe(true)
    )
    expect(notices().some((a) => a.includes(L('image.generateFailed')))).toBe(false)
  })

  it('openFileLocation reject ⇒ 提示操作失败', async () => {
    await openPreview({ openFileLocation: () => Promise.reject(new Error('LOC_BOOM')) })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(L('image.openLocation')) }))
    await waitFor(() =>
      expect(notices()).toContain(L('common.opFailed').replace('{msg}', 'LOC_BOOM'))
    )
  })

  it('openFileExternal reject ⇒ 提示操作失败', async () => {
    await openPreview({ openFileExternal: () => Promise.reject(new Error('EXT_BOOM')) })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(L('image.openExternal')) }))
    await waitFor(() =>
      expect(notices()).toContain(L('common.opFailed').replace('{msg}', 'EXT_BOOM'))
    )
  })
})

describe('重新生成的服务商回退', () => {
  it('原服务商已禁用 ⇒ 回退到首个启用服务商并提示，生成走新服务商', async () => {
    const OLD: ProviderRecord = { ...PROVIDER, id: 'p-old', name: 'PROBE-OLD', enabled: false }
    const NEW: ProviderRecord = { ...PROVIDER, id: 'p-new', name: 'PROBE-NEW', models: ['NEW-MODEL'] }
    await openPreview({
      listProviders: () => [OLD, NEW],
      listImages: () => [item({ providerId: 'p-old', model: 'OLD-MODEL' })],
      generateImage: () => ({
        ok: true,
        record: record({ id: 'img-2', providerId: 'p-new', model: 'NEW-MODEL' }),
        durationMs: 10
      })
    })
    await waitFor(() =>
      expect((screen.getByPlaceholderText(L('image.modelPlaceholder')) as HTMLInputElement).value).toBe('NEW-MODEL')
    )
    fireEvent.click(screen.getByRole('button', { name: new RegExp(L('image.regenerate')) }))
    await waitFor(() =>
      expect(notices().some((a) => a.includes(L('image.providerUnavailable')))).toBe(true)
    )
    expect((screen.getByPlaceholderText(L('image.modelPlaceholder')) as HTMLInputElement).value).toBe('NEW-MODEL')
    fireEvent.click(screen.getByRole('button', { name: /生成$/ }))
    await waitFor(() => {
      const call = pocketaiCalls().find((c) => c.fn === 'generateImage')
      expect(call).toBeDefined()
      expect((call!.args[0] as { providerId: string }).providerId).toBe('p-new')
    })
  })
})

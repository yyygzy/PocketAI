// 本地模型自动保护：在库表单里为 HyDE / Multi-Query / 重排选中本地服务商时先弹确认，
// 取消则保持原选择（避免本地小模型拖慢每次检索、重排质量反降），确认后才生效并显示提示。
// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest'
import { screen, fireEvent, waitFor, within } from '@testing-library/react'
import { stubPocketai, mountWithProviders } from './helpers/renderer'
import { KbForm } from '../src/renderer/src/modules/knowledge/KnowledgeModule'
import { zh } from '../src/renderer/src/i18n/zh'
import type { KnowledgeBase, ProviderRecord } from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!

const providers: ProviderRecord[] = [
  {
    id: 'p-remote',
    type: 'openai-compatible',
    name: '远程模型',
    baseUrl: 'https://api.example.com/v1',
    apiKeys: ['k'],
    models: [],
    enabled: true,
    createdAt: 0
  },
  {
    id: 'p-local',
    type: 'ollama',
    name: '本地 Ollama',
    baseUrl: 'http://localhost:11434/v1',
    apiKeys: [],
    models: ['qwen2.5:3b'],
    enabled: true,
    createdAt: 0
  }
]

const kb = (): KnowledgeBase =>
  ({
    id: 'k1',
    name: '测试库',
    description: '',
    embeddingProviderId: 'p-remote',
    embeddingModel: 'm1',
    embeddingDim: 3,
    chunkSize: 800,
    chunkOverlap: 200,
    topK: 20,
    topN: 5,
    minScore: 0,
    rerankProviderId: null,
    rerankModel: null,
    hydeProviderId: null,
    hydeModel: null,
    multiQueryProviderId: null,
    multiQueryModel: null,
    ocrProviderId: null,
    ocrModel: null,
    documentCount: 1,
    chunkCount: 0,
    createdAt: 0
  }) as unknown as KnowledgeBase

// listProviders 是 KbForm 挂载即读的唯一通道；其余通道一旦被调到直接抛错
beforeEach(() => {
  stubPocketai({ listProviders: () => providers })
})

const mountForm = (): void => {
  mountWithProviders(<KbForm kb={kb()} onSaved={() => {}} onCancel={() => {}} />)
}

/** 重排服务商下拉（embedding 服务商是第 0 个，重排是第 1 个；其余下拉此时未挂载） */
const openRerankProvider = (): void => {
  fireEvent.click(screen.getAllByRole('combobox')[1]!)
}

describe('KbForm 本地模型选择保护', () => {
  it('选中本地模型先弹确认；取消则保持未启用、不显示提示', async () => {
    mountForm()
    openRerankProvider()
    await waitFor(() => expect(screen.getByRole('option', { name: '本地 Ollama' })).toBeTruthy())
    fireEvent.click(screen.getByRole('option', { name: '本地 Ollama' }))

    // 弹窗出现且点明是本地模型、带出服务商名
    const confirmMsg = L('kb.localLlmConfirm').replace('{name}', '本地 Ollama')
    const msgEl = await screen.findByText(confirmMsg)
    const dlg = within(msgEl.closest('.fixed') as HTMLElement)

    fireEvent.click(dlg.getByRole('button', { name: L('common.cancel') }))
    await waitFor(() => expect(screen.queryByText(confirmMsg)).toBeNull())
    expect(screen.getAllByRole('combobox')[1]!.textContent).toContain(L('kb.rerankDisabled'))
    expect(screen.queryByText(L('kb.localLlmHint'))).toBeNull()
  })

  it('确认后才启用本地模型，并显示本地模型提示', async () => {
    mountForm()
    openRerankProvider()
    await waitFor(() => expect(screen.getByRole('option', { name: '本地 Ollama' })).toBeTruthy())
    fireEvent.click(screen.getByRole('option', { name: '本地 Ollama' }))

    const confirmMsg = L('kb.localLlmConfirm').replace('{name}', '本地 Ollama')
    const msgEl = await screen.findByText(confirmMsg)
    fireEvent.click(within(msgEl.closest('.fixed') as HTMLElement).getByRole('button', { name: L('common.confirm') }))
    await waitFor(() => expect(screen.getAllByRole('combobox')[1]!.textContent).toContain('本地 Ollama'))
    expect(screen.getByText(L('kb.localLlmHint'))).toBeTruthy()
  })

  it('选远程服务商不弹确认，直接生效', async () => {
    mountForm()
    openRerankProvider()
    await waitFor(() => expect(screen.getByRole('option', { name: '远程模型' })).toBeTruthy())
    fireEvent.click(screen.getByRole('option', { name: '远程模型' }))

    await waitFor(() => expect(screen.getAllByRole('combobox')[1]!.textContent).toContain('远程模型'))
    expect(screen.queryByText(L('kb.localLlmConfirm').replace('{name}', '远程模型'))).toBeNull()
    expect(screen.queryByText(L('kb.localLlmHint'))).toBeNull()
  })
})

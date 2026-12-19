// 路线④深化：隐私开关下，知识库表单要把「云端 embedding 会被拒绝」说在前面。
// 判据不取"日志里有"，取屏上有/没有这颗提示：云端嵌入 + 开关开启 ⇒ 有；内置本地嵌入 ⇒ 没有。
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { screen, act } from '@testing-library/react'
import { stubPocketai, mountWithProviders } from './helpers/renderer'
import { KbForm } from '../src/renderer/src/modules/knowledge/KnowledgeModule'
import { BUILTIN_EMBED_MODEL, BUILTIN_EMBED_PROVIDER_ID } from '../src/shared/types'
import type { KnowledgeBase, ProviderRecord } from '../src/shared/types'
import { zh } from '../src/renderer/src/i18n/zh'

const T = (key: string): string => (zh as unknown as Record<string, string>)[key]!

const providers: ProviderRecord[] = [
  {
    id: 'p-cloud',
    type: 'openai-compatible',
    name: '云端服务商',
    baseUrl: 'https://api.example.com/v1',
    apiKeys: ['k'],
    models: ['text-embedding-3-small'],
    enabled: true,
    createdAt: 0
  }
]

const kb = (embeddingProviderId: string): KnowledgeBase =>
  ({
    id: 'k1',
    name: '测试库',
    description: '',
    embeddingProviderId,
    embeddingModel: embeddingProviderId === BUILTIN_EMBED_PROVIDER_ID ? BUILTIN_EMBED_MODEL : 'm1',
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

/** 挂载表单并冲掉「隐私开关」那次异步读取 */
const mountForm = async (privacyLocalEnabled: boolean, embeddingProviderId: string): Promise<void> => {
  stubPocketai({
    listProviders: () => providers,
    getUsageBudget: () => ({ routePrivacyLocalEnabled: privacyLocalEnabled })
  })
  mountWithProviders(
    <KbForm kb={kb(embeddingProviderId)} onSaved={() => {}} onCancel={() => {}} />
  )
  await act(async () => {})
}

describe('知识库表单：隐私开关下云端 embedding 的提示', () => {
  it('开关开启 + 云端 embedding ⇒ 显示「会被拒绝」提示', async () => {
    await mountForm(true, 'p-cloud')
    const hint = await screen.findByTestId('kb-privacy-embedding-hint')
    expect(hint.textContent).toContain(T('kb.privacyEmbeddingHint').slice(0, 10))
  })

  it('开关开启 + 内置本地 embedding ⇒ 不显示提示（本地本来就出不了机）', async () => {
    await mountForm(true, BUILTIN_EMBED_PROVIDER_ID)
    expect(screen.queryByTestId('kb-privacy-embedding-hint')).toBeNull()
  })

  it('开关关闭 + 云端 embedding ⇒ 行为不变，不显示提示', async () => {
    await mountForm(false, 'p-cloud')
    expect(screen.queryByTestId('kb-privacy-embedding-hint')).toBeNull()
  })
})

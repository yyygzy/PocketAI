// @vitest-environment jsdom
// Ollama 面板 Jev 决策区真挂载：空文本拦截、成功渲染三种题型、失败上屏（IPC 不许静默）。
import { describe, it, expect, beforeAll } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai, calledFns, pocketaiCalls } from './helpers/renderer'
import { OllamaPanel } from '../src/renderer/src/components/OllamaPanel'
import { zh } from '../src/renderer/src/i18n/zh'
import type { ModelRecommendation, OllamaRuntimeStatus } from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!

const status: OllamaRuntimeStatus = {
  platformSupported: true,
  installed: true,
  liveness: 'up',
  source: 'portable',
  version: '0.40.17',
  installDir: 'runtime/ollama-win32-x64',
  modelsDir: 'data/ollama-models',
  downloadUrl: null,
  downloadBytes: null,
  models: ['nimble']
}

const baseStubs = (systemOne: () => unknown) => ({
  getOllamaStatus: () => status,
  getOllamaMirror: () => ({ ok: true, mirror: '' }),
  recommendModels: () => ({ ok: true, data: null }),
  onOllamaInstallEvent: () => () => {},
  onOllamaPullEvent: () => () => {},
  runOllamaSystemOne: systemOne
})

const okData = {
  model: 'nimble',
  answers: {
    team: { type: 'choice', choice: 'billing', confidence: 0.92 },
    refund: { type: 'noul', noul: 0.99 },
    urgency: { type: 'score', score: 0.8 }
  },
  usage: { input_tokens: 10, output_tokens: 4 }
}

// K6：推荐里混一条 tag='embedding' 的向量模型，真挂载后必须被单独挑出来、不进对话推荐组。
const recWithEmbedding: ModelRecommendation = {
  tier: 'mainstream',
  summary: 'nv_mainstream',
  summaryParams: { gpu: 'RTX 3060', vram: 12 },
  localPicks: [
    { id: 'qwen2.5:7b', tag: 'primary', reason: 'qwen7b_speed_daily', installed: false },
    { id: 'bge-m3:latest', tag: 'embedding', reason: 'bge_m3_kb', installed: false },
    { id: 'llama3.1:8b', tag: 'alternate', reason: 'llama31_8b_english', installed: false }
  ],
  onlineHint: 'general',
  ollamaLiveness: 'up',
  installedModels: [],
  warnings: []
}

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {}
})

describe('Ollama 面板 Jev 决策区', () => {
  it('未填文本就运行 → 本地拦截，不发 IPC', async () => {
    stubPocketai(baseStubs(() => ({ ok: true, data: okData })) as never)
    mountWithProviders(<OllamaPanel />)
    await waitFor(() => expect(screen.queryByTestId('ollama-decision-run')).not.toBeNull())
    fireEvent.click(screen.getByTestId('ollama-decision-run'))
    await waitFor(() => expect(screen.getByText(new RegExp(L('ollama.decisionStateRequired')))).not.toBeNull())
    expect(calledFns().filter((f) => f === 'runOllamaSystemOne')).toHaveLength(0)
  })

  it('成功 → 三种题型与 usage 上屏，请求带工单文本与三种题目要求', async () => {
    stubPocketai(baseStubs(() => ({ ok: true, data: okData })) as never)
    mountWithProviders(<OllamaPanel />)
    await waitFor(() => expect(screen.queryByTestId('ollama-decision-state')).not.toBeNull())
    fireEvent.change(screen.getByTestId('ollama-decision-state'), { target: { value: 'charged twice' } })
    fireEvent.click(screen.getByTestId('ollama-decision-run'))
    await waitFor(() => expect(screen.queryByTestId('ollama-decision-result')).not.toBeNull())
    expect(screen.getByTestId('ollama-decision-result').textContent).toContain('billing')
    expect(screen.getByTestId('ollama-decision-result').textContent).toContain('10 / 4')
    const call = pocketaiCalls().find((c) => c.fn === 'runOllamaSystemOne')
    expect(call).toBeDefined()
    const req = call!.args[0] as { model: string; state: Record<string, string>; questions: Record<string, { type: string }> }
    expect(req.model).toBe('tev1:0.8b')
    expect(req.state.ticket).toBe('charged twice')
    expect(Object.values(req.questions).map((q) => q.type).sort()).toEqual(['choice', 'noul', 'score'])
  })

  it('IPC 返回 {ok:false} → 错误上屏，不谎报有结果', async () => {
    stubPocketai(baseStubs(() => ({ ok: false, error: 'model "nimble" not found' })) as never)
    mountWithProviders(<OllamaPanel />)
    await waitFor(() => expect(screen.queryByTestId('ollama-decision-state')).not.toBeNull())
    fireEvent.change(screen.getByTestId('ollama-decision-state'), { target: { value: 'x' } })
    fireEvent.click(screen.getByTestId('ollama-decision-run'))
    await waitFor(() => expect(screen.getByText(/model "nimble" not found/)).not.toBeNull())
    expect(screen.queryByTestId('ollama-decision-result')).toBeNull()
  })

  it('Jev 开关写入返回 {ok:false} → 复选框回滚到原值，不能让 UI 与服务端分裂', async () => {
    stubPocketai({
      ...baseStubs(() => ({ ok: true, data: okData })),
      getJevReviewPrefs: () => ({ enabled: false, model: 'tev1:0.8b', threshold: 0.7 }),
      setJevReviewPrefs: () => ({ ok: false, error: '写入失败' })
    } as never)
    mountWithProviders(<OllamaPanel />)
    const box = await screen.findByTestId('ollama-jev-review-toggle') as HTMLInputElement
    expect(box.checked).toBe(false)

    fireEvent.click(box)
    await screen.findByText(/写入失败/)
    expect(box.checked, '服务端没开成功，乐观勾选必须还原').toBe(false)
  })

  it('K6 推荐挑选：embedding 码模型单独渲染，不混进对话推荐组（改回中文字面必须变红）', async () => {
    stubPocketai({
      ...baseStubs(() => ({ ok: true, data: okData })),
      recommendModels: () => ({ ok: true, data: recWithEmbedding })
    } as never)
    mountWithProviders(<OllamaPanel />)

    // findBy* 自带到货等待，不新增 await waitFor 门（§364）
    const chatPicks = await screen.findAllByTestId('ollama-chat-pick')
    const embedPick = await screen.findByTestId('ollama-embed-pick')

    expect(chatPicks, '对话组只收 primary/alternate 两条，embedding 不许混进来').toHaveLength(2)
    const chatText = chatPicks.map((b) => b.textContent).join(' ')
    expect(chatText).toContain('qwen2.5:7b')
    expect(chatText).toContain('llama3.1:8b')
    expect(chatText, 'tag=embedding 的模型不能出现在对话推荐按钮里').not.toContain('bge-m3')
    expect(embedPick.textContent, 'embedding 模型单独出现在虚线按钮上').toContain('bge-m3')
    expect(embedPick.className, '单独那条必须是虚线边框，和对话组视觉分开').toContain('border-dashed')
  })
})

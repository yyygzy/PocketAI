// @vitest-environment jsdom
// 用量明细弹窗：会话/助手两个维度共用一台弹窗，快速切换时迟到响应不能覆盖新选择。
// 这里用可控 Promise 真挂载复现「A 未回 → 切到 B → B 先回 → A 迟到」的时序，
// 断言明细停留在 B；源码里若去掉请求序号守卫，这条用例会红。
import { describe, it, expect } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { UsagePanel } from '../src/renderer/src/modules/settings/UsagePanel'
import { zh } from '../src/renderer/src/i18n/zh'
import type { UsageDetailItem, UsageDetailResult, UsageSummary } from '../src/shared/types'

const ZH = zh as unknown as Record<string, string>
const L = (key: string): string => ZH[key]!

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

const summary = (): UsageSummary => ({
  days: 30,
  totals: { requests: 2, promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 0, cost: 0 },
  daily: [],
  byProvider: [],
  byModel: [],
  sideCalls: []
})

const detailItem = (model: string): UsageDetailItem => ({
  createdAt: Date.now(),
  kind: 'chat',
  messageId: `m-${model}`,
  conversationId: 'conv-A',
  conversationTitle: '会话',
  assistantId: null,
  assistantName: null,
  provider: 'p',
  model,
  promptTokens: 1,
  completionTokens: 1,
  cachedTokens: 0,
  totalTokens: 2,
  cost: 0
})

const result = (model: string): UsageDetailResult => ({ items: [detailItem(model)], truncated: false })

async function mountAndWait(): Promise<void> {
  await waitFor(() => expect(screen.getAllByTitle(L('usage.viewDetail')).length).toBe(2))
}

describe('用量明细弹窗：迟到响应不覆盖新选择', () => {
  it('A 未回就切到 B，B 先回、A 迟到 → 明细停留在 B', async () => {
    const a = deferred<UsageDetailResult>()
    const b = deferred<UsageDetailResult>()
    stubPocketai({
      getUsageSummary: () => summary(),
      getUsageConversations: () => [
        { conversationId: 'conv-A', title: '会话A', requests: 1, totalTokens: 10, cost: 0, lastUsedAt: 2 },
        { conversationId: 'conv-B', title: '会话B', requests: 1, totalTokens: 10, cost: 0, lastUsedAt: 1 }
      ],
      getUsageAssistants: () => [],
      getUsagePricing: () => ({ currency: 'CNY', prices: {} }),
      getUsageBudget: () => ({ daily: null, monthly: null, hardBlock: false, warnEnabled: true, todayCost: 0, monthCost: 0 }),
      getUsageDetail: (_days, _limit, convId) => convId === 'conv-A' ? a.promise : b.promise
    })
    mountWithProviders(<UsagePanel />)
    await mountAndWait()

    const buttons = screen.getAllByTitle(L('usage.viewDetail'))
    await act(async () => { fireEvent.click(buttons[0]!) }) // A：序号 1
    await act(async () => { fireEvent.click(buttons[1]!) }) // B：序号 2
    // B 先回，A 后回（迟到）——守卫必须丢弃 A
    await act(async () => { b.resolve(result('MODEL-B')) })
    await act(async () => { a.resolve(result('MODEL-A')) })

    expect(screen.getByText('MODEL-B')).toBeTruthy()
    expect(screen.queryByText('MODEL-A')).toBeNull()
  })

  it('关闭弹窗后重开同一会话，旧回包不覆盖新回包', async () => {
    const first = deferred<UsageDetailResult>()
    const second = deferred<UsageDetailResult>()
    let call = 0
    stubPocketai({
      getUsageSummary: () => summary(),
      getUsageConversations: () => [
        { conversationId: 'conv-A', title: '会话A', requests: 1, totalTokens: 10, cost: 0, lastUsedAt: 2 },
        { conversationId: 'conv-B', title: '会话B', requests: 1, totalTokens: 10, cost: 0, lastUsedAt: 1 }
      ],
      getUsageAssistants: () => [],
      getUsagePricing: () => ({ currency: 'CNY', prices: {} }),
      getUsageBudget: () => ({ daily: null, monthly: null, hardBlock: false, warnEnabled: true, todayCost: 0, monthCost: 0 }),
      getUsageDetail: () => (++call === 1 ? first.promise : second.promise)
    })
    mountWithProviders(<UsagePanel />)
    await mountAndWait()

    const buttons = screen.getAllByTitle(L('usage.viewDetail'))
    await act(async () => { fireEvent.click(buttons[0]!) }) // 第 1 次打开：序号 1
    await act(async () => { fireEvent.click(screen.getByTitle(L('common.close'))) }) // 关闭：序号 2
    await act(async () => { fireEvent.click(screen.getAllByTitle(L('usage.viewDetail'))[0]!) }) // 重开：序号 3
    await act(async () => { first.resolve(result('MODEL-OLD')) }) // 旧回包迟到
    await act(async () => { second.resolve(result('MODEL-NEW')) })

    expect(screen.getByText('MODEL-NEW')).toBeTruthy()
    expect(screen.queryByText('MODEL-OLD')).toBeNull()
  })
})

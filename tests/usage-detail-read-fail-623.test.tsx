// @vitest-environment jsdom
// V4-Iter-623：用量明细的两条失败面不许演成别的脸
//
// ① 明细弹窗：读失败原先只有一条会消失的 toast，弹窗停在「暂无明细」＝把"读不到"演成"没有记录"。
//    现在原因常驻＋重试键（重发同一发，成功即上屏）。信封与 reject 两条到货的路都要有出口。
// ② 导出 CSV：getUsageDetail 的 {ok:false} 信封不判就解构 ⇒ items.length 抛 TypeError，
//    catch 把主进程原因翻成「Cannot read properties…」的内部细节。
//
// 节奏用「flush＋同步断言」（findBy 套进 act 会死等，见 623 批注）。
import { describe, it, expect } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { mountWithProviders, stubPocketai, pocketaiCalls } from './helpers/renderer'
import { UsagePanel } from '../src/renderer/src/modules/settings/UsagePanel'
import { zh } from '../src/renderer/src/i18n/zh'
import type { UsageDetailItem, UsageSummary } from '../src/shared/types'

const ZH = zh as unknown as Record<string, string>
const L = (k: string): string => ZH[k]!

const summary = (): UsageSummary => ({
  days: 30,
  totals: { requests: 2, promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 0, cost: 0 },
  daily: [],
  byProvider: [],
  byModel: [],
  sideCalls: []
})

const detailItem: UsageDetailItem = {
  createdAt: Date.now(),
  kind: 'chat',
  messageId: 'm-1',
  conversationId: 'conv-A',
  conversationTitle: '会话A',
  assistantId: null,
  assistantName: null,
  provider: 'p',
  model: 'MODEL-OK',
  promptTokens: 1,
  completionTokens: 1,
  cachedTokens: 0,
  totalTokens: 2,
  cost: 0
}

function baseStubs(): Record<string, (...a: any[]) => unknown> {
  return {
    getUsageSummary: () => summary(),
    getUsageConversations: () => [
      { conversationId: 'conv-A', title: '会话A', requests: 1, totalTokens: 10, cost: 0, lastUsedAt: 2 }
    ],
    getUsageAssistants: () => [],
    getUsagePricing: () => ({ currency: 'CNY', prices: {} }),
    getUsageBudget: () => ({ daily: null, monthly: null, hardBlock: false, warnEnabled: true, todayCost: 0, monthCost: 0 })
  }
}

/** 让在飞的 Promise 链与 toast 渲染落地（一拍 setTimeout 足够：桩都是即时回包） */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10))
  })
}

describe('明细弹窗读失败：常驻点名＋重试，不演「暂无明细」', () => {
  it('信封失败（{ok:false}）：原因留在弹窗里，「暂无明细」不出现；重试成功即上屏', async () => {
    let calls = 0
    stubPocketai({
      ...baseStubs(),
      getUsageDetail: () => (++calls === 1 ? { ok: false, error: '数据库忙' } : { items: [detailItem], truncated: false })
    })
    mountWithProviders(<UsagePanel />)
    await flush()
    await act(async () => {
      fireEvent.click(screen.getByTitle(L('usage.viewDetail')))
    })
    await flush()
    // 常驻那句＝LoadFailNotice 的 role="alert"（toast 是 status，两者分得开）
    expect(screen.getByRole('alert').textContent).toContain('数据库忙')
    expect(screen.queryByText(L('usage.detailEmpty'))).toBeNull()
    // 重试键重发同一发：第二发成功 ⇒ 明细上屏、常驻那句收回
    await act(async () => {
      fireEvent.click(screen.getByTestId('usage-detail-retry'))
    })
    await flush()
    expect(screen.getByText('MODEL-OK')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reject 面（桥层抛出）：同样常驻点名，不落「暂无明细」', async () => {
    stubPocketai({
      ...baseStubs(),
      getUsageDetail: () => Promise.reject(new Error('桥断了'))
    })
    mountWithProviders(<UsagePanel />)
    await flush()
    await act(async () => {
      fireEvent.click(screen.getByTitle(L('usage.viewDetail')))
    })
    await flush()
    expect(screen.getByRole('alert').textContent).toContain('桥断了')
    expect(screen.queryByText(L('usage.detailEmpty'))).toBeNull()
  })
})

describe('导出 CSV：信封先判，主进程原因照说', () => {
  it('getUsageDetail 回 {ok:false} ⇒ 提示带原因，不许冒出内部 TypeError 细节', async () => {
    stubPocketai({
      ...baseStubs(),
      getUsageDetail: () => ({ ok: false, error: '导出被锁' })
    })
    mountWithProviders(<UsagePanel />)
    await flush()
    // 那颗键的文本是「⬇️ 导出 CSV」两个文本节点，整串精确匹配不到 ⇒ 用正则
    await act(async () => {
      fireEvent.click(screen.getByText(/导出 CSV/))
    })
    await flush()
    expect(screen.getByText(/导出被锁/)).toBeTruthy()
    expect(screen.queryByText(/Cannot read/)).toBeNull()
    // 没读到就不该走导出落盘那一发
    expect(pocketaiCalls().some((c) => c.fn === 'exportUsageCsv')).toBe(false)
  })
})

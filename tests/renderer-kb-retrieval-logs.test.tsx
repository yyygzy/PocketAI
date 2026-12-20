// 检索测试面板：最近检索记录区（Iter-70 推迟项闭环）
// @vitest-environment jsdom
//
// 钉：挂载即按当前库读记录、行内只显示摘要（指纹/来源/耗时/命中/降级条数/失败原因）、
// 空态不出现“降级”字样（与面板现有断言共存）、读取失败可重试、清空需确认且只清当前库。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { RetrievalTest } from '../src/renderer/src/modules/knowledge/KnowledgeModule'
import { zh } from '../src/renderer/src/i18n/zh'
import type { RetrievalLogRecord } from '../src/shared/types'

const listRetrievalLogs = vi.hoisted(() => vi.fn())
const clearRetrievalLogs = vi.hoisted(() => vi.fn())

const CHAT_LABEL = zh['kb.logSrcChat']

function rec(over: Partial<RetrievalLogRecord> = {}): RetrievalLogRecord {
  return {
    id: 2,
    source: 'chat',
    kbIds: ['kb1'],
    queryDigest: 'abcdef123456',
    queryChars: 12,
    ok: true,
    durationMs: 45,
    chunkCount: 3,
    topScore: 0.8,
    degradedCount: 0,
    degradations: [],
    error: null,
    createdAt: Date.now(),
    ...over
  }
}

function mountPanel(): void {
  stubPocketai({ listRetrievalLogs, clearRetrievalLogs, retrieveKbDebug: vi.fn() })
  mountWithProviders(<RetrievalTest kbId="kb1" topN={2} />)
}

beforeEach(() => {
  listRetrievalLogs.mockReset()
  clearRetrievalLogs.mockReset()
})

describe('检索测试面板：最近检索记录', () => {
  it('挂载即按当前库读记录，行内显示来源/指纹/耗时/命中/降级条数与失败原因', async () => {
    listRetrievalLogs.mockResolvedValue({
      ok: true,
      logs: [
        rec({
          degradedCount: 2,
          degradations: [
            { stage: 'vector', kbId: 'kb1', reason: '向量化失败' },
            { stage: 'mmr', reason: '多样性失败' }
          ]
        }),
        rec({
          id: 1,
          source: 'tool',
          queryDigest: '000000000001',
          queryChars: 4,
          ok: false,
          durationMs: 3,
          chunkCount: 0,
          topScore: null,
          error: '请求超时',
          createdAt: Date.now() - 60_000
        })
      ]
    })
    mountPanel()

    const digestLine = zh['kb.logsQueryDigest']
      .replace('{digest}', 'abcdef123456')
      .replace('{n}', '12')
    await screen.findByText(digestLine)
    expect(listRetrievalLogs).toHaveBeenCalledWith('kb1', 20)
    expect(screen.getByText(CHAT_LABEL)).toBeTruthy()
    expect(
      screen.getByText(zh['kb.logsMeta'].replace('{ms}', '45').replace('{c}', '3'))
    ).toBeTruthy()
    const badge = screen.getByText(zh['kb.logsDegraded'].replace('{n}', '2'))
    const tip = badge.getAttribute('title') ?? ''
    expect(tip).toContain('vector(kb1)：向量化失败')
    expect(tip).toContain('mmr：多样性失败')
    expect(screen.getByText(/失败：请求超时/)).toBeTruthy()
  })

  it('反向对照：空列表显示空态，不出现“降级”字样也不显示清空按钮', async () => {
    listRetrievalLogs.mockResolvedValue({ ok: true, logs: [] })
    mountPanel()
    await screen.findByText(zh['kb.logsEmpty'])
    expect(screen.queryByText(/降级/)).toBeNull()
    expect(screen.queryByText(zh['kb.logsClear'])).toBeNull()
  })

  it('读取失败在区内提示并可重试成功', async () => {
    listRetrievalLogs
      .mockResolvedValueOnce({ ok: false, error: '数据库忙' })
      .mockResolvedValueOnce({ ok: true, logs: [rec()] })
    mountPanel()
    await screen.findByText(new RegExp(zh['kb.logsLoadFail'].replace('{msg}', '.*')))
    expect(screen.getByText(/数据库忙/)).toBeTruthy()
    fireEvent.click(screen.getByText(zh['kb.logsRetry']))
    await screen.findByText(
      zh['kb.logsQueryDigest'].replace('{digest}', 'abcdef123456').replace('{n}', '12')
    )
    expect(listRetrievalLogs).toHaveBeenCalledTimes(2)
  })

  it('清空需确认：确认后只清当前库并刷新列表', async () => {
    listRetrievalLogs
      .mockResolvedValueOnce({ ok: true, logs: [rec()] })
      .mockResolvedValueOnce({ ok: true, logs: [] })
    clearRetrievalLogs.mockResolvedValue({ ok: true, removed: 1 })
    mountPanel()
    await screen.findByText(
      zh['kb.logsQueryDigest'].replace('{digest}', 'abcdef123456').replace('{n}', '12')
    )

    fireEvent.click(screen.getByText(zh['kb.logsClear']))
    await screen.findByText(zh['kb.logsClearConfirm'])
    expect(clearRetrievalLogs).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText(zh['common.confirm']))
    await screen.findByText(zh['kb.logsEmpty'])
    expect(clearRetrievalLogs).toHaveBeenCalledWith('kb1')
    expect(listRetrievalLogs).toHaveBeenCalledTimes(2)
  })
})

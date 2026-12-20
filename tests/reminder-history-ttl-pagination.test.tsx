// @vitest-environment jsdom
// 提醒历史 TTL/删除/分页：历史 tab 必须走分页通道，筛选与页码回传主进程，删除只打终态行。
import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { RemindersModal } from '../src/renderer/src/components/RemindersModal'
import { zh } from '../src/renderer/src/i18n/zh'
import type { ReminderRecord, ReminderHistoryQuery } from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!
const rec = (id: string, text: string, status: 'fired' | 'missed' | 'cancelled'): ReminderRecord =>
  ({
    id, text, fireAt: Date.now() - 60_000, status,
    conversationId: null, createdAt: Date.now() - 120_000
  }) as unknown as ReminderRecord

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
  })
}

async function openHistory(): Promise<void> {
  mountWithProviders(<RemindersModal onClose={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: L('reminder.center.tabHistory') }))
}

describe('提醒中心 · 历史分页/筛选/删除', () => {
  it('历史 tab 走分页通道：TTL 提示、上一页/下一页与页码都由返回页驱动', async () => {
    const queries: ReminderHistoryQuery[] = []
    stubPocketai({
      listReminders: () => [],
      listReminderHistory: (query?: ReminderHistoryQuery) => {
        queries.push(query ?? {})
        if (query?.offset) {
          return { items: [rec('h2', '第二条历史', 'cancelled')], hasMore: false, offset: 20, limit: 20 }
        }
        return { items: [rec('h1', '第一条历史', 'fired')], hasMore: true, offset: 0, limit: 20 }
      },
      onReminderFired: () => () => {}
    })

    await openHistory()
    expect(await screen.findByText('第一条历史')).toBeTruthy()
    expect(screen.getByTestId('reminder-history-ttl').textContent).toBe(L('reminder.center.historyTtlHint'))
    expect(queries[0]).toMatchObject({ limit: 20, offset: 0 })

    fireEvent.click(screen.getByTestId('reminder-history-next'))
    expect(await screen.findByText('第二条历史')).toBeTruthy()
    expect(screen.getByTestId('reminder-history-page-info').textContent).toBe(
      L('reminder.center.pageInfo').replace('{page}', '2')
    )
    expect(queries.at(-1)).toMatchObject({ offset: 20 })

    fireEvent.click(screen.getByTestId('reminder-history-prev'))
    expect(await screen.findByText('第一条历史')).toBeTruthy()
    expect(queries.at(-1)).toMatchObject({ offset: 0 })
  })

  it('筛选走字面 i18n 键，status 与 offset 一起回传', async () => {
    const queries: ReminderHistoryQuery[] = []
    stubPocketai({
      listReminders: () => [],
      listReminderHistory: (query?: ReminderHistoryQuery) => {
        queries.push(query ?? {})
        if (query?.status === 'missed') {
          return { items: [rec('m1', '已错过那条', 'missed')], hasMore: false, offset: 0, limit: 20 }
        }
        return { items: [], hasMore: false, offset: 0, limit: 20 }
      },
      onReminderFired: () => () => {}
    })

    await openHistory()
    await flush()
    fireEvent.click(screen.getByTestId('reminder-history-filter'))
    fireEvent.click(screen.getByRole('option', { name: L('reminder.center.statusMissed') }))
    expect(await screen.findByText('已错过那条')).toBeTruthy()
    expect(queries.at(-1)).toMatchObject({ status: 'missed', offset: 0 })
  })

  it('删除确认后只打硬删通道，原行从当前页消失', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    let deleted = false
    const deleteMock = vi.fn(() => {
      deleted = true
      return { ok: true }
    })
    stubPocketai({
      listReminders: () => [],
      listReminderHistory: () => ({
        items: deleted ? [] : [rec('f1', '待删历史', 'fired')], hasMore: false, offset: 0, limit: 20
      }),
      deleteReminderHistory: deleteMock,
      onReminderFired: () => () => {}
    })

    await openHistory()
    await screen.findByText('待删历史')
    fireEvent.click(screen.getByTestId('reminder-history-delete'))
    await flush()
    await flush()
    expect(deleteMock).toHaveBeenCalledWith('f1')
    expect(confirmSpy).toHaveBeenCalledWith(L('reminder.center.deleteConfirm'))
    expect(screen.queryByText('待删历史')).toBeNull()
    confirmSpy.mockRestore()
  })
})

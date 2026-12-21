// @vitest-environment jsdom
// 终态历史行「编辑文案」入口：fired/missed/cancelled 历史行可改文案（只改 text），
// 不动状态/时间/规则——要改时间走「改期」那条独立路径。
import { describe, it, expect } from 'vitest'
import { screen, fireEvent, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai, calledFns, pocketaiCalls } from './helpers/renderer'
import { RemindersModal } from '../src/renderer/src/components/RemindersModal'
import type { ReminderRecord } from '../src/shared/types'

const PAST = new Date(2026, 9, 1, 9, 0, 0).getTime()

const rec = (over: Partial<ReminderRecord> = {}): ReminderRecord => ({
  id: 'r-1',
  text: '交周报',
  fireAt: PAST,
  status: 'fired',
  conversationId: null,
  createdAt: PAST - 86_400_000,
  ...over
})

function mountHistory(rows: ReminderRecord[]): void {
  stubPocketai({
    onReminderFired: () => () => {},
    listReminders: (scope?: string) => (scope === 'history' ? rows : []),
    rescheduleReminder: () => ({ ok: true }),
    rescheduleNextReminder: () => ({ ok: true }),
    updateReminder: () => ({ ok: true })
  })
  mountWithProviders(<RemindersModal onClose={() => {}} />)
  fireEvent.click(screen.getByText('历史'))
}

function updatePayload(): Record<string, unknown> {
  const call = pocketaiCalls().find((c) => c.fn === 'updateReminder')
  return (call?.args?.[0] ?? {}) as Record<string, unknown>
}

describe('历史行编辑文案', () => {
  it('fired / missed / cancelled 三种终态行都给「编辑文案」入口', async () => {
    mountHistory([
      rec({ id: 'a', status: 'fired' }),
      rec({ id: 'b', status: 'missed' }),
      rec({ id: 'c', status: 'cancelled' })
    ])
    await screen.findAllByText('交周报')
    expect(screen.getAllByTestId('reminder-history-edit')).toHaveLength(3)
  })

  it('弹窗只有文案可编辑：无时间输入、无循环下拉，标题为「编辑历史文案」', async () => {
    mountHistory([rec({ repeatRule: { kind: 'daily', intervalDays: 2 } })])
    await screen.findByText('交周报')
    fireEvent.click(screen.getByTestId('reminder-history-edit'))
    expect(await screen.findByText('编辑历史文案')).toBeTruthy()
    expect(document.querySelector('textarea')).not.toBeNull()
    expect(document.querySelector('input[type=datetime-local]')).toBeNull()
    expect(screen.queryByTestId('reminder-rule-select')).toBeNull()
  })

  it('提交只传 id + text——不带 fireAt/repeatRule（repo 据此放行终态行）', async () => {
    mountHistory([rec({ repeatRule: { kind: 'weekly', weekdays: [1, 3] } })])
    await screen.findByText('交周报')
    fireEvent.click(screen.getByTestId('reminder-history-edit'))
    const ta = document.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: '交周报（已补记）' } })
    fireEvent.click(screen.getByText('保存'))
    await waitFor(() => expect(calledFns()).toContain('updateReminder'))
    const p = updatePayload()
    expect(p.id).toBe('r-1')
    expect(p.text).toBe('交周报（已补记）')
    expect('fireAt' in p).toBe(false)
    expect('repeatRule' in p).toBe(false)
  })

  it('主进程给了原因时显示原文，不笼统报「更新失败」', async () => {
    stubPocketai({
      onReminderFired: () => () => {},
      listReminders: (scope?: string) => (scope === 'history' ? [rec()] : []),
      rescheduleReminder: () => ({ ok: true }),
      rescheduleNextReminder: () => ({ ok: true }),
      updateReminder: () => ({ ok: false, error: '提醒内容不能为空' })
    })
    mountWithProviders(<RemindersModal onClose={() => {}} />)
    fireEvent.click(screen.getByText('历史'))
    await screen.findByText('交周报')
    fireEvent.click(screen.getByTestId('reminder-history-edit'))
    fireEvent.click(screen.getByText('保存'))
    expect(await screen.findByText('提醒内容不能为空')).toBeTruthy()
  })
})

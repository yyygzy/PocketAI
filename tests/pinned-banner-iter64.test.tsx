// @vitest-environment jsdom
// Iter-64 消息置顶增强（渲染侧）：
// · 置顶横幅优先吃独立查询通道的 pinnedMessages（分页外老置顶也能显示），缺省回退 messages 派生；
// · 非只读且父级提供 onReorderPinned 时可拖拽重排，drop 回调给出完整新顺序；只读/无回调不启用；
// · 独立通道读失败时横幅内点名 + 重试（不静默吞）。
import { describe, expect, it, vi } from 'vitest'
import React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import type { AssistantRecord, ChatTarget, MessageRecord } from '../src/shared/types'
import { ChatView } from '../src/renderer/src/modules/chat/ChatView'
import { movePinnedId } from '../src/renderer/src/utils/pinned-order'
import { zh } from '../src/renderer/src/i18n/zh'
import { mountWithProviders, stubPocketai } from './helpers/renderer'

const targets: ChatTarget[] = [{ providerId: 'p1', model: 'm1' }] as ChatTarget[]
const assistant = { id: 'a1', name: 'a1' } as unknown as AssistantRecord

function msg(id: string, content: string, pinned = false): MessageRecord {
  return {
    id,
    conversationId: 'c1',
    role: 'assistant',
    content,
    createdAt: 1,
    pinned
  } as MessageRecord
}

function mount(over: Partial<React.ComponentProps<typeof ChatView>> = {}) {
  stubPocketai({ getUsagePricing: () => ({}), onAgentSuggestions: () => () => {} })
  return mountWithProviders(
    <ChatView
      providers={[]}
      targets={targets}
      onTargetsChange={() => { /* 本组不断言目标改写 */ }}
      messages={[]}
      liveColumns={null}
      assistant={assistant}
      onAssistantUpdated={() => { /* 同上 */ }}
      onSend={() => { /* 同上 */ }}
      onStop={() => { /* 同上 */ }}
      onRegenerate={() => { /* 同上 */ }}
      onDeleteMessage={() => { /* 同上 */ }}
      onDeleteMessages={() => { /* 同上 */ }}
      {...over}
    />
  )
}

describe('movePinnedId — 拖拽重排纯函数', () => {
  it('往后拖：被拖项落到目标原位置', () => {
    expect(movePinnedId(['p1', 'p2', 'p3'], 'p1', 'p3')).toEqual(['p2', 'p3', 'p1'])
  })

  it('往前拖：被拖项落到目标原位置', () => {
    expect(movePinnedId(['p1', 'p2', 'p3'], 'p3', 'p1')).toEqual(['p3', 'p1', 'p2'])
  })

  it('无效入参原样返回同一引用（调用方据此跳过 IPC）', () => {
    const ids = ['p1', 'p2']
    expect(movePinnedId(ids, 'p1', 'p1')).toBe(ids)
    expect(movePinnedId(ids, 'p1', 'missing')).toBe(ids)
    expect(movePinnedId(ids, 'missing', 'p1')).toBe(ids)
  })
})

describe('Iter-64：置顶横幅独立通道 + 拖拽排序 + 失败点名', () => {
  it('横幅优先展示独立查询结果（messages 为空也能显示分页外老置顶）', () => {
    mount({ messages: [], pinnedMessages: [msg('p1', '老置顶一', true), msg('p2', '老置顶二', true)] })
    expect(screen.getByText('老置顶一')).toBeTruthy()
    expect(screen.getByText('老置顶二')).toBeTruthy()
  })

  it('未传 pinnedMessages 时回退 messages 派生（旧调用不受影响）', () => {
    mount({ messages: [msg('p1', '派生置顶', true)] })
    expect(screen.getByText('派生置顶')).toBeTruthy()
  })

  it('拖拽排序：dragStart p1 → drop p3 回调完整新顺序', () => {
    const onReorderPinned = vi.fn()
    mount({
      pinnedMessages: [msg('p1', '一', true), msg('p2', '二', true), msg('p3', '三', true)],
      onReorderPinned
    })
    const row1 = document.querySelector('[data-pin-id="p1"]')!
    const row3 = document.querySelector('[data-pin-id="p3"]')!
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: () => { /* jsdom 占位 */ } }
    fireEvent.dragStart(row1, { dataTransfer })
    fireEvent.dragOver(row3, { dataTransfer })
    fireEvent.drop(row3, { dataTransfer })
    expect(onReorderPinned).toHaveBeenCalledTimes(1)
    expect(onReorderPinned).toHaveBeenCalledWith(['p2', 'p3', 'p1'])
  })

  it('只读会话不启用拖拽排序（draggable=false，无回调）', () => {
    mount({
      readonly: true,
      pinnedMessages: [msg('p1', '一', true), msg('p2', '二', true)],
      onReorderPinned: vi.fn()
    })
    expect(document.querySelector('[data-pin-id="p1"]')!.getAttribute('draggable')).toBe('false')
  })

  it('独立通道读失败：横幅内点名 + 重试走宿主回调', () => {
    const onRetryPinned = vi.fn()
    mount({ messages: [], pinnedReadErr: 'boom', onRetryPinned })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('置顶消息读取失败')
    expect(alert.textContent).toContain('boom')
    fireEvent.click(screen.getByText(zh['chat.pinRetry']))
    expect(onRetryPinned).toHaveBeenCalledTimes(1)
  })
})

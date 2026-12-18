// 笔记自动保存：防抖 500ms 窗口内切笔记 / 卸载组件时，未落盘的编辑必须立即补发，不能只 clearTimeout 丢字
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { NotesModule } from '../src/renderer/src/modules/notes/NotesModule'
import { zh } from '../src/renderer/src/i18n/zh'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!

const noteOf = (id: string, title: string): Record<string, unknown> => ({
  id,
  title,
  content: `正文 ${title}`,
  tags: [],
  pinned: false,
  createdAt: 1,
  updatedAt: 2_000
})

const updateNote = vi.fn<(id: string, patch: Record<string, unknown>) => Promise<Record<string, unknown>>>()

beforeEach(() => {
  updateNote.mockReset()
  updateNote.mockImplementation(async (id, patch) => ({
    ...noteOf(id, id === 'n1' ? '甲笔记' : '乙笔记'),
    ...patch
  }))
  stubPocketai({
    listNotes: () => [noteOf('n1', '甲笔记'), noteOf('n2', '乙笔记')],
    searchNotes: () => [],
    updateNote
  })
})

const mount = (): ReturnType<typeof render> => mountWithProviders(<NotesModule />)

const openA = async (): Promise<void> => {
  const a = await screen.findByText('甲笔记')
  fireEvent.click(a)
  expect(screen.getByPlaceholderText(L('notes.contentPlaceholder'))).toBeTruthy()
}

describe('笔记自动保存防抖窗口内不丢字', () => {
  it('改完立刻切到另一条笔记 ⇒ 立即补发上一条的保存', async () => {
    mount()
    await openA()
    const ta = screen.getByPlaceholderText(L('notes.contentPlaceholder')) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: '改后的正文' } })
    // 还在 500ms 防抖窗口内就切走
    fireEvent.click(screen.getByText('乙笔记'))

    expect(updateNote).toHaveBeenCalledTimes(1)
    const [id, patch] = updateNote.mock.calls[0]!
    expect(id).toBe('n1')
    expect(patch).toMatchObject({ content: '改后的正文' })
  })

  it('改完立刻卸载模块（切走页面）⇒ 卸载前补发保存', async () => {
    const { unmount } = mount()
    await openA()
    const ta = screen.getByPlaceholderText(L('notes.contentPlaceholder')) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: '卸载前的编辑' } })

    unmount()

    expect(updateNote).toHaveBeenCalledTimes(1)
    const [id, patch] = updateNote.mock.calls[0]!
    expect(id).toBe('n1')
    expect(patch).toMatchObject({ content: '卸载前的编辑' })
  })
})

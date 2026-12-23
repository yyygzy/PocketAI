// 笔记模块本轮改进的回归用例
//
// 覆盖：
//   · 标签输入框保留原始输入（敲逗号不再被 split+join 吞掉），提交的是解析后的标签数组
//   · 置顶与防抖自动保存不并发互相覆盖：置顶带整份草稿、取消旧防抖，只发一发
//   · 标题/正文 maxLength 与 zod 上限对齐（前端先挡，不出现"看着改了其实没存"）
//   · 乐观并发冲突（IPC_NOTE_CONFLICT）⇒ 持久错误条＋重新加载按钮，点击后回读最新内容
//   · loadError 时「新建」仍可用（读不到旧列表不该连带禁掉写）
//   · Markdown 预览与标签筛选
// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { NotesModule } from '../src/renderer/src/modules/notes/NotesModule'
import { zh } from '../src/renderer/src/i18n/zh'
import { NOTE_MAX_CONTENT_CHARS, NOTE_MAX_TITLE_CHARS } from '../src/shared/schemas/notes'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!

const noteOf = (id: string, title: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  title,
  content: `正文 ${title}`,
  tags: [],
  pinned: false,
  createdAt: 1,
  updatedAt: 2_000,
  ...over
})

const mount = (): ReturnType<typeof render> => mountWithProviders(<NotesModule />)

const openNote = async (title: string): Promise<void> => {
  fireEvent.click(await screen.findByText(title))
  expect(screen.getByPlaceholderText(L('notes.contentPlaceholder'))).toBeTruthy()
}

/** 手动记录 updateNote 调用（避免 vitest Mock 类型与本仓 Impl 签名的兼容问题） */
type UpdateCall = [string, Record<string, unknown>]
let updateCalls: UpdateCall[]
let updateNote: (id: string, patch: Record<string, unknown>) => Promise<unknown>

beforeEach(() => {
  updateCalls = []
  updateNote = async (id, patch) => {
    updateCalls.push([id, patch])
    return { ...noteOf(id, '甲笔记'), ...patch, updatedAt: 3_000 }
  }
  stubPocketai({
    listNotes: () => [noteOf('n1', '甲笔记')],
    searchNotes: () => [],
    updateNote
  })
})

describe('标签输入：逗号不再被吞', () => {
  it('输入 "a, " 后输入框原样保留，继续敲 b 提交 ["a","b"]', async () => {
    mount()
    await openNote('甲笔记')
    const tagInput = screen.getByPlaceholderText(L('notes.tagsPlaceholder')) as HTMLInputElement

    fireEvent.change(tagInput, { target: { value: 'a, ' } })
    // 改前 value 由 draft.tags.join(', ') 反推 ⇒ "a, " 被规范化成 "a"，用户敲的逗号当场消失
    expect(tagInput.value).toBe('a, ')

    fireEvent.change(tagInput, { target: { value: 'a, b' } })
    await waitFor(() => expect(updateCalls.length).toBeGreaterThan(0))
    const lastPatch = updateCalls.at(-1)![1]
    expect(lastPatch.tags).toEqual(['a', 'b'])
  })
})

describe('置顶与自动保存不并发覆盖', () => {
  it('改完正文立刻点置顶 ⇒ 只发一发，且同时带上最新正文与 pinned=true', async () => {
    mount()
    await openNote('甲笔记')
    const ta = screen.getByPlaceholderText(L('notes.contentPlaceholder')) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: '改后的正文' } })

    // 防抖窗口内点置顶
    fireEvent.click(screen.getByTitle(L('notes.pin')))

    expect(updateCalls.length).toBe(1)
    const [id, patch] = updateCalls[0]!
    expect(id).toBe('n1')
    expect(patch).toMatchObject({ content: '改后的正文', pinned: true })

    // 旧防抖那一发已被取消，等过防抖窗口也不会再补发一条旧 pinned 的覆盖
    await new Promise((r) => setTimeout(r, 700))
    expect(updateCalls.length).toBe(1)
  })
})

describe('长度上限前端拦截', () => {
  it('标题/正文输入框的 maxLength 与后端 zod 上限一致', async () => {
    mount()
    await openNote('甲笔记')
    const title = screen.getByPlaceholderText(L('notes.titlePlaceholder')) as HTMLInputElement
    const content = screen.getByPlaceholderText(L('notes.contentPlaceholder')) as HTMLTextAreaElement
    expect(title.maxLength).toBe(NOTE_MAX_TITLE_CHARS)
    expect(content.maxLength).toBe(NOTE_MAX_CONTENT_CHARS)
  })

  it('Ctrl+S 立即落盘，不等 500ms 防抖', async () => {
    mount()
    await openNote('甲笔记')
    const ta = screen.getByPlaceholderText(L('notes.contentPlaceholder')) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: '快捷保存' } })
    expect(updateCalls.length).toBe(0)
    fireEvent.keyDown(ta, { key: 's', ctrlKey: true })
    await waitFor(() => expect(updateCalls.length).toBe(1))
    expect(updateCalls[0]![1]).toMatchObject({ content: '快捷保存' })
  })
})

describe('乐观并发冲突', () => {
  it('回 IPC_NOTE_CONFLICT ⇒ 持久提示＋重新加载，点击后回读最新内容', async () => {
    const getNoteCalls: string[] = []
    stubPocketai({
      listNotes: () => [noteOf('n1', '甲笔记')],
      searchNotes: () => [],
      getNote: async (id: string) => {
        getNoteCalls.push(id)
        return noteOf('n1', '甲笔记', { content: '服务端新版', updatedAt: 9_000 })
      },
      updateNote: async () => ({
        ok: false,
        error: 'conflict',
        ipcCode: 'IPC_NOTE_CONFLICT'
      })
    })
    mount()
    await openNote('甲笔记')
    const ta = screen.getByPlaceholderText(L('notes.contentPlaceholder')) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: '本地改动' } })

    const conflictTexts = await screen.findAllByText(L('notes.conflict'))
    expect(conflictTexts.length).toBeGreaterThan(0)
    const reload = screen.getByText(L('notes.reload'))
    fireEvent.click(reload)

    await waitFor(() => expect(getNoteCalls).toEqual(['n1']))
    await waitFor(() => {
      const box = screen.getByPlaceholderText(L('notes.contentPlaceholder')) as HTMLTextAreaElement
      expect(box.value).toBe('服务端新版')
    })
    // 持久错误条与「重新加载」按钮随回读消失（4s toast 是另一处，不在断言范围）
    expect(screen.queryByText(L('notes.reload'))).toBeNull()
  })
})

describe('loadError 不禁用新建', () => {
  it('列表读失败时「新建」按钮仍可点，并能创建笔记', async () => {
    let createCalls = 0
    stubPocketai({
      listNotes: () => ({ ok: false, error: 'database is locked' }),
      searchNotes: () => ({ ok: false, error: 'database is locked' }),
      createNote: async () => {
        createCalls += 1
        return noteOf('n9', '未命名笔记')
      }
    })
    mount()
    await screen.findByText(L('notes.loadFail'))
    const btn = screen.getByText(`+ ${L('notes.new')}`) as HTMLButtonElement
    expect(btn.disabled).toBe(false)
    fireEvent.click(btn)
    await waitFor(() => expect(createCalls).toBe(1))
  })
})

describe('Markdown 预览与标签筛选', () => {
  it('切到预览后按 Markdown 渲染正文', async () => {
    stubPocketai({
      listNotes: () => [noteOf('n1', '甲笔记', { content: '**粗体**内容' })],
      searchNotes: () => [],
      updateNote
    })
    mount()
    await openNote('甲笔记')
    fireEvent.click(screen.getByText(L('notes.preview')))
    const bold = await screen.findByText('粗体')
    expect(bold.tagName).toBe('STRONG')
    // 切回编辑态
    fireEvent.click(screen.getByText(L('notes.edit')))
    expect(screen.getByPlaceholderText(L('notes.contentPlaceholder'))).toBeTruthy()
  })

  it('点击标签筛选只显示匹配笔记，点「全部标签」恢复', async () => {
    stubPocketai({
      listNotes: () => [
        noteOf('n1', '工作笔记', { tags: ['工作'] }),
        noteOf('n2', '生活笔记', { tags: ['生活'] })
      ],
      searchNotes: () => [],
      updateNote
    })
    mount()
    await screen.findByText('工作笔记')
    fireEvent.click(screen.getByText('#工作'))
    expect(screen.getByText('工作笔记')).toBeTruthy()
    expect(screen.queryByText('生活笔记')).toBeNull()
    fireEvent.click(screen.getByText(L('notes.allTags')))
    expect(screen.getByText('生活笔记')).toBeTruthy()
  })
})

// @vitest-environment jsdom
// V4-Iter-619：@ 面板「选中项滚入可视区」的取元素口径。
// listRef 的 children 混着组标题与分隔线（非 option 节点），旧写法 `children[activeIndex]`
// 从第一项起就错位：activeIndex=0 滚的是「最近文件」标题，kb 组滚到的是上一组的行。
// 修法＝按 [role="option"] 过滤后再按下标取。
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { MentionMenu, type MentionItem } from '../src/renderer/src/components/MentionMenu'

const items: MentionItem[] = [
  { type: 'recent', label: 'a.md', value: 'a.md' },
  { type: 'newFile', label: '选择新文件', value: 'newFile' },
  { type: 'kb', label: '库一', value: 'k1' }
]

const proto = HTMLElement.prototype as unknown as { scrollIntoView: (a?: unknown) => void }
const original = proto.scrollIntoView

describe('MentionMenu 滚入可视区（V4-Iter-619）', () => {
  afterEach(() => {
    cleanup()
    proto.scrollIntoView = original
  })

  it('activeIndex=0：滚的是第一个 option，不是组标题', () => {
    const spy = vi.fn()
    proto.scrollIntoView = function (this: HTMLElement, arg?: unknown) {
      spy(this, arg)
    }
    render(<MentionMenu items={items} activeIndex={0} onHover={() => {}} onPick={() => {}} onPickNewFile={() => {}} />)
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(3)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]![0], '修复前 children[0] 命中「最近文件」标题 div').toBe(options[0])
  })

  it('activeIndex 落在 kb 组：滚的是对应 option（修复前错位两格滚到分隔线）', () => {
    const spy = vi.fn()
    proto.scrollIntoView = function (this: HTMLElement, arg?: unknown) {
      spy(this, arg)
    }
    render(<MentionMenu items={items} activeIndex={2} onHover={() => {}} onPick={() => {}} onPickNewFile={() => {}} />)
    const options = screen.getAllByRole('option')
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]![0]).toBe(options[2])
  })
})

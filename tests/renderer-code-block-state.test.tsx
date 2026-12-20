// @vitest-environment jsdom
// 代码块展开态记忆：用户手动展开/收起后记住选择（重挂保持、同内容块同步），
// 默认折叠规则仍由阈值决定；启动加载的记忆在挂载时生效，加载失败不阻断渲染。
import { describe, it, expect, beforeEach } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { mountWithProviders, stubPocketai, pocketaiCalls } from './helpers/renderer'
import { Markdown } from '../src/renderer/src/modules/chat/Markdown'
import { CODE_COLLAPSE_THRESHOLD, codeBlockKey } from '../src/renderer/src/utils/code-block'
import {
  getCodeBlockLoadError,
  loadCodeBlockStates,
  resetCodeBlockStates
} from '../src/renderer/src/code-block-state'
import { setCodeCollapseLines } from '../src/renderer/src/code-collapse'

function bodyOf(n: number, prefix = 'line'): string {
  return Array.from({ length: n }, (_, i) => `${prefix}${i}`).join('\n')
}

function codeOf(n: number, prefix = 'line'): string {
  return '```\n' + bodyOf(n, prefix) + '\n```'
}

const KEY30 = codeBlockKey({ lang: null, code: bodyOf(30) })

beforeEach(() => {
  resetCodeBlockStates()
  setCodeCollapseLines(CODE_COLLAPSE_THRESHOLD)
})

describe('codeBlockKey — 内容指纹', () => {
  it('16 位小写十六进制；同输入同结果，语言或内容不同则不同', () => {
    expect(KEY30).toMatch(/^[0-9a-f]{16}$/)
    expect(codeBlockKey({ lang: null, code: bodyOf(30) })).toBe(KEY30)
    expect(codeBlockKey({ lang: 'ts', code: bodyOf(30) })).not.toBe(KEY30)
    expect(codeBlockKey({ lang: null, code: bodyOf(30) + 'x' })).not.toBe(KEY30)
  })
})

describe('Markdown 代码块展开态记忆', () => {
  it('手动展开后落主进程并记住；卸载重挂仍保持展开', () => {
    stubPocketai()
    const first = mountWithProviders(<Markdown content={codeOf(30)} />)
    const pre = first.container.querySelector('pre') as HTMLElement
    expect(pre.style.maxHeight).toBe(`${12 * 20}px`)

    fireEvent.click(screen.getByText('展开全部（30 行）'))
    expect(pre.style.maxHeight).toBe('')
    expect(pocketaiCalls().some((c) => c.fn === 'setCodeBlockState' && c.args[0] === KEY30 && c.args[1] === true)).toBe(true)

    first.unmount()
    const second = mountWithProviders(<Markdown content={codeOf(30)} />)
    const pre2 = second.container.querySelector('pre') as HTMLElement
    expect(pre2.style.maxHeight).toBe('')
    expect(screen.getByText('收起')).toBeTruthy()
  })

  it('收起也记忆：展开后再收起，重挂保持折叠', () => {
    stubPocketai()
    const first = mountWithProviders(<Markdown content={codeOf(30)} />)
    fireEvent.click(screen.getByText('展开全部（30 行）'))
    fireEvent.click(screen.getByText('收起'))
    expect(pocketaiCalls().some((c) => c.fn === 'setCodeBlockState' && c.args[0] === KEY30 && c.args[1] === false)).toBe(true)
    first.unmount()

    const second = mountWithProviders(<Markdown content={codeOf(30)} />)
    const pre = second.container.querySelector('pre') as HTMLElement
    expect(pre.style.maxHeight).toBe(`${12 * 20}px`)
    expect(screen.getByText('展开全部（30 行）')).toBeTruthy()
  })

  it('启动加载的记忆在挂载时生效：true=展开，false=收起', async () => {
    stubPocketai({ getCodeBlockStates: () => ({ ok: true, data: { [KEY30]: true } }) })
    await loadCodeBlockStates()
    const first = mountWithProviders(<Markdown content={codeOf(30)} />)
    expect((first.container.querySelector('pre') as HTMLElement).style.maxHeight).toBe('')
    expect(screen.getByText('收起')).toBeTruthy()
    first.unmount()

    resetCodeBlockStates()
    stubPocketai({ getCodeBlockStates: () => ({ ok: true, data: { [KEY30]: false } }) })
    await loadCodeBlockStates()
    const second = mountWithProviders(<Markdown content={codeOf(30)} />)
    expect((second.container.querySelector('pre') as HTMLElement).style.maxHeight).toBe(`${12 * 20}px`)
  })

  it('加载失败记录错误但不阻断：仍按默认阈值折叠', async () => {
    stubPocketai({ getCodeBlockStates: () => ({ ok: false, error: 'db down' }) })
    await loadCodeBlockStates()
    expect(getCodeBlockLoadError()).toBe('db down')

    const view = mountWithProviders(<Markdown content={codeOf(30)} />)
    expect((view.container.querySelector('pre') as HTMLElement).style.maxHeight).toBe(`${12 * 20}px`)
  })

  it('同内容块共享记忆：展开其中一个，另一个同步展开', () => {
    stubPocketai()
    const view = mountWithProviders(
      <div>
        <Markdown content={codeOf(30)} />
        <Markdown content={codeOf(30)} />
      </div>
    )
    expect(screen.getAllByText('展开全部（30 行）')).toHaveLength(2)
    fireEvent.click(screen.getAllByText('展开全部（30 行）')[0]!)
    expect(screen.getAllByText('收起')).toHaveLength(2)
    const pres = Array.from(view.container.querySelectorAll('pre')) as HTMLElement[]
    for (const pre of pres) expect(pre.style.maxHeight).toBe('')
  })
})

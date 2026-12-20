// @vitest-environment jsdom
// SlashMenu 对「用户自定义 / 指令」的呈现：带 slashName 的片段显示 `/slug`，其余片段仍走 `#标题`
import { describe, it, expect, beforeAll } from 'vitest'
import { screen } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { SlashMenu } from '../src/renderer/src/components/SlashMenu'
import type { SlashCommand } from '../src/renderer/src/utils/snippet-slash'

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {}
})

const commands: SlashCommand[] = [
  { name: 'summary', label: '总结', template: '请总结以下内容', kind: 'builtin' },
  {
    name: 'snippet:s1',
    label: 'Review PR',
    template: '审查这次改动',
    kind: 'snippet',
    slashName: 'review-pr'
  },
  { name: 'snippet:s2', label: '！！！', template: '纯标点标题', kind: 'snippet' }
]

describe('SlashMenu — 自定义 / 指令呈现', () => {
  it('带 slashName 的片段显示 /指令词 与标题', () => {
    stubPocketai()
    mountWithProviders(
      <SlashMenu commands={commands} activeIndex={0} onHover={() => {}} onPick={() => {}} />
    )
    expect(screen.getByText('/review-pr')).toBeTruthy()
    expect(screen.getByText('Review PR')).toBeTruthy()
  })

  it('无 slashName 的片段仍显示 #标题（不冒充 / 指令）', () => {
    stubPocketai()
    mountWithProviders(
      <SlashMenu commands={commands} activeIndex={0} onHover={() => {}} onPick={() => {}} />
    )
    expect(screen.getByText('#！！！')).toBeTruthy()
    expect(screen.queryByText('/！！！')).toBeNull()
  })
})

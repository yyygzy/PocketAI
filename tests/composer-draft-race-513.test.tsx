// @vitest-environment jsdom
// 审计 1.2 草稿竞态：切到新会话后草稿还没异步回填就再次切走时，
// 输入框里的空串只是占位符，不能被当成「用户清空」提交——父级 saveDraft(id, '') 会删掉该会话既有草稿。
import { describe, it, expect, beforeAll } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import { HookProviders, stubPocketai } from './helpers/renderer'
import { Composer } from '../src/renderer/src/modules/chat/Composer'

beforeAll(() => {
  // jsdom 没有布局：Composer 内 scrollIntoView 需要空实现
  Element.prototype.scrollIntoView = () => { /* 空操作 */ }
})

type Commit = [string, string]

function mountComposer(opts: {
  draftKey: string
  draft?: string
  onDraftCommit: (id: string, text: string) => void
  onDraftChange?: (text: string) => void
}): {
  rerender: (p: { draftKey: string; draft?: string }) => void
  input: () => HTMLTextAreaElement
} {
  stubPocketai({
    listSkills: () => [],
    listKnowledgeBases: () => [],
    listPromptSnippets: () => []
  })
  const ui = (p: { draftKey: string; draft?: string }) => (
    <HookProviders>
      <Composer
        streaming={false}
        canSend
        onSend={() => { /* 本用例不发送 */ }}
        onStop={() => { /* 同上 */ }}
        draftKey={p.draftKey}
        draft={p.draft ?? ''}
        onDraftCommit={opts.onDraftCommit}
        onDraftChange={opts.onDraftChange}
      />
    </HookProviders>
  )
  const r = render(ui({ draftKey: opts.draftKey, draft: opts.draft }))
  return {
    rerender: (p) => r.rerender(ui(p)),
    input: () => r.container.querySelector('textarea[data-chat-composer-input]') as HTMLTextAreaElement
  }
}

describe('Composer 切换会话的草稿提交竞态', () => {
  it('新会话草稿尚未回填就切走：不提交空串（否则会误删该会话已保存的草稿）', () => {
    const commits: Commit[] = []
    const { rerender } = mountComposer({
      draftKey: 'A',
      draft: '',
      onDraftCommit: (id, text) => commits.push([id, text])
    })
    // 切到 B：B 的草稿还在异步加载，draft 仍是占位空串
    rerender({ draftKey: 'B', draft: '' })
    // 回填到达前又切到 C
    rerender({ draftKey: 'C', draft: '' })
    expect(commits, '未回填的空串被提交＝会把 B 的既有草稿当用户清空删掉').toEqual([])
  })

  it('反向对照：用户在当前会话真正输入过，切走必须提交该文本', () => {
    const commits: Commit[] = []
    const { rerender, input } = mountComposer({
      draftKey: 'A',
      draft: '',
      onDraftCommit: (id, text) => commits.push([id, text])
    })
    fireEvent.change(input(), { target: { value: '用户输入' } })
    rerender({ draftKey: 'B', draft: '' })
    expect(commits).toEqual([['A', '用户输入']])
  })

  it('已回填出非空草稿（模板/异步回填）后未编辑直接切走：仍提交该文本，不丢内容', () => {
    const commits: Commit[] = []
    const { rerender } = mountComposer({
      draftKey: 'A',
      draft: '',
      onDraftCommit: (id, text) => commits.push([id, text])
    })
    rerender({ draftKey: 'A', draft: '模板内容' })
    rerender({ draftKey: 'B', draft: '' })
    expect(commits).toEqual([['A', '模板内容']])
  })
})

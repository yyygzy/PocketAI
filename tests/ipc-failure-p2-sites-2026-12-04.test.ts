// 2026-12-04：审计 P2 收口闸门。safeHandle 的失败是 resolve 的 {ok:false}，
// 这些点位原先只靠 try/catch，catch 根本不会执行，界面会留下数据库里并不存在的成功态。
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (rel: string): string =>
  fs
    .readFileSync(path.resolve(__dirname, rel), 'utf-8')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('//'))
    .join('\n')

const CHAT = '../src/renderer/src/modules/chat/ChatModule.tsx'

const SITES: Array<[string, string]> = [
  [CHAT, 'window.pocketai.renameConversation(id, title)'],
  [CHAT, 'window.pocketai.setConversationPinned(id, pinned)'],
  [CHAT, 'window.pocketai.setConversationArchived(id, archived)'],
  [CHAT, 'window.pocketai.renameConversationGroup(id, name)'],
  [CHAT, 'window.pocketai.setConversationGroup(convId, groupId)'],
  [CHAT, 'window.pocketai.setConversationNote(convId, note)'],
  [CHAT, 'window.pocketai.setConversationSystemPromptOverride(convId, text)'],
  [CHAT, 'window.pocketai.setMessageStarred(id, starred)'],
  [CHAT, 'window.pocketai.setMessagePinned(id, pinned)'],
  ['../src/renderer/src/modules/settings/SettingsModule.tsx', 'window.pocketai.setSmartTitleEnabled(next)'],
  ['../src/renderer/src/modules/knowledge/KnowledgeModule.tsx', 'window.pocketai.setKbDocEnabled(kb.id, docId, enabled)'],
  ['../src/renderer/src/components/SnippetManager.tsx', 'window.pocketai.deletePromptSnippet(s.id)']
]

describe('形状闸门：P2 落库按钮必须判 IPC 失败信封', () => {
  it('覆盖 12 类调用，星标含单条与批量两处', () => {
    expect(SITES.length).toBe(12)
  })

  for (const [rel, call] of SITES) {
    it(`${rel.split('/').pop()} — ${call} 之后必须判失败`, () => {
      const src = read(rel)
      let from = 0
      let found = 0
      while (true) {
        const at = src.indexOf(call, from)
        if (at < 0) break
        found++
        const region = src.slice(at, at + 260)
        expect(region, `${call} 未判失败信封`).toMatch(/hasIpcFailed\(r\)/)
        from = at + call.length
      }
      expect(found, `锚点丢了：${call}`).toBeGreaterThan(0)
    })
  }

  it('批量星标不再静默吞掉失败', () => {
    const src = read(CHAT)
    const at = src.indexOf('const handleBatchToggleStar')
    expect(at).toBeGreaterThanOrEqual(0)
    const region = src.slice(at, at + 700)
    expect(region).toMatch(/firstFailure/)
    expect(region).toMatch(/toast\.error/)
  })
})

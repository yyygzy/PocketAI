// V4-Iter-215：会话面——safeHandle 的失败是 **resolve 的 {ok:false}**，
// 这些点原先把它当"成功后的凭据"用：幻影分组进列表、标题谎、"已删除 undefined 条"、"已转发"、"已设置提醒"、假 Python 运行时条目。
// Agent 壳那几处随 P4 批次 2 删除退场，剩下的逐点切区域做形状闸门。
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

describe('形状闸门：逐点核对「判失败」排在「写成功态」之前', () => {
  const readCode = (rel: string): string =>
    fs
      .readFileSync(path.resolve(__dirname, rel), 'utf-8')
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('//'))
      .join('\n')

  const SITES: Array<[string, string, string]> = [
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'deleteConversations(ids)', "toast.success(t('chat.batchDeleteDone'"],
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'createConversationGroup(currentAssistantId, name)', 'setGroups('],
    ['../src/renderer/src/modules/agent/mcp/McpForm.tsx', 'downloadPortablePython()', 'setPyRuntimes('],
    // §219 同型：单会话/解散组的失败信封若漏判，界面抹掉后重启会「复活」
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'deleteConversation(id)', 'setCurrentConvId(null)'],
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'deleteConversationGroup(id)', 'setGroups((prev) => prev.filter((g) => g.id !== id))'],
    // 审计 1.1 P2 同型点位：失败信封漏判会导致「界面改了库没改」或「静默失败无提示」，一并钉进闸门防回涨
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'renameConversation(id, title)', 'await reloadConversations()'],
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'setConversationPinned(id, pinned)', 'await reloadConversations()'],
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'setConversationArchived(id, archived)', 'await reloadConversations()'],
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'setMessageStarred(id, starred)', 'setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, starred } : m)))'],
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'renameConversationGroup(id, name)', 'setGroups((prev) => prev.map((g) => (g.id === id ? { ...g, name } : g)))'],
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'setConversationGroup(convId, groupId)', 'patchConvGroup, reloadConversations'],
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'setConversationNote(convId, note)', '}, [reloadConversations, toast, t])'],
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'setConversationSystemPromptOverride(convId, text)', '}, [reloadConversations, toast, t])'],
    ['../src/renderer/src/modules/chat/ChatModule.tsx', 'deleteMessage(id)', 'loadMessages(currentConvId)'],
    ['../src/renderer/src/modules/settings/SettingsModule.tsx', 'setSmartTitleEnabled(next)', 'setTitleErr(null)'],
    ['../src/renderer/src/modules/knowledge/KnowledgeModule.tsx', 'setKbDocEnabled(kb.id, docId, enabled)', 'await refresh()'],
    ['../src/renderer/src/components/SnippetManager.tsx', 'deletePromptSnippet(s.id)', 'setConfirmingId(null)']
  ]

  it('正好 17 个点位（少一处就是闸门在空转；原 6 点里的 forwardMessage 随 dc0852e9 删除转发功能退场）', () => {
    expect(SITES.length).toBe(17)
  })

  for (const [rel, from, until] of SITES) {
    it(`${rel.split('/').pop()} — ${from.slice(0, 30)}… 之后、成功态之前必须判失败`, () => {
      const src = readCode(rel)
      const a = src.indexOf(from)
      expect(a, `锚点丢了：${from}`).toBeGreaterThanOrEqual(0)
      const b = src.indexOf(until, a)
      expect(b, `成功态锚点丢了：${until}`).toBeGreaterThan(a)
      const region = src.slice(a, b)
      expect(region, `${from} 的失败没判`).toMatch(/hasIpcFailed|isIpcFail|'ok' in |failOp\(/)
      expect(region, `${from} 判了却没守住成功态`).toMatch(/\breturn\b|\belse\b/)
      expect(region, `${from} 判了失败但没有反馈面`).toMatch(/toast\.error|setError|set\w*(?:Err|Error)\(|fail\(|onChatSendFailed|failSend|failOp\(/)
    })
  }

  it('对话页删会话仍先判失败（不再靠"删后重读"兜差异）', () => {
    const chat = readCode('../src/renderer/src/modules/chat/ChatModule.tsx')
    expect(chat.slice(chat.indexOf('deleteConversations(ids)'), chat.indexOf('batchDeleteDone')).length).toBeGreaterThan(0)
    expect(chat).toContain('if (hasIpcFailed(r))')
  })
})

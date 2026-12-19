// KB 问答消息拼装纯函数测试（不触 electron，ask-service 顶层 import 链路含 electron
// 的 ragService/providerManager，但 buildAskMessages 是纯函数——vi.mock 掉重依赖）
import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/main/knowledge/rag', () => ({ ragService: {} }))
vi.mock('../src/main/providers/manager', () => ({ providerManager: {} }))
// 路线④深化：ask-service 增加了隐私分流的顶层 import（会拉 DB/electron），纯函数测试不需要它
vi.mock('../src/main/agent/privacy-divert', () => ({ resolvePrivacyLocalTarget: () => null }))

import { buildAskMessages } from '../src/main/knowledge/ask-service'
// §318：这个上限挪进了 shared/types——入参 schema（主进程）与发之前的裁剪（渲染层）要读同一个数，
// 渲染层不可能 import 主进程模块，所以它不能留在 ask-service 里。
import { KB_ASK_MAX_HISTORY } from '../src/shared/types'
import { chunksToSources } from '../src/shared/kb-sources'

describe('buildAskMessages — 问答消息拼装', () => {
  it('无历史：system(上下文) + user(问题)', () => {
    const msgs = buildAskMessages('问题', '【知识库】上下文', [])
    expect(msgs).toHaveLength(2)
    expect(msgs[0]).toEqual({ role: 'system', content: '【知识库】上下文' })
    expect(msgs[1]).toEqual({ role: 'user', content: '问题' })
  })

  it('有历史：按原顺序插入 system 与最终 user 之间', () => {
    const history = [
      { role: 'user' as const, content: 'q1' },
      { role: 'assistant' as const, content: 'a1' }
    ]
    const msgs = buildAskMessages('q2', 'ctx', history)
    expect(msgs).toHaveLength(4)
    expect(msgs.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(msgs[3]!.content).toBe('q2')
  })

  it(`历史超过 ${KB_ASK_MAX_HISTORY} 条时截断保留最近的`, () => {
    const history = Array.from({ length: KB_ASK_MAX_HISTORY + 5 }, (_, i) => ({
      role: 'user' as const,
      content: `q${i}`
    }))
    const msgs = buildAskMessages('new', 'ctx', history)
    // system + 10 条历史 + user
    expect(msgs).toHaveLength(KB_ASK_MAX_HISTORY + 2)
    expect(msgs[1]!.content).toBe(`q5`)
    expect(msgs[KB_ASK_MAX_HISTORY]!.content).toBe('q14')
  })

  it('空内容的历史消息被过滤，空上下文则无 system', () => {
    const history = [
      { role: 'user' as const, content: '  ' },
      { role: 'assistant' as const, content: 'ok' }
    ]
    const msgs = buildAskMessages('q', '', history)
    expect(msgs.map((m) => m.role)).toEqual(['assistant', 'user'])
  })

  it('chunksToSources：RetrievedChunk 映射为 MessageSource（分数原样取自检索层）', () => {
    // P0-2b：分数不写死断言某个值，而是断言「渲染层拿到的就是检索层给的那个数」
    const score = 0.0342
    const out = chunksToSources([
      { chunkId: 'c1', docId: 'd1', kbId: 'kb1', seq: 0, docTitle: '手册', content: '正文', score }
    ])
    expect(out).toEqual([
      { chunkId: 'c1', docId: 'd1', kbId: 'kb1', seq: 0, docTitle: '手册', content: '正文', score }
    ])
    expect(out[0]!.score).toBe(score)
  })
})

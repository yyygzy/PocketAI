// @slow 冷加载 react-dom/server；该文件只在 buildConversationHtml 一条用例上局部放宽到 30s。
// 对话导出构建器测试：Markdown 保真/来源/附件/用量/文件名去重 + HTML 结构与 XSS 过滤
import { describe, it, expect } from 'vitest'
import type { MessageRecord } from '../src/shared/types'
import {
  buildConversationMarkdown,
  buildKbAskSessionMarkdown,
  buildMessagesMarkdown,
  formatSources,
  formatAttachments,
  safeFileName,
  dedupeFileNames,
  EXPORT_FILE_NAME_MAX
} from '../src/shared/export-markdown'
import type { KbAskMessage } from '../src/shared/types'

const conv = {
  title: '测试会话',
  modelLabel: 'gpt-test',
  createdAt: new Date('2026-09-01T10:00:00').getTime(),
  updatedAt: new Date('2026-09-01T10:05:00').getTime()
}

function msg(over: Partial<MessageRecord>): MessageRecord {
  return {
    id: over.id ?? 'm1',
    conversationId: 'c1',
    role: over.role ?? 'user',
    content: over.content ?? '',
    provider: null,
    model: null,
    status: 'done',
    parentId: null,
    createdAt: over.createdAt ?? conv.createdAt,
    ...over
  }
}

describe('buildConversationMarkdown', () => {
  it('assistant 正文保真：标题/列表/代码块原样输出，不再整体包代码块', () => {
    const body = '## 小标题\n\n- 项目一\n- 项目二\n\n```js\nconst x = 1\n```'
    const md = buildConversationMarkdown(conv, [msg({ role: 'assistant', content: body })])
    expect(md).toContain('## 小标题')
    expect(md).toContain('- 项目一')
    expect(md).toContain('```js')
    expect(md).toContain('const x = 1')
    // 旧实现用 ~~~ fence 包裹全文；保真后不应出现该兜底围栏
    expect(md).not.toContain('~~~')
  })

  it('user 正文以引用块逐行包裹，内含标题不产生结构跳级', () => {
    const md = buildConversationMarkdown(conv, [msg({ role: 'user', content: '## 伪造标题\n普通内容' })])
    expect(md).toContain('> ## 伪造标题')
    expect(md).toContain('> 普通内容')
    // 行首（非引用）不应出现用户注入的二级标题
    const headingAtLineStart = md.split('\n').some((l) => l.startsWith('## 伪造标题'))
    expect(headingAtLineStart).toBe(false)
  })

  it('头部含元信息与助手名', () => {
    const md = buildConversationMarkdown(conv, [msg({})], '小助手')
    expect(md).toContain('# 测试会话')
    expect(md).toContain('`gpt-test`')
    expect(md).toContain('**助手**：小助手')
    expect(md).toContain('**消息数**：1')
  })
})

describe('buildMessagesMarkdown', () => {
  it('头部含标题/助手名/选中条数/时间范围', () => {
    const md = buildMessagesMarkdown(
      { title: '测试会话', assistantName: '小助手' },
      [
        msg({ id: 'a', role: 'user', content: '你好', createdAt: 1_700_000_000_000 }),
        msg({ id: 'b', role: 'assistant', content: '在的', createdAt: 1_700_000_060_000 })
      ]
    )
    expect(md).toContain('# 测试会话')
    expect(md).toContain('**助手**：小助手')
    expect(md).toContain('**选中消息数**：2')
    expect(md).toContain('**时间范围**：')
    // 消息块沿用统一渲染（角色标题 + 用户引用块）
    expect(md).toContain('## 👤 用户')
    expect(md).toContain('> 你好')
    expect(md).toContain('在的')
  })

  it('按入参顺序输出（调用方负责会话内排序），不自行重排', () => {
    const md = buildMessagesMarkdown(
      { title: 't' },
      [
        msg({ id: 'later', content: '第二条', createdAt: 200 }),
        msg({ id: 'earlier', content: '第一条', createdAt: 100 })
      ]
    )
    expect(md.indexOf('第二条')).toBeLessThan(md.indexOf('第一条'))
  })

  it('空消息数组：仅头部，无时间范围行，不产生消息块', () => {
    const md = buildMessagesMarkdown({ title: '空导出' }, [])
    expect(md).toContain('# 空导出')
    expect(md).toContain('**选中消息数**：0')
    expect(md).not.toContain('**时间范围**')
    expect(md).not.toContain('## 👤 用户')
  })
})

describe('formatSources', () => {
  it('按 docTitle 去重并带序号', () => {
    const lines = formatSources([
      { chunkId: '1', docId: 'd1', docTitle: '文档A', content: 'x' },
      { chunkId: '2', docId: 'd1', docTitle: '文档A', content: 'y' },
      { chunkId: '3', docId: 'd2', docTitle: '文档B', content: 'z' }
    ])
    expect(lines).toEqual(['[1] 文档A', '[2] 文档B'])
    // 空标题兜底
    expect(formatSources([{ chunkId: '9', docId: 'd', docTitle: '', content: '' }])[0]).toBe('[1] (未命名文档)')
    expect(formatSources(null)).toEqual([])
  })

  it('builder 在 assistant 消息后输出参考来源块', () => {
    const md = buildConversationMarkdown(conv, [msg({
      role: 'assistant',
      content: '结论',
      sources: [{ chunkId: '1', docId: 'd1', docTitle: '手册', content: '片段' }]
    })])
    expect(md).toContain('**参考来源：**')
    expect(md).toContain('- [1] 手册')
    // 来源片段正文不进导出（降噪）
    expect(md).not.toContain('片段')
  })

  it('网页来源按 URL 去重，并输出可点的完整 URL', () => {
    const lines = formatSources([
      { chunkId: 'w1', docId: 'https://a.example.com/x', docTitle: '网页一', content: '', url: 'https://a.example.com/x', kind: 'web' },
      { chunkId: 'w2', docId: 'https://a.example.com/x', docTitle: '同页换了标题', content: '', url: 'https://a.example.com/x', kind: 'web' },
      { chunkId: 'w3', docId: 'https://b.example.com/y', docTitle: '网页二', content: '', url: 'https://b.example.com/y', kind: 'web' }
    ])
    expect(lines).toEqual([
      '[1] 网页一 — https://a.example.com/x',
      '[2] 网页二 — https://b.example.com/y'
    ])
  })

  it('网页来源标题为空时回落 URL（知识库来源仍走未命名兜底）', () => {
    expect(formatSources([
      { chunkId: 'w1', docId: 'https://a.example.com/x', docTitle: '', content: '', url: 'https://a.example.com/x', kind: 'web' }
    ])[0]).toBe('[1] https://a.example.com/x — https://a.example.com/x')
  })
})

describe('formatAttachments', () => {
  it('图片附件只列名，不泄漏 base64', () => {
    const lines = formatAttachments([{
      type: 'image', name: 'a.png', mimeType: 'image/png', size: 10,
      data: 'data:image/png;base64,' + 'x'.repeat(1000)
    }])
    const joined = lines.join('\n')
    expect(joined).toContain('📎 图片：a.png')
    expect(joined).not.toContain('base64')
  })

  it('文本附件附预览并在超长时截断', () => {
    const long = '字'.repeat(2100)
    const lines = formatAttachments([{ type: 'text', name: 'note.txt', mimeType: 'text/plain', size: 2100, data: long }])
    expect(lines[0]).toContain('📎 文本附件：note.txt')
    expect(lines.some((l) => l.includes('…（截断）'))).toBe(true)
    // 截断后不包含全文末尾
    expect(lines.join('\n')).not.toContain(long)
  })
})

describe('usage / 文件名工具', () => {
  it('usage 行输出三项 token 数', () => {
    const md = buildConversationMarkdown(conv, [msg({
      role: 'assistant',
      content: 'ok',
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 }
    })])
    expect(md).toContain('输入 10 / 输出 20 / 合计 30')
  })

  it('safeFileName 替换 Windows 非法字符并兜底', () => {
    expect(safeFileName('a/b:c*d?e')).toBe('a_b_c_d_e')
    expect(safeFileName('///')).toBe('conversation')
  })

  it('V4-Iter-603：首尾空格与点交替出现时彻底剥净（不留隐藏点 / Windows 尾点）', () => {
    expect(safeFileName('  .hidden  ')).toBe('hidden')
    expect(safeFileName('report.  ')).toBe('report')
    expect(safeFileName('  ..draft..  ')).toBe('draft')
  })

  // §330：两类曾经没人管的文件名——长标题会把整批导出挡死（批量通道的 name 上限是整条数组级校验），
  // Windows 保留名压根写不出来（落盘失败只汇成一句「N 个失败」）
  it('safeFileName 认 Windows 保留名（带扩展名也算），非保留名不误伤', () => {
    expect(safeFileName('CON')).toBe('_CON')
    expect(safeFileName('con.txt')).toBe('_con.txt')
    expect(safeFileName('NUL.md')).toBe('_NUL.md')
    expect(safeFileName('COM9')).toBe('_COM9')
    expect(safeFileName('LPT1.log')).toBe('_LPT1.log')
    // 反向对照：只是「以保留名开头」的普通名字不许动
    expect(safeFileName('CONSOLE.md')).toBe('CONSOLE.md')
    expect(safeFileName('null-pointer.md')).toBe('null-pointer.md')
    // 末段是保留名样式但整名不是（扩展名 .CON 不影响主名）
    expect(safeFileName('a.CON')).toBe('a.CON')
  })

  it('safeFileName 裁到上限且保住扩展名（长标题不再撑破入参闸）', () => {
    const long = '会'.repeat(300)
    const cut = safeFileName(`${long}.md`)
    expect(cut.length).toBeLessThanOrEqual(EXPORT_FILE_NAME_MAX)
    expect(cut.endsWith('.md')).toBe(true)
    expect(cut).toBe(`${'会'.repeat(EXPORT_FILE_NAME_MAX - 3)}.md`)
    // 上限必须严格低于批量导出通道那道 name.max(200)（否则一个长标题挡死整批）
    expect(EXPORT_FILE_NAME_MAX).toBeLessThan(200)
    // 反向对照：不超上限的名字逐字不变
    expect(safeFileName('短标题.md')).toBe('短标题.md')
  })

  it('safeFileName 超长「扩展名」也受上限约束（标题含点且后半段极长）', () => {
    const cut = safeFileName(`v1.${'a'.repeat(200)}`)
    expect(cut.length).toBeLessThanOrEqual(EXPORT_FILE_NAME_MAX)
    expect(cut.startsWith('v1.')).toBe(true)
  })

  it('dedupeFileNames 同名追加序号且保持顺序', () => {
    expect(dedupeFileNames(['a.md', 'b.md', 'a.md', 'a.md'])).toEqual(['a.md', 'b.md', 'a-2.md', 'a-3.md'])
    // 无扩展名也工作
    expect(dedupeFileNames(['x', 'x'])).toEqual(['x', 'x-2'])
    expect(dedupeFileNames([])).toEqual([])
  })

  it('V4-Iter-597+：生成名不抢占原列表里本来就有的文件名（防批量导出互相覆盖）', () => {
    const out = dedupeFileNames(['a.md', 'a.md', 'a-2.md'])
    expect(new Set(out).size).toBe(3)
    expect(out[0]).toBe('a.md')
    expect(out[2]).toBe('a-2.md')
    expect(out[1]).toBe('a-3.md')
    expect(dedupeFileNames(['a-2.md', 'a.md', 'a.md'])).toEqual(['a-2.md', 'a.md', 'a-3.md'])
  })
})

describe('buildKbAskSessionMarkdown', () => {
  const session = {
    title: 'KB 问答会话',
    model: 'gpt-test',
    createdAt: new Date('2026-09-01T10:00:00').getTime(),
    updatedAt: new Date('2026-09-01T10:05:00').getTime()
  }

  it('头部含标题、模型、消息数', () => {
    const md = buildKbAskSessionMarkdown(session, [])
    expect(md).toContain('# KB 问答会话')
    expect(md).toContain('`gpt-test`')
    expect(md).toContain('**消息数**：0')
  })

  it('user 消息用引用块包裹，assistant 正文保真', () => {
    const messages: KbAskMessage[] = [
      { role: 'user', content: '什么是 RAG？' },
      { role: 'assistant', content: '# RAG\n\n检索增强生成。' }
    ]
    const md = buildKbAskSessionMarkdown(session, messages)
    expect(md).toContain('> 什么是 RAG？')
    expect(md).toContain('# RAG')
    expect(md).toContain('检索增强生成。')
  })

  it('assistant 来源按文档标题去重输出', () => {
    const messages: KbAskMessage[] = [
      {
        role: 'assistant',
        content: '回答',
        sources: [
          { chunkId: 'c1', docId: 'd1', docTitle: '文档A', content: '...' },
          { chunkId: 'c2', docId: 'd2', docTitle: '文档A', content: '...' },
          { chunkId: 'c3', docId: 'd3', docTitle: '文档B', content: '...' }
        ]
      }
    ]
    const md = buildKbAskSessionMarkdown(session, messages)
    expect(md).toContain('[1] 文档A')
    expect(md).toContain('[2] 文档B')
    expect(md).not.toContain('[3] 文档A')
  })

  it('空内容消息仍输出角色标题，无来源块', () => {
    const messages: KbAskMessage[] = [{ role: 'assistant', content: '' }]
    const md = buildKbAskSessionMarkdown(session, messages)
    expect(md).toContain('## 🤖 助手')
    expect(md).not.toContain('参考来源')
  })
})

describe('buildConversationHtml', () => {
  // @slow：动态 import react-dom/server 与渲染管线，冷加载实测可到 9s；
  // 只给这一条局部 30s，文件内其余用例仍受全局默认 5s 约束，断言语义不变。
  it('输出自包含文档结构并过滤消息中的脚本注入', { timeout: 30_000 }, async () => {
    // 动态导入：该模块依赖 react-dom/server 与 Markdown 渲染管线
    const { buildConversationHtml } = await import('../src/renderer/src/utils/export-html')
    const html = await buildConversationHtml(conv, [
      msg({ id: 'u1', role: 'user', content: '正常问题 <script>alert(1)</script> 结尾' }),
      msg({
        id: 'a1',
        role: 'assistant',
        content: '## 回答\n\n正文',
        sources: [
          { chunkId: '1', docId: 'd1', docTitle: '手册', content: '' },
          {
            chunkId: 'w1',
            docId: 'https://a.example.com/x',
            docTitle: '网页标题',
            content: '',
            url: 'https://a.example.com/x',
            kind: 'web'
          }
        ]
      })
    ], '小助手')

    expect(html.startsWith('<!doctype html>')).toBe(true)
    expect(html).toContain('<title>测试会话</title>')
    expect(html).toContain('小助手')
    expect(html).toContain('手册')
    // 网页来源导出后仍是可点链接（不丢 URL）
    expect(html).toContain('href="https://a.example.com/x"')
    expect(html).toContain('网页标题')
    expect(html).toContain('回答')
    // 关键安全断言：消息正文里的裸 <script> 不得作为标签存活
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('alert(1)</script>')
  })
})

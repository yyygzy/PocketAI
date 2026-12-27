// Agent 引擎纯函数测试（上下文重建 / 附件注入 / 工具结果压缩 / 死循环签名 / 历史摘要）
//
// 覆盖 src/main/agent/engine.ts 的导出纯函数：
// - buildContext：DB 历史 → LLM 上下文（P0 回归：工具轮后的 assistant 最终回答必须进上下文；
//   中止/出错残留的悬空 tool_calls 必须剥离，避免严格 OpenAI 兼容端 400）
// - injectAttachments：文本/图片附件注入
// - compressToolResult：工具结果智能压缩
// - computeToolSignature：工具调用签名（排序无关性）
// - buildHistorySummary：规则摘要
//
// 策略：engine.ts 顶层 import 重依赖（providerManager/dbService/ragService/toolRegistry 等），
// 全部 mock 掉避免模块加载初始化；被测函数本身均为纯函数。
// §232 起引擎会经 agent/tool-output-offload 拉进 portable（顶层算 APP_ROOT 要用 app.isPackaged）
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))

import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/main/db/database', () => ({ dbService: { getHandle: () => ({}) } }))
vi.mock('../src/main/db/must-get', () => ({ mustGet: () => null }))
vi.mock('../src/main/providers/manager', () => ({
  providerManager: { getAdapter: () => ({ streamChat: async () => ({ content: '' }) }) }
}))
vi.mock('../src/main/knowledge/rag', () => ({
  ragService: { retrieve: async () => ({ chunks: [] }), buildContext: () => '' }
}))
vi.mock('../src/main/tools/registry', () => ({
  toolRegistry: {
    filterByPermissions: () => [],
    formatForPrompt: () => '',
    classify: () => ({ decision: 'deny', reason: 'UNKNOWN_TOOL' }),
    execute: async () => ({ toolCallId: '', name: '', content: '', isError: true }),
    getSchema: () => undefined
  },
  // badArgsError 为纯字符串函数，与 src/main/tools/registry.ts 实现保持一致；
  // 此处锁定统一格式契约（code=BAD_ARGS 供 engine 的修正引导检测识别）。
  badArgsError: (argsJson: string, detail: string) => {
    const raw = argsJson ? argsJson.slice(0, 200) : '(空)'
    return JSON.stringify({
      ok: false,
      code: 'BAD_ARGS',
      error: `参数 JSON 解析失败：${detail}\n原始参数：${raw}\n请修正 JSON 格式（确保引号、逗号、括号正确）后重新调用该工具，不要使用相同的错误参数。`
    })
  }
}))
vi.mock('../src/main/tools/fs-tools', () => ({
  getWorkspaceDir: () => '',
  resolveWorkspacePath: (p: string) => p
}))
// engine 的审批预览会拉起 shell-config → app-config → portable/electron 链；纯函数测试用不到，整体打桩
vi.mock('../src/main/tools/shell-tools', () => ({ findDangerRanges: () => [] }))
vi.mock('../src/main/assistant/skills', () => ({ buildSkillsContext: () => '' }))
// engine 新增的智能标题编排会拉起 app-config/portable/electron 链；纯函数测试用不到，整体打桩
vi.mock('../src/main/conversation/title-gen', () => ({ runFirstMessageTitle: () => {} }))
// engine 间接经 usage-service → app-config.repo → portable/electron 链；纯函数测试用不到，整体打桩
vi.mock('../src/main/db/repositories/app-config.repo', () => ({ appConfigRepo: {} }))

import type { MessageRecord, ChatAttachment, ToolCall, ToolResult, ToolSchema } from '../src/shared/types'
import type { AdapterChatMessage } from '../src/main/providers/types'
import {
  buildContext,
  stripToolCallsFromContext,
  compressToolResult,
  compressToolResultByTokens,
  computeToolSignature,
  buildHistorySummary,
  shouldSkipPlanning,
  buildReplanPrompt,
  estimateTokens,
  cutToTokens,
  resolveAgentToolPermissions,
  ensureProtocolPrompt,
  countMcpHeldBack,
  extractKbSearchSources,
  extractWebSearchSources,
  mergeSources,
  wrapUntrusted,
  UNTRUSTED_START,
  UNTRUSTED_END
} from '../src/main/agent/engine'
import {
  injectAttachments,
  appendTextAttachments,
  buildImageParts,
  capTextAttachments
} from '../src/main/chat/context-attachments'
import { badArgsError } from '../src/main/tools/registry'
import { renderDeepText } from '../src/main/search/deep'

let seq = 0
function msg(partial: Partial<MessageRecord> & { role: MessageRecord['role']; content: string }): MessageRecord {
  seq++
  return {
    id: `m${seq}`,
    conversationId: 'c1',
    provider: null,
    model: null,
    parentId: null,
    createdAt: seq,
    status: 'done',
    ...partial
  }
}

function toolMsg(toolCallId: string, name: string, content = '工具结果'): MessageRecord {
  const tr: ToolResult = { toolCallId, name, content, isError: false }
  return msg({ role: 'tool', content: JSON.stringify(tr) })
}

function toolCalls(id: string, name = 'web_search', args = '{"q":"test"}'): string {
  const calls: ToolCall[] = [{ id, type: 'function', function: { name, arguments: args } }]
  return JSON.stringify(calls)
}

describe('buildContext — 工具轮 assistant 消息还原（P0 回归）', () => {
  it('单轮多步 Agent：tool 之后的最终回答进上下文，不再被跳过', () => {
    const history = [
      msg({ role: 'user', content: '帮我查X' }),
      msg({ role: 'assistant', content: '', toolCalls: toolCalls('tc1') }),
      toolMsg('tc1', 'web_search', '搜索结果...'),
      msg({ role: 'assistant', content: 'X 的查询结果是...' })
    ]
    const out = buildContext(history)
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(out[3]!.content).toBe('X 的查询结果是...')
  })

  it('两轮 Agent 对话：第二轮上下文包含第一轮完整问答，角色交替合法', () => {
    const history = [
      msg({ role: 'user', content: '第一问' }),
      msg({ role: 'assistant', content: '', toolCalls: toolCalls('tc1') }),
      toolMsg('tc1', 'web_search'),
      msg({ role: 'assistant', content: '第一答' }),
      msg({ role: 'user', content: '第二问' })
    ]
    const out = buildContext(history)
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user'])
    // tool 消息后必须紧跟 assistant，不能直接跟 user（严格 API 校验）
    expect(out[2]!.role === 'tool' && out[3]!.role === 'assistant').toBe(true)
  })
})

describe('buildContext — 悬空 tool_calls 剥离', () => {
  it('部分 tool_call 有结果：仅保留已应答的调用', () => {
    const calls: ToolCall[] = [
      { id: 'tc1', type: 'function', function: { name: 'web_search', arguments: '{"q":"a"}' } },
      { id: 'tc2', type: 'function', function: { name: 'calculator', arguments: '1+1' } }
    ]
    const history = [
      msg({ role: 'user', content: '问' }),
      msg({ role: 'assistant', content: '', toolCalls: JSON.stringify(calls) }),
      toolMsg('tc1', 'web_search'),
      msg({ role: 'assistant', content: '答' })
    ]
    const out = buildContext(history)
    const asst = out[1]!
    expect(asst.tool_calls).toHaveLength(1)
    expect(asst.tool_calls![0]!.id).toBe('tc1')
  })

  it('tool_calls 全部无结果（中止残留）：整体剥离，消息降级为纯文本 assistant', () => {
    const history = [
      msg({ role: 'user', content: '问' }),
      msg({ role: 'assistant', content: '部分思考', toolCalls: toolCalls('tc9') }),
      msg({ role: 'user', content: '下一问' })
    ]
    const out = buildContext(history)
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(out[1]!.tool_calls).toBeUndefined()
    expect(out[1]!.content).toBe('部分思考')
  })

  it('tool 结果消息存在但 toolCallId 不匹配：对应调用被剥离', () => {
    const history = [
      msg({ role: 'user', content: '问' }),
      msg({ role: 'assistant', content: '', toolCalls: toolCalls('tcA') }),
      toolMsg('tcB', 'web_search')
    ]
    const out = buildContext(history)
    expect(out[1]!.tool_calls).toBeUndefined()
  })
})


describe('stripToolCallsFromContext — 进入文本协议时清空上下文里的 tool_calls', () => {
  const hist = () =>
    [
      { id: 'u1', conversationId: 'c', role: 'user', content: '现在几点', status: 'done' },
      {
        id: 'a1',
        conversationId: 'c',
        role: 'assistant',
        content: '我查一下',
        status: 'done',
        toolCalls: JSON.stringify([{ id: 'tc1', type: 'function', function: { name: 'time_now', arguments: '{}' } }])
      },
      { id: 't1', conversationId: 'c', role: 'tool', content: '{"toolCallId":"tc1","content":"18:00"}', status: 'done' }
    ] as never

  it('前置事实：buildContext 会把已应答的 assistant.tool_calls 还原回来', () => {
    const out = buildContext(hist(), 'sys')
    const asst = out.find((m) => m.role === 'assistant')!
    expect(asst.tool_calls).toHaveLength(1)
  })

  it('抹掉之后：assistant 只剩文本，user/tool/system 一条不少（不支持 tools 的端点才不会继续 400）', () => {
    const out = buildContext(hist(), 'sys')
    stripToolCallsFromContext(out)
    expect(out.every((m) => m.tool_calls === undefined)).toBe(true)
    expect(out.filter((m) => m.role === 'assistant')).toHaveLength(1)
    expect(out.filter((m) => m.role === 'tool')).toHaveLength(1)
    expect(out[0]!.role).toBe('system')
  })

  it('没有 tool_calls 的上下文原样返回（幂等、不误删字段）', () => {
    const msgs: AdapterChatMessage[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'u' },
      { role: 'assistant', content: 'a' }
    ]
    stripToolCallsFromContext(msgs)
    expect(msgs).toEqual([
      { role: 'system', content: 's' },
      { role: 'user', content: 'u' },
      { role: 'assistant', content: 'a' }
    ])
  })
})

describe('buildContext — 基础行为', () => {
  it('systemPrompt 非空时插入 system 消息，空串/空白不插入', () => {
    const history = [msg({ role: 'user', content: '你好' })]
    expect(buildContext(history, 'sys')[0]!.role).toBe('system')
    expect(buildContext(history, '  ')[0]!.role).toBe('user')
    expect(buildContext(history)[0]!.role).toBe('user')
  })

  it('status 非 done 的消息被跳过', () => {
    const history = [
      msg({ role: 'user', content: '问' }),
      msg({ role: 'assistant', content: '流式中', status: 'streaming' as MessageRecord['status'] }),
      msg({ role: 'assistant', content: '失败', status: 'error' as MessageRecord['status'] })
    ]
    const out = buildContext(history)
    expect(out).toHaveLength(1)
    expect(out[0]!.content).toBe('问')
  })

  it('tool 消息找不到匹配的 assistant.tool_calls 时跳过（避免 API 报错）', () => {
    const history = [
      msg({ role: 'user', content: '问' }),
      msg({ role: 'assistant', content: '直接回答' }),
      toolMsg('tcX', 'web_search'),
      msg({ role: 'user', content: '再问' })
    ]
    const out = buildContext(history)
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
  })

  it('仅最后一条带图 user 消息携带 base64，更早的图片用占位符', () => {
    const img = (name: string): ChatAttachment => ({ type: 'image', name, data: `data:image/png;base64,${name}`, mimeType: 'image/png', size: 100 })
    const history = [
      msg({ role: 'user', content: '看图1', attachments: [img('old')] }),
      msg({ role: 'assistant', content: '图1描述' }),
      msg({ role: 'user', content: '看图2', attachments: [img('new')] })
    ]
    const out = buildContext(history)
    const early = out[0]!
    const latest = out[2]!
    expect(typeof early.content).toBe('string')
    expect(String(early.content)).toContain('[图片: old]')
    expect(Array.isArray(latest.content)).toBe(true)
    const parts = latest.content as Array<{ type: string }>
    expect(parts.some((p) => p.type === 'image_url')).toBe(true)
  })
})

describe('injectAttachments', () => {
  it('文本附件追加到最后一条 user 消息', () => {
    const messages: AdapterChatMessage[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: '问题' }
    ]
    const atts: ChatAttachment[] = [{ type: 'text', name: 'a.txt', data: '附件内容', mimeType: 'text/plain', size: 12 }]
    injectAttachments(messages, atts)
    expect(messages[1]!.content).toContain('问题')
    expect(messages[1]!.content).toContain('--- a.txt ---')
    expect(messages[1]!.content).toContain('附件内容')
  })

  it('图片附件构建 multimodal content', () => {
    const messages: AdapterChatMessage[] = [{ role: 'user', content: '看图' }]
    const atts: ChatAttachment[] = [{ type: 'image', name: 'p.png', data: 'data:image/png;base64,xxx', mimeType: 'image/png', size: 100 }]
    injectAttachments(messages, atts)
    const parts = messages[0]!.content as Array<{ type: string }>
    expect(Array.isArray(parts)).toBe(true)
    expect(parts[0]!.type).toBe('text')
    expect(parts[1]!.type).toBe('image_url')
  })

  it('无附件时不动消息', () => {
    const messages: AdapterChatMessage[] = [{ role: 'user', content: '原样' }]
    injectAttachments(messages, undefined)
    expect(messages[0]!.content).toBe('原样')
  })

  // 真实顺序：chat-service 先用 buildContext（按 DB 里的 attachments）还原成 multimodal，
  // 再对最后一条 user 消息调 injectAttachments(payload.attachments)。旧实现第二次重建时
  // 把数组 content 当"非字符串"，text part 变成空串——带图片时用户的文字提示被静默丢掉。
  it('已是 multimodal 的消息二次注入不再清空文字', () => {
    const atts: ChatAttachment[] = [
      { type: 'text', name: 'a.txt', data: '附件内容', mimeType: 'text/plain', size: 12 },
      { type: 'image', name: 'p.png', data: 'data:image/png;base64,xxx', mimeType: 'image/png', size: 100 }
    ]
    const already = buildImageParts(appendTextAttachments('请描述这张截图', [atts[0]!]), [atts[1]!])
    const messages: AdapterChatMessage[] = [{ role: 'user', content: already }]
    injectAttachments(messages, atts)
    const parts = messages[0]!.content as Array<{ type: string; text?: string }>
    expect(parts[0]).toEqual({ type: 'text', text: '请描述这张截图\n\n--- a.txt ---\n附件内容' })
    expect(parts.filter((p) => p.type === 'image_url')).toHaveLength(1)
  })

  it('P0-1：buildContext 已还原文本附件时，injectAttachments 不再重复追加（幂等）', () => {
    const atts: ChatAttachment[] = [
      { type: 'text', name: 'a.txt', data: '附件内容', mimeType: 'text/plain', size: 12 }
    ]
    const messages: AdapterChatMessage[] = [
      { role: 'user', content: appendTextAttachments('问题', atts) }
    ]
    injectAttachments(messages, atts)
    expect(messages[0]!.content).toBe('问题\n\n--- a.txt ---\n附件内容')
  })
})

describe('appendTextAttachments — 文本附件拼接（收口层）', () => {
  it('空附件返回原文', () => {
    expect(appendTextAttachments('原文', [])).toBe('原文')
  })

  it('多附件按顺序拼接为 --- name --- 区块', () => {
    const atts: ChatAttachment[] = [
      { type: 'text', name: 'a.txt', data: '内容A', mimeType: 'text/plain', size: 3 },
      { type: 'text', name: 'b.md', data: '内容B', mimeType: 'text/markdown', size: 3 }
    ]
    const out = appendTextAttachments('原文', atts)
    expect(out).toBe('原文\n\n--- a.txt ---\n内容A\n\n--- b.md ---\n内容B')
  })

  it('P0-1：capTextAttachments 按预算截断正文，预算耗尽后的附件只留省略提示', () => {
    const atts: ChatAttachment[] = [
      { type: 'text', name: 'a.txt', data: '甲'.repeat(100), mimeType: 'text/plain', size: 100 },
      { type: 'text', name: 'b.txt', data: '乙'.repeat(100), mimeType: 'text/plain', size: 100 },
      { type: 'image', name: 'p.png', data: 'data:image/png;base64,xxx', mimeType: 'image/png', size: 100 }
    ]
    const capped = capTextAttachments(atts, 100)
    expect(capped[0]!.data).toBe('甲'.repeat(100))
    expect(capped[1]!.data).toContain('省略')
    expect(capped[2]!.data).toBe('data:image/png;base64,xxx')
    expect(atts[1]!.data).toBe('乙'.repeat(100)) // 不修改入参
  })
})

describe('buildImageParts — 图片 multimodal parts（收口层）', () => {
  it('text 在前，图片映射为 image_url', () => {
    const atts: ChatAttachment[] = [
      { type: 'image', name: 'p1.png', data: 'data:image/png;base64,1', mimeType: 'image/png', size: 1 },
      { type: 'image', name: 'p2.png', data: 'data:image/png;base64,2', mimeType: 'image/png', size: 1 }
    ]
    const parts = buildImageParts('看图', atts)
    expect(parts).toHaveLength(3)
    expect(parts[0]).toEqual({ type: 'text', text: '看图' })
    expect(parts[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,1' } })
    expect(parts[2]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,2' } })
  })
})

describe('badArgsError — BAD_ARGS 统一错误收口', () => {
  it('{ok:false,code:BAD_ARGS} + 原始参数 + 修正引导', () => {
    const out = badArgsError('{"q":"x"', 'Unexpected end')
    const payload = JSON.parse(out)
    expect(payload.ok).toBe(false)
    expect(payload.code).toBe('BAD_ARGS')
    expect(payload.error).toContain('参数 JSON 解析失败：Unexpected end')
    expect(payload.error).toContain('原始参数：{"q":"x"')
    expect(payload.error).toContain('不要使用相同的错误参数')
  })

  it('空参数显示 (空)；超长参数截断到 200 字符', () => {
    expect(badArgsError('', 'err')).toContain('原始参数：(空)')
    const long = 'x'.repeat(300)
    const out = badArgsError(long, 'err')
    expect(out).toContain('原始参数：' + 'x'.repeat(200))
    expect(out).not.toContain('x'.repeat(201))
  })
})

describe('shouldSkipPlanning — 规划跳过启发式', () => {
  it('无可用工具：无论输入长短都跳过（规划无意义）', () => {
    expect(shouldSkipPlanning('帮我分析这份财报数据并给出详细建议', 0)).toBe(true)
    expect(shouldSkipPlanning('你好', 0)).toBe(true)
  })

  it('有工具 + 短单行输入：跳过（问候/闲聊/一句话问答）', () => {
    expect(shouldSkipPlanning('你好', 3)).toBe(true)
    expect(shouldSkipPlanning('今天天气怎么样？', 3)).toBe(true)
  })

  it('有工具 + 短多行输入：不跳过（可能是贴了代码/多行任务）', () => {
    expect(shouldSkipPlanning('看下这段代码\nfor(;;){}', 3)).toBe(false)
  })

  it('有工具 + 长输入：不跳过', () => {
    const long = '帮我分析下面的销售数据，按地区汇总，找出增长最快的三类产品，并给出下季度备货建议'
    expect(long.length).toBeGreaterThanOrEqual(30)
    expect(shouldSkipPlanning(long, 3)).toBe(false)
  })

  it('边界：trim 后 29 字符跳过，30 字符不跳过', () => {
    expect(shouldSkipPlanning('  ' + 'a'.repeat(29) + '  ', 3)).toBe(true)
    expect(shouldSkipPlanning('a'.repeat(30), 3)).toBe(false)
  })

  // 阶段 3：强档默认不规划，把规划权交回模型自身（外壳不再多一次规划往返）
  it('strong 档：无论输入多复杂都跳过前置规划', () => {
    expect(shouldSkipPlanning('', 0, 'strong')).toBe(true)
    expect(shouldSkipPlanning('你好', 3, 'strong')).toBe(true)
    expect(shouldSkipPlanning('帮我重构整个项目并补齐测试\n分多个模块', 8, 'strong')).toBe(true)
  })

  it('standard / small 档与不传 tier 的旧口径逐项一致（零回归）', () => {
    const cases: Array<[string, number, boolean]> = [
      ['你好', 3, true],
      ['今天天气怎么样？', 3, true],
      ['a'.repeat(30), 3, false],
      ['看下这段代码\nfor(;;){}', 3, false],
      ['随便什么', 0, true]
    ]
    for (const [content, tools, expected] of cases) {
      expect(shouldSkipPlanning(content, tools, 'standard')).toBe(expected)
      expect(shouldSkipPlanning(content, tools, 'small')).toBe(expected)
      expect(shouldSkipPlanning(content, tools)).toBe(expected)
    }
  })
})

describe('compressToolResult', () => {
  it('不超长时原样返回', () => {
    expect(compressToolResult('short', 100)).toBe('short')
  })

  it('极小预算 tailLen 为负：直接截断，不让 slice(-tailLen) 取到错误尾部', () => {
    expect(compressToolResult('ABCDEFGHIJ', 5)).toBe('ABCDE')
    expect(compressToolResult('ABCDEFGHIJ', 0)).toBe('')
  })

  it('deep 6 条清单（<2000）不被压缩层改写，来源 6 条与模型看到的一致', () => {
    const items = Array.from({ length: 6 }, (_, i) => ({
      title: `第${i + 1}条搜索结果标题`.padEnd(30, '标'),
      url: `https://site${i + 1}.example.com/path/to/article-${i + 1}`,
      snippet: '摘'.repeat(300),
      ...(i < 3 ? { content: '正'.repeat(1200) } : {})
    }))
    const rendered = renderDeepText(items, 3)
    // 实测 1628 字符：在 2000 压缩层阈值之下，压缩函数必须原样返回
    expect(rendered.text.length).toBeLessThan(2000)
    expect(compressToolResult(rendered.text, 2000)).toBe(rendered.text)
    const sources = extractWebSearchSources('web_search', rendered.text)
    expect(sources).toHaveLength(6)
    expect(sources.map((s) => s.url)).toEqual(items.map((i) => i.url))
  })

  it('JSON 数组超长：保留前 3 项 + 总数提示', () => {
    const arr = Array.from({ length: 50 }, (_, i) => ({ id: i, name: `item-${i}-padding` }))
    const out = compressToolResult(JSON.stringify(arr), 500)
    expect(out).toContain('数组共 50 项')
    expect(out).toContain('item-0')
    expect(out).not.toContain('item-49')
  })

  it('JSON 对象超长：保留字段摘要 + 截断正文', () => {
    const obj: Record<string, string> = {}
    for (let i = 0; i < 30; i++) obj[`field${i}`] = `value-${i}-` + 'x'.repeat(50)
    const out = compressToolResult(JSON.stringify(obj), 400)
    expect(out).toContain('30 个字段')
  })

  it('纯文本超长：保留首段 + 末段 + 省略提示', () => {
    const text = 'A'.repeat(600) + 'B'.repeat(600)
    const out = compressToolResult(text, 500)
    expect(out).toContain('中间已省略')
    expect(out.startsWith('A')).toBe(true)
    expect(out.endsWith('B')).toBe(true)
  })
})

describe('compressToolResultByTokens', () => {
  it('预算内原样返回（不改写短结果）', () => {
    const short = '工具结果'.repeat(10)
    expect(compressToolResultByTokens(short, 1000)).toBe(short)
  })

  it('中文/ASCII 同预算下的字符数不同：中文按 0.7 token/字 折算', () => {
    // 预算 100 token：中文约可放 100/0.7≈142 字，ASCII 约可放 400 字符
    const cjk = compressToolResultByTokens('中'.repeat(1000), 100)
    const ascii = compressToolResultByTokens('a'.repeat(1000), 100)
    // 两者都被截断且校准 token 不超预算
    expect(cjk.length).toBeLessThan(1000)
    expect(ascii.length).toBeLessThan(1000)
    expect(estimateTokens(cjk)).toBeLessThanOrEqual(100)
    expect(estimateTokens(ascii)).toBeLessThanOrEqual(100)
    // 同一预算下 ASCII 保留的字符数明显多于中文（4 字符/token vs 0.7 字/token）
    expect(ascii.length).toBeGreaterThan(cjk.length * 2)
  })

  it('校准系数放大估算 token：factor=2 时同一预算下保留的字符数更少', () => {
    const content = 'a'.repeat(4000)
    const plain = compressToolResultByTokens(content, 200, 1)
    const calibrated = compressToolResultByTokens(content, 200, 2)
    // 系数越大，同一段文本算作越多 token，预算内能留下的字符越少
    expect(calibrated.length).toBeLessThan(plain.length)
    // 校准后 token（估算 × factor，向上取整）不超预算
    expect(Math.ceil(estimateTokens(calibrated) * 2)).toBeLessThanOrEqual(200)
  })

  it('极小预算退化为前缀截断，不超预算', () => {
    const out = compressToolResultByTokens('a'.repeat(100), 3, null)
    expect(estimateTokens(out)).toBeLessThanOrEqual(3)
  })
})

describe('computeToolSignature', () => {
  const tc = (id: string, name: string, args: string): ToolCall => ({
    id, type: 'function', function: { name, arguments: args }
  })

  it('相同调用集合不同顺序 → 相同签名', () => {
    const a = [tc('1', 'web_search', '{"q":"a"}'), tc('2', 'calculator', '1+1')]
    const b = [tc('3', 'calculator', '1+1'), tc('4', 'web_search', '{"q":"a"}')]
    expect(computeToolSignature(a)).toBe(computeToolSignature(b))
  })

  it('参数不同 → 签名不同', () => {
    const a = [tc('1', 'web_search', '{"q":"a"}')]
    const b = [tc('1', 'web_search', '{"q":"b"}')]
    expect(computeToolSignature(a)).not.toBe(computeToolSignature(b))
  })
})

describe('buildHistorySummary', () => {
  it('按角色生成摘要行，非 done 消息跳过', () => {
    const history = [
      msg({ role: 'user', content: '用户的问题' }),
      msg({ role: 'assistant', content: '助手的回答', status: 'streaming' as MessageRecord['status'] }),
      msg({ role: 'assistant', content: '助手的最终回答' })
    ]
    const summary = buildHistorySummary(history)
    expect(summary).toContain('用户: 用户的问题')
    expect(summary).toContain('助手: 助手的最终回答')
    expect(summary).not.toContain('流式中')
  })

  it('工具结果以 工具[名] 格式呈现', () => {
    const history = [
      toolMsg('tc1', 'web_search', '搜索到的内容')
    ]
    const summary = buildHistorySummary(history)
    expect(summary).toContain('工具[web_search]: 搜索到的内容')
  })
})

describe('buildReplanPrompt — 超步数重规划提示', () => {
  it('包含已执行步数与追加预算，引导评估进度', () => {
    const out = buildReplanPrompt(10, 5)
    expect(out).toContain('已执行 10 步')
    expect(out).toContain('追加 5 步预算')
    expect(out).toContain('评估进度')
    expect(out).toContain('直接给出最终回答')
    expect(out).toContain('不要再说“最后一步”后继续调用工具')
  })

  it('参数化：不同步数与预算正确渲染', () => {
    const out = buildReplanPrompt(3, 2)
    expect(out).toContain('已执行 3 步')
    expect(out).toContain('追加 2 步预算')
  })
})

describe('estimateTokens — CJK-aware token 估算', () => {
  it('空串为 0；CJK ≈ 0.7 token/字（真机对照修正原 1.0 高估）', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('你好世界')).toBe(3) // ceil(4 * 0.7)
    expect(estimateTokens('汉'.repeat(20))).toBe(14)
  })

  it('拉丁/数字/符号 ≈ 4 字符/token（向上取整）', () => {
    expect(estimateTokens('abcdefgh')).toBe(2) // 8/4
    expect(estimateTokens('abcde')).toBe(2) // 5/4 → ceil 2
    expect(estimateTokens('a'.repeat(100))).toBe(25)
  })

  it('混合文本按类别分别计数', () => {
    // 4 CJK → 3 + 8 latin → 2 = 5
    expect(estimateTokens('你好世界abcdefgh')).toBe(5)
  })

  it('中文长文本不再高估 43%：5364 字 ≈ 3755 token（真分词 3742）', () => {
    expect(estimateTokens('汉'.repeat(5364))).toBe(3755)
  })
})

describe('cutToTokens — token 预算截断', () => {
  it('预算内原样返回（不追加省略号）', () => {
    expect(cutToTokens('你好', 10)).toBe('你好')
    expect(cutToTokens('short', 5)).toBe('short')
    expect(cutToTokens('', 5)).toBe('')
  })

  it('超预算截断并追加省略号，结果不超预算', () => {
    const out = cutToTokens('一二三四五六七八九十', 6)
    expect(out.endsWith('…')).toBe(true)
    expect(estimateTokens(out)).toBeLessThanOrEqual(6)
  })

  it('中文按 0.7 token/字截断：20 汉字预算 10 → 保留 12 字 + …', () => {
    expect(cutToTokens('汉'.repeat(20), 10)).toBe('汉'.repeat(12) + '…')
  })

  it('预算单调性：预算越大结果不减', () => {
    const text = 'a'.repeat(100)
    let prevLen = 0
    for (const budget of [2, 4, 8, 16, 32]) {
      const out = cutToTokens(text, budget)
      expect(out.length).toBeGreaterThanOrEqual(prevLen)
      expect(estimateTokens(out)).toBeLessThanOrEqual(budget)
      prevLen = out.length
    }
  })

  it('边界：预算 0 返回空串；预算 1 只剩省略号；NaN 按 0 处理', () => {
    expect(cutToTokens('abc', 0)).toBe('')
    expect(cutToTokens('你好', 1)).toBe('…')
    expect(cutToTokens('abc', NaN)).toBe('')
  })
})

describe('resolveAgentToolPermissions — 工具授权语义（SEC-3）', () => {
  it('助手显式配置原样生效（含显式 ["*"]）', () => {
    expect(
      resolveAgentToolPermissions(['kb.search', 'time.now'], { hasAssistant: true, isBuiltin: false })
    ).toEqual(['kb.search', 'time.now'])
    expect(
      resolveAgentToolPermissions(['*'], { hasAssistant: true, isBuiltin: false })
    ).toEqual(['*'])
  })

  it('用户助手空配置 = 无工具（导入的助手不再等于全授权）', () => {
    expect(resolveAgentToolPermissions([], { hasAssistant: true, isBuiltin: false })).toEqual([])
    expect(
      resolveAgentToolPermissions(undefined, { hasAssistant: true, isBuiltin: false })
    ).toEqual([])
  })

  it('助手 id 指向已被删除的助手 = 无工具（不因查不到记录而放开全部）', () => {
    expect(resolveAgentToolPermissions(undefined, { hasAssistant: true, isBuiltin: false })).toEqual([])
  })

  it('保留旧的「空即全授权」：未选助手、以及内置助手', () => {
    expect(resolveAgentToolPermissions([], { hasAssistant: false, isBuiltin: false })).toEqual(['*'])
    expect(resolveAgentToolPermissions(undefined, { hasAssistant: false, isBuiltin: false })).toEqual(['*'])
    expect(resolveAgentToolPermissions([], { hasAssistant: true, isBuiltin: true })).toEqual(['*'])
  })
})

describe('wrapUntrusted — 外部内容定界（SEC-12）', () => {
  it('包裹成定界段', () => {
    const out = wrapUntrusted('页面正文')
    expect(out.startsWith(UNTRUSTED_START)).toBe(true)
    expect(out.endsWith(UNTRUSTED_END)).toBe(true)
    expect(out).toContain('页面正文')
  })

  it('幂等：重复包裹不产生嵌套', () => {
    const once = wrapUntrusted('x')
    expect(wrapUntrusted(once)).toBe(once)
  })

  it('空内容也有稳定形状（不缺闭合标签）', () => {
    expect(wrapUntrusted('')).toBe(`${UNTRUSTED_START}\n\n${UNTRUSTED_END}`)
  })

  it('buildContext 复原历史工具结果时加定界，且不改动传入记录', () => {    const history = [
      msg({ role: 'user', content: '查一下' }),
      msg({ role: 'assistant', content: '', toolCalls: toolCalls('c1') }),
      toolMsg('c1', 'web_fetch', '来自网页的正文')
    ]
    const ctx = buildContext(history)
    const toolEntry = ctx.find((m) => m.role === 'tool')
    const toolContent = typeof toolEntry?.content === 'string' ? toolEntry.content : ''
    expect(toolContent.startsWith(UNTRUSTED_START)).toBe(true)
    expect(toolContent).toContain('来自网页的正文')
    // DB 侧原文不被污染：重放第二次仍是单层包裹（幂等由包装函数保证）
    expect(history[2]!.content).toContain('来自网页的正文')
    expect(history[2]!.content).not.toContain(UNTRUSTED_START)
  })
})

describe('kb_search 引用来源归集（SEC-29）', () => {
  it('解析工具结果里的片段为 MessageSource', () => {
    const content = JSON.stringify({
      query: '向量检索',
      results: [
        { docId: 'd1', chunkId: 'c1', docTitle: '设计文档', content: '片段一', score: 0.9 },
        { docId: 'd2', chunkId: 'c2', docTitle: '手册', content: '片段二' }
      ]
    })
    expect(extractKbSearchSources('kb_search', content)).toEqual([
      { chunkId: 'c1', docId: 'd1', docTitle: '设计文档', content: '片段一', score: 0.9 },
      // 工具结果里没有分数时不补 0、不造值：键就不写，渲染层据此不显示徽标
      { chunkId: 'c2', docId: 'd2', docTitle: '手册', content: '片段二' }
    ])
  })

  it('工具结果里的 kbId/seq 原样带进来源（缺了就没有跳转入口）', () => {
    const content = JSON.stringify({
      results: [
        { docId: 'd1', chunkId: 'c1', kbId: 'kbA', seq: 0, docTitle: 'T', content: 'x' },
        { docId: 'd2', chunkId: 'c2', docTitle: 'T', content: 'y' }
      ]
    })
    const out = extractKbSearchSources('kb_search', content)
    // seq=0 是真序号，不能被"值为假"当成缺字段
    expect(out[0]).toEqual({ chunkId: 'c1', docId: 'd1', docTitle: 'T', content: 'x', kbId: 'kbA', seq: 0 })
    // 老形状（无 kbId/seq）仍解析成功，只是不写这两个键
    expect(out[1]).toEqual({ chunkId: 'c2', docId: 'd2', docTitle: 'T', content: 'y' })
  })

  it('非 kb_search 工具、出错结果、畸形 JSON、缺字段都不产出来源', () => {
    const ok = JSON.stringify({ results: [{ docId: 'd', chunkId: 'c', content: 'x' }] })
    expect(extractKbSearchSources('web_search', ok)).toEqual([])
    expect(extractKbSearchSources('kb_search', ok, true)).toEqual([])
    expect(extractKbSearchSources('kb_search', 'not json')).toEqual([])
    expect(extractKbSearchSources('kb_search', JSON.stringify({ note: '未检索到' }))).toEqual([])
    expect(
      extractKbSearchSources('kb_search', JSON.stringify({ results: [{ docId: 'd' }] }))
    ).toEqual([])
  })

  it('合并按 chunkId 去重，首轮注入优先，总数封顶', () => {
    const first = [{ chunkId: 'c1', docId: 'd1', docTitle: 'T1', content: 'a' }]
    const merged = mergeSources(first, [
      { chunkId: 'c1', docId: 'd1', docTitle: '改过的标题', content: 'a' },
      { chunkId: 'c2', docId: 'd2', docTitle: 'T2', content: 'b' }
    ])
    expect(merged.map((s) => s.chunkId)).toEqual(['c1', 'c2'])
    expect(merged[0]!.docTitle).toBe('T1')

    const many = Array.from({ length: 30 }, (_, i) => ({
      chunkId: `x${i}`,
      docId: 'd',
      docTitle: 'T',
      content: 'c'
    }))
    expect(mergeSources([], many)).toHaveLength(12)
  })
})
describe('web_search / web_fetch 引用来源归集（P1 来源展示）', () => {
  it('web_search 成功 → 每条产 kind=web、带 url 与摘要', () => {
    const content = JSON.stringify({
      query: 'q',
      results: [
        { title: '标题一', url: 'https://a.example.com/x', snippet: '摘要一' },
        { title: '标题二', url: 'https://b.example.com/y', snippet: '摘要二' }
      ]
    })
    expect(extractWebSearchSources('web_search', content)).toEqual([
      {
        chunkId: 'web:https://a.example.com/x',
        docId: 'https://a.example.com/x',
        docTitle: '标题一',
        content: '摘要一',
        url: 'https://a.example.com/x',
        kind: 'web'
      },
      {
        chunkId: 'web:https://b.example.com/y',
        docId: 'https://b.example.com/y',
        docTitle: '标题二',
        content: '摘要二',
        url: 'https://b.example.com/y',
        kind: 'web'
      }
    ])
  })

  it('deep 纯文本清单（[n] 标题 — URL + 摘要/正文）→ 逐条产出来源，摘要优先', () => {
    const text = [
      '深度检索（3 路）：2 条结果，正文 1 条',
      '[1] 标题一 — https://a.example.com/x',
      '摘要：摘要一',
      '正文：正文一',
      '[2] 标题二 — https://b.example.com/y',
      '摘要：摘要二'
    ].join('\n')
    const out = extractWebSearchSources('web_search', text)
    expect(out).toHaveLength(2)
    expect(out[0]).toEqual({
      chunkId: 'web:https://a.example.com/x',
      docId: 'https://a.example.com/x',
      docTitle: '标题一',
      content: '摘要一',
      url: 'https://a.example.com/x',
      kind: 'web'
    })
    expect(out[1]!.content).toBe('摘要二')
  })

  it('deep 文本清单 6 条 → 来源 6 条（与模型看到的一致）；非 http(s)/畸形行跳过', () => {
    const lines = ['深度检索（3 路）：6 条结果，正文 2 条']
    for (let i = 1; i <= 6; i++) {
      lines.push(`[${i}] 标题${i} — https://s${i}.example.com/a`)
      lines.push(`摘要：摘要${i}`)
    }
    lines.push('[7] 非法 — ftp://x.example.com/a')
    lines.push('随机说明行')
    const out = extractWebSearchSources('web_search', lines.join('\n'))
    expect(out).toHaveLength(6)
    expect(out.map((s) => s.url)).toEqual(
      Array.from({ length: 6 }, (_, i) => `https://s${i + 1}.example.com/a`)
    )
    expect(out.every((s) => s.kind === 'web' && s.chunkId === `web:${s.url}`)).toBe(true)
  })

  it('deep 清单里的摘要超长时仍按 400 字截断', () => {
    const long = '正'.repeat(500)
    const out = extractWebSearchSources(
      'web_search',
      `[1] T — https://a.example.com/x\n摘要：${long}`
    )
    expect(out).toHaveLength(1)
    expect(out[0]!.content.length).toBe(400)
  })

  it('web_fetch 成功 → 单条来源（标题缺失时回落 URL）', () => {
    const out = extractWebSearchSources(
      'web_fetch',
      JSON.stringify({ url: 'https://a.example.com/x', title: '', content: '正文' })
    )
    expect(out).toEqual([
      {
        chunkId: 'web:https://a.example.com/x',
        docId: 'https://a.example.com/x',
        docTitle: 'https://a.example.com/x',
        content: '正文',
        url: 'https://a.example.com/x',
        kind: 'web'
      }
    ])
  })

  it('出错结果、非联网工具、畸形文本、非 http(s) URL 都不产出来源', () => {
    const ok = JSON.stringify({ results: [{ title: 'T', url: 'https://a.example.com/x', snippet: 's' }] })
    const deep = '[1] T — https://a.example.com/x\n摘要：s'
    expect(extractWebSearchSources('web_search', ok, true)).toEqual([])
    expect(extractWebSearchSources('web_search', deep, true)).toEqual([])
    expect(extractWebSearchSources('web_search', 'not json')).toEqual([])
    expect(extractWebSearchSources('kb_search', ok)).toEqual([])
    expect(
      extractWebSearchSources(
        'web_search',
        JSON.stringify({ results: [{ title: 'T', url: 'javascript:alert(1)', snippet: 's' }] })
      )
    ).toEqual([])
    expect(extractWebSearchSources('web_search', '[1] 危险 — javascript:alert(1)')).toEqual([])
    // 未启用信封（{ok:false, error}）没有 results，同样不产出来源
    expect(
      extractWebSearchSources('web_search', JSON.stringify({ ok: false, error: 'WEB_SEARCH_DISABLED' }))
    ).toEqual([])
  })

  it('并入 mergeSources：同一 URL 去重，总数仍封顶 12', () => {
    const one = extractWebSearchSources(
      'web_search',
      JSON.stringify({ results: [{ title: 'T', url: 'https://a.example.com/x', snippet: 's' }] })
    )
    const merged = mergeSources([], [
      ...one,
      ...extractWebSearchSources(
        'web_search',
        JSON.stringify({ results: [{ title: '同页', url: 'https://a.example.com/x', snippet: 's2' }] })
      )
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0]!.docTitle).toBe('T')

    const many = Array.from({ length: 30 }, (_, i) =>
      extractWebSearchSources(
        'web_search',
        JSON.stringify({ results: [{ title: `T${i}`, url: `https://s${i}.example.com/a`, snippet: 's' }] })
      )[0]!
    )
    expect(mergeSources([], many)).toHaveLength(12)
  })
})
describe('ensureProtocolPrompt — 文本协议段注入（自动降级与显式开关共用）', () => {
  const tool = (name: string): ToolSchema => ({
    id: `builtin.${name}`,
    name,
    description: `工具 ${name}`,
    parameters: { type: 'object', properties: {} },
    source: 'builtin'
  })
  const sys = (content: string): AdapterChatMessage => ({ role: 'system', content })

  it('注入一次即带协议段与工具清单', () => {
    const messages = [sys('你是 Agent'), sys('不该被动')]
    expect(ensureProtocolPrompt(messages, [tool('time_now')])).toBe(true)
    expect(messages[0]!.content).toContain('## 工具调用协议')
    expect(messages[0]!.content).toContain('time_now')
    expect(messages[1]!.content).toBe('不该被动')
  })

  it('幂等：重复调用不再追加（重试循环每步都会调，重复注入会把这段固定开销翻倍）', () => {
    const messages = [sys('你是 Agent')]
    ensureProtocolPrompt(messages, [tool('time_now')])
    const once = String(messages[0]!.content).length
    expect(ensureProtocolPrompt(messages, [tool('time_now')])).toBe(false)
    expect(String(messages[0]!.content).length).toBe(once)
  })

  it('首条不是 system（或 content 非字符串）时不注入也不报错', () => {
    const noSys: AdapterChatMessage[] = [{ role: 'user', content: 'hi' }]
    expect(ensureProtocolPrompt(noSys, [tool('time_now')])).toBe(false)
    expect(noSys[0]!.content).toBe('hi')
    const parts: AdapterChatMessage[] = [{ role: 'system', content: [{ type: 'text', text: '多模态段' } as never] }]
    expect(ensureProtocolPrompt(parts, [tool('time_now')])).toBe(false)
    const empty: AdapterChatMessage[] = []
    expect(ensureProtocolPrompt(empty, [tool('time_now')])).toBe(false)
  })
})

describe('countMcpHeldBack — 「*」收紧的可观测性', () => {
  const builtin: ToolSchema = { id: 'fs.write', name: 'fs_write', description: '', parameters: {}, source: 'builtin' }
  const mcpA: ToolSchema = { id: 'mcp:s1:read', name: 's1_read', description: '', parameters: {}, source: 'mcp' }
  const mcpB: ToolSchema = { id: 'mcp:s2:search', name: 's2_search', description: '', parameters: {}, source: 'mcp' }
  const all = [builtin, mcpA, mcpB]

  it('「*」下所有 MCP 都算被挡（内置不计）', () => {
    expect(countMcpHeldBack(['*'], all)).toBe(2)
  })

  it('已显式点名的 MCP 不算被挡', () => {
    expect(countMcpHeldBack(['*', mcpA.id], all)).toBe(1)
  })

  it('非「*」授权一律返回 0（那是逐条勾选的语义，不存在"被规则挡下"）', () => {
    expect(countMcpHeldBack([builtin.id], all)).toBe(0)
    expect(countMcpHeldBack([], all)).toBe(0)
  })

  it('没有 MCP 工具时是 0，提示不该出现', () => {
    expect(countMcpHeldBack(['*'], [builtin])).toBe(0)
  })
})

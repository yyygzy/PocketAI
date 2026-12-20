// snippet-slash 纯函数测试
import { describe, it, expect } from 'vitest'
import {
  getSnippetTrigger,
  snippetToCommand,
  filterSnippetCommands,
  buildBuiltinSlashCommands,
  snippetSlashSlug,
  buildSlashSnippetCommands,
  SLASH_SLUG_MAX_CHARS
} from '../src/renderer/src/utils/snippet-slash'

describe('getSnippetTrigger — 触发识别', () => {
  it('行首 / 触发', () => {
    expect(getSnippetTrigger('/abc')).toEqual({ trigger: '/', query: 'abc', startPos: 0 })
  })

  it('空白后 / 触发', () => {
    expect(getSnippetTrigger('hello /abc')).toEqual({ trigger: '/', query: 'abc', startPos: 6 })
  })

  it('行首 # 触发', () => {
    expect(getSnippetTrigger('#abc')).toEqual({ trigger: '#', query: 'abc', startPos: 0 })
  })

  it('空白后 # 触发', () => {
    expect(getSnippetTrigger('hello #abc')).toEqual({ trigger: '#', query: 'abc', startPos: 6 })
  })

  it('行中 / 不触发（路径）', () => {
    expect(getSnippetTrigger('hello/abc')).toBeNull()
  })

  it('行中 # 不触发（标签）', () => {
    expect(getSnippetTrigger('hello#abc')).toBeNull()
  })

  it('空查询', () => {
    expect(getSnippetTrigger('/')).toEqual({ trigger: '/', query: '', startPos: 0 })
    expect(getSnippetTrigger('#')).toEqual({ trigger: '#', query: '', startPos: 0 })
  })

  it('光标在中间时只识别光标前', () => {
    expect(getSnippetTrigger('/abc def', 4)).toEqual({ trigger: '/', query: 'abc', startPos: 0 })
    expect(getSnippetTrigger('/abc def', 5)).toBeNull()
  })

  it('无触发字符', () => {
    expect(getSnippetTrigger('hello')).toBeNull()
    expect(getSnippetTrigger('')).toBeNull()
  })
})

describe('snippetToCommand — 片段转命令', () => {
  it('正确映射字段', () => {
    const s = { id: 's1', title: '翻译', content: '翻译以下内容', isBuiltin: false, createdAt: 0, updatedAt: 0 }
    const cmd = snippetToCommand(s as any)
    expect(cmd).toEqual({ name: 'snippet:s1', label: '翻译', template: '翻译以下内容', kind: 'snippet' })
  })
})

describe('filterSnippetCommands — 过滤', () => {
  const cmds = [
    { name: 'a', label: '总结', template: '请总结', kind: 'builtin' as const },
    { name: 'b', label: '翻译', template: '请翻译', kind: 'snippet' as const },
    { name: 'c', label: '润色', template: '请润色', kind: 'snippet' as const }
  ]

  it('空查询返回全部', () => {
    expect(filterSnippetCommands(cmds, '')).toHaveLength(3)
    expect(filterSnippetCommands(cmds, '  ')).toHaveLength(3)
  })

  it('按 label 过滤', () => {
    expect(filterSnippetCommands(cmds, '总结')).toHaveLength(1)
    expect(filterSnippetCommands(cmds, '翻')).toHaveLength(1)
  })

  it('按 template 过滤', () => {
    expect(filterSnippetCommands(cmds, '润色')).toHaveLength(1)
  })

  it('不区分大小写', () => {
    expect(filterSnippetCommands(cmds, 'ABC')).toHaveLength(0)
  })
})

describe('buildBuiltinSlashCommands — 内置指令', () => {
  it('返回 6 条内置指令', () => {
    const t = (k: string) => k
    const cmds = buildBuiltinSlashCommands(t)
    expect(cmds).toHaveLength(6)
    expect(cmds[0]!.kind).toBe('builtin')
    expect(cmds[0]!.name).toBe('summary')
  })
})

describe('snippetSlashSlug — 标题归一化成 / 指令词', () => {
  it('小写、空白/下划线转 -、只留文字数字与 -', () => {
    expect(snippetSlashSlug('Review PR')).toBe('review-pr')
    expect(snippetSlashSlug('  My_Cmd  ')).toBe('my-cmd')
    expect(snippetSlashSlug('deploy -- prod!')).toBe('deploy-prod')
  })

  it('中文标题也可直接作指令词', () => {
    expect(snippetSlashSlug('翻译 成英文')).toBe('翻译-成英文')
    expect(snippetSlashSlug('代码审查')).toBe('代码审查')
  })

  it('全是标点/空白 → null', () => {
    expect(snippetSlashSlug('')).toBeNull()
    expect(snippetSlashSlug('   ')).toBeNull()
    expect(snippetSlashSlug('！！！')).toBeNull()
  })

  it('超长截断并去掉尾部 -', () => {
    const slug = snippetSlashSlug('a'.repeat(40) + ' tail')
    expect(slug).not.toBeNull()
    expect(slug!.length).toBeLessThanOrEqual(SLASH_SLUG_MAX_CHARS)
  })
})

describe('buildSlashSnippetCommands — 用户片段变 / 指令', () => {
  const base = { isBuiltin: false, createdAt: 0, updatedAt: 0 }
  const mk = (id: string, title: string) => ({ ...base, id, title, content: `内容-${id}` })

  it('标题生成 slashName，原字段保留（name 仍为 snippet:id）', () => {
    const [cmd] = buildSlashSnippetCommands([mk('s1', 'Review PR')] as any)
    expect(cmd).toMatchObject({
      name: 'snippet:s1',
      label: 'Review PR',
      template: '内容-s1',
      kind: 'snippet',
      slashName: 'review-pr'
    })
  })

  it('与内置指令重名时避让：自动加 -2 后缀', () => {
    const [cmd] = buildSlashSnippetCommands([mk('s1', 'Summary')] as any)
    expect(cmd!.slashName).toBe('summary-2')
  })

  it('片段之间重名也依次加 -2 / -3', () => {
    const cmds = buildSlashSnippetCommands([
      mk('s1', 'deploy'),
      mk('s2', 'Deploy'),
      mk('s3', 'deploy')
    ] as any)
    expect(cmds.map((c) => c.slashName)).toEqual(['deploy', 'deploy-2', 'deploy-3'])
  })

  it('标题无法归一化的片段仍保留在菜单里（无 slashName，走 #标题）', () => {
    const [cmd] = buildSlashSnippetCommands([mk('s1', '！！！')] as any)
    expect(cmd).toMatchObject({ name: 'snippet:s1', label: '！！！', kind: 'snippet' })
    expect(cmd!.slashName).toBeUndefined()
  })
})

describe('filterSnippetCommands — 指令词前缀匹配', () => {
  it('slashName 前缀命中（不区分大小写）', () => {
    const cmds = buildSlashSnippetCommands([
      { id: 's1', title: 'Review PR', content: '审查改动', isBuiltin: false, createdAt: 0, updatedAt: 0 }
    ] as any)
    expect(filterSnippetCommands(cmds, 'rev')).toHaveLength(1)
    expect(filterSnippetCommands(cmds, 'REV')).toHaveLength(1)
    // 连字符查询只可能由 slashName 前缀命中（label 里是空格，template 是中文）
    expect(filterSnippetCommands(cmds, 'review-p')).toHaveLength(1)
    expect(filterSnippetCommands(cmds, 'view-p')).toHaveLength(0)
  })

  it('内置指令按命令名前缀命中（中文界面下输入 /sum 也能找到 summary）', () => {
    const builtins = buildBuiltinSlashCommands((k: string) => k)
    const hit = filterSnippetCommands(builtins, 'sum')
    expect(hit).toHaveLength(1)
    expect(hit[0]!.name).toBe('summary')
  })
})

// 斜杠（/）与井号（#）触发提示词片段的纯函数
import type { PromptSnippetRecord } from '../../../shared/types'

export type SlashTrigger = '/' | '#' | null

export interface TriggerInfo {
  trigger: SlashTrigger
  query: string
  startPos: number
}

/**
 * 识别输入框末尾是否处于 / 或 # 触发态。
 * 规则：仅在行首或空白字符后触发，避免路径/邮箱误命中。
 * 取光标前最后一个 / 或 #，要求前一字符是行首/空格/换行。
 */
export function getSnippetTrigger(input: string, cursor = input.length): TriggerInfo | null {
  const prefix = input.slice(0, cursor)
  // 从光标前逐个字符倒找，找到最后一个 / 或 #
  for (let i = prefix.length - 1; i >= 0; i--) {
    const ch = prefix[i]
    if (ch === '/' || ch === '#') {
      // 检查 /# 前是否是空白或行首
      const prev = prefix[i - 1]
      if (i === 0 || /\s/.test(prev ?? '')) {
        const query = prefix.slice(i + 1)
        return { trigger: ch, query, startPos: i }
      }
      // 如果前一个不是空白，说明是行中 /#（如路径），不触发
      return null
    }
    // 遇到空白停止搜索（再往前的 /# 不在当前词尾）
    if (ch === undefined || /\s/.test(ch)) break
  }
  return null
}

export interface SlashCommand {
  name: string
  label: string
  template: string
  kind: 'builtin' | 'snippet'
  /** 片段在 `/` 菜单里的自定义指令词（由标题归一化得到）；缺省表示只走 `#标题` 触发 */
  slashName?: string
}

/** 把片段记录转为 SlashCommand */
export function snippetToCommand(s: PromptSnippetRecord): SlashCommand {
  return {
    name: `snippet:${s.id}`,
    label: s.title,
    template: s.content,
    kind: 'snippet'
  }
}

/** 片段标题归一化成 `/` 指令词的最大长度 */
export const SLASH_SLUG_MAX_CHARS = 24

/**
 * 把片段标题归一化成 `/` 指令词：小写、空白/下划线转 `-`、只保留文字/组合符/数字/`-`，
 * 折叠并去掉首尾 `-`，超长截断。归一化后为空（标题全是标点等）返回 null。
 */
export function snippetSlashSlug(title: string): string | null {
  const normalized = title
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^\p{L}\p{M}\p{N}-]+/gu, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!normalized) return null
  const clipped = Array.from(normalized)
    .slice(0, SLASH_SLUG_MAX_CHARS)
    .join('')
    .replace(/-+$/g, '')
  return clipped || null
}

/**
 * 把用户片段转成 `/` 菜单命令：标题归一化得到指令词，与内置指令（BUILTIN_SLASH_NAMES）
 * 或更早的片段重名时自动加 `-2`/`-3` 后缀避让；标题无法归一化的片段仍保留（走 `#标题`）。
 */
export function buildSlashSnippetCommands(snippets: PromptSnippetRecord[]): SlashCommand[] {
  const used = new Set<string>(BUILTIN_SLASH_NAMES)
  return snippets.map((s) => {
    const cmd = snippetToCommand(s)
    const base = snippetSlashSlug(s.title)
    if (!base) return cmd
    let slashName = base
    if (used.has(slashName)) {
      let n = 2
      while (used.has(`${base}-${n}`)) n++
      slashName = `${base}-${n}`
    }
    used.add(slashName)
    return { ...cmd, slashName }
  })
}

/** 按 label 与 template 双侧过滤（不区分大小写）；指令词/内置名走前缀匹配 */
export function filterSnippetCommands(cmds: SlashCommand[], query: string): SlashCommand[] {
  const q = query.trim().toLowerCase()
  if (!q) return cmds
  return cmds.filter(
    (c) =>
      c.label.toLowerCase().includes(q) ||
      c.template.toLowerCase().includes(q) ||
      (c.slashName?.toLowerCase().startsWith(q) ?? false) ||
      (c.kind === 'builtin' && c.name.toLowerCase().startsWith(q))
  )
}

/** 内置斜杠指令触发词（显示名/模板走 i18n agent.slash.*） */
export const BUILTIN_SLASH_NAMES = ['summary', 'translate', 'polish', 'explain', 'continue', 'review'] as const

/** 生成内置指令列表（label/template 随界面语言变化） */
export function buildBuiltinSlashCommands(t: (key: string) => string): SlashCommand[] {
  return BUILTIN_SLASH_NAMES.map((name) => ({
    name,
    label: t(`agent.slash.${name}`),
    template: t(`agent.slash.${name}Tpl`),
    kind: 'builtin' as const
  }))
}

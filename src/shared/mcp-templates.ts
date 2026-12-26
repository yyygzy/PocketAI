// 内置 MCP Server 模板：预置常用免密钥服务，一键创建。
// 设计约束：
//  1. 模板只产出 McpImportDraft（与 JSON 导入同构），创建走同一条 saveMcpServer 链路；
//  2. node 类模板用官方 @modelcontextprotocol 包（npx 免装）；python 类模板用
//     python -m <module> + pythonPackages，主进程会先装进 venv 再用 venv 解释器启动，
//     不依赖用户预装 uv；
//     v91 起 python 类模板绑定便携运行时（interpreterRef='portable'，随盘走：
//     主进程按当前平台解析 RUNTIME_DIR 下的解释器，command 不参与解析）；
//  3. desc/label 存 i18n key，由渲染端翻译；本文件保持纯数据 + 纯函数。
import type { McpImportDraft } from './mcp-import'

export interface McpTemplatePlaceholder {
  /** draft.args / url / env / headers 值中的 {{key}} 占位符 */
  key: string
  /** 输入框标签（i18n key） */
  label: string
  /** 密钥类输入：渲染成密码框，且提示会走字段加密（none 模式下会被写入闸门拦下） */
  secret?: boolean
}

export interface McpTemplate {
  id: string
  /** 描述（i18n key） */
  desc: string
  /** 场景分组（i18n key 后缀，渲染端按 agent.tplCat<Key> 翻译并分组展示） */
  category: 'web' | 'file' | 'think' | 'auto'
  draft: McpImportDraft
  /** 需用户填写占位符的模板才声明；创建前渲染端按此渲染输入框 */
  placeholders?: McpTemplatePlaceholder[]
}

const TEMPLATES: McpTemplate[] = [
  {
    id: 'fetch',
    desc: 'agent.tplDescFetch',
    category: 'web',
    draft: {
      name: 'fetch',
      transport: 'stdio',
      runtime: 'python',
      command: 'portable',
      args: ['-m', 'mcp_server_fetch'],
      env: {},
      url: null,
      headers: {},
      pythonPackages: ['mcp-server-fetch'],
      interpreterRef: 'portable'
    }
  },
  {
    id: 'playwright',
    desc: 'agent.tplDescPlaywright',
    category: 'web',
    draft: {
      name: 'playwright',
      transport: 'stdio',
      runtime: 'node',
      command: 'npx',
      // Playwright MCP 用无障碍树（而非截图）定位元素，交互确定性强；
      // 官方包 @playwright/mcp，默认有头模式，需要连接已有浏览器可加 --cdp-endpoint / --extension。
      args: ['-y', '@playwright/mcp@latest'],
      env: {},
      url: null,
      headers: {},
      pythonPackages: []
    }
  },
  {
    id: 'filesystem',
    desc: 'agent.tplDescFilesystem',
    category: 'file',
    draft: {
      name: 'filesystem',
      transport: 'stdio',
      runtime: 'node',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '{{dir}}'],
      env: {},
      url: null,
      headers: {},
      pythonPackages: []
    },
    placeholders: [{ key: 'dir', label: 'agent.tplPhDir' }]
  },
  {
    id: 'git',
    desc: 'agent.tplDescGit',
    category: 'file',
    draft: {
      name: 'git',
      transport: 'stdio',
      runtime: 'python',
      command: 'portable',
      args: ['-m', 'mcp_server_git', '{{repo}}'],
      env: {},
      url: null,
      headers: {},
      pythonPackages: ['mcp-server-git'],
      interpreterRef: 'portable'
    },
    placeholders: [{ key: 'repo', label: 'agent.tplPhRepo' }]
  },
  {
    id: 'sqlite',
    desc: 'agent.tplDescSqlite',
    category: 'file',
    draft: {
      name: 'sqlite',
      transport: 'stdio',
      runtime: 'python',
      command: 'portable',
      args: ['-m', 'mcp_server_sqlite', '--db-path', '{{db}}'],
      env: {},
      url: null,
      headers: {},
      pythonPackages: ['mcp-server-sqlite'],
      interpreterRef: 'portable'
    },
    placeholders: [{ key: 'db', label: 'agent.tplPhDb' }]
  },
  {
    // 需要 API key 的模板：值填进 env，保存时走 mcp-server.repo 的字段加密；
    // 未设主密码（none 模式）会被 B2 写入闸门拒绝，这是既定口径而非本模板特例。
    id: 'tavily-search',
    desc: 'agent.tplDescTavily',
    category: 'web',
    draft: {
      name: 'tavily-search',
      transport: 'stdio',
      runtime: 'node',
      command: 'npx',
      args: ['-y', 'tavily-mcp'],
      env: { TAVILY_API_KEY: '{{apiKey}}' },
      url: null,
      headers: {},
      pythonPackages: []
    },
    placeholders: [{ key: 'apiKey', label: 'agent.tplPhApiKey', secret: true }]
  },
  {
    id: 'memory',
    desc: 'agent.tplDescMemory',
    category: 'think',
    draft: {
      name: 'memory',
      transport: 'stdio',
      runtime: 'node',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-memory'],
      env: {},
      url: null,
      headers: {},
      pythonPackages: []
    }
  },
  {
    id: 'sequential-thinking',
    desc: 'agent.tplDescSeq',
    category: 'think',
    draft: {
      name: 'sequential-thinking',
      transport: 'stdio',
      runtime: 'node',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
      env: {},
      url: null,
      headers: {},
      pythonPackages: []
    }
  },
  {
    id: 'time',
    desc: 'agent.tplDescTime',
    category: 'auto',
    draft: {
      name: 'time',
      transport: 'stdio',
      runtime: 'python',
      command: 'portable',
      args: ['-m', 'mcp_server_time'],
      env: {},
      url: null,
      headers: {},
      pythonPackages: ['mcp-server-time'],
      interpreterRef: 'portable'
    }
  }
]

/** 场景分组固定展示顺序 */
export const MCP_TEMPLATE_CATEGORIES = ['web', 'file', 'think', 'auto'] as const

/** 读取全部内置模板（返回拷贝，防调用方误改常量；嵌套数组/对象一并复制） */
export function listMcpTemplates(): McpTemplate[] {
  return TEMPLATES.map((t) => ({
    ...t,
    ...(t.placeholders ? { placeholders: t.placeholders.map((p) => ({ ...p })) } : {}),
    draft: {
      ...t.draft,
      ...(t.draft.args ? { args: [...t.draft.args] } : {}),
      ...(t.draft.env ? { env: { ...t.draft.env } } : {}),
      ...(t.draft.headers ? { headers: { ...t.draft.headers } } : {}),
      ...(t.draft.pythonPackages ? { pythonPackages: [...t.draft.pythonPackages] } : {})
    }
  }))
}

export interface McpTemplateInstance {
  draft?: McpImportDraft
  /** 占位符缺失时返回 'missing:<key>'，渲染端映射 i18n */
  error?: string
}

/** 找出 draft.args / url / env / headers 值中实际出现的 {{key}} 占位符集合 */
export function templatePlaceholderKeys(t: McpTemplate): string[] {
  const keys: string[] = []
  for (const text of placeholderSources(t)) {
    for (const m of text.matchAll(/\{\{(\w+)\}\}/g)) keys.push(m[1]!)
  }
  return [...new Set(keys)]
}

/** 会被做占位符替换的所有字符串位置（扫描与替换共用同一份来源，防两处各写一份漂移） */
function placeholderSources(t: McpTemplate): string[] {
  return [
    ...(t.draft.args ?? []),
    ...(t.draft.url ? [t.draft.url] : []),
    ...Object.values(t.draft.env ?? {}),
    ...Object.values(t.draft.headers ?? {})
  ]
}

/**
 * 实例化模板：替换 {{key}} 占位符为用户填写的值。
 * 声明了 placeholders 的模板要求每个占位符都有非空值（声明与实际使用不一致也报错）。
 */
export function instantiateMcpTemplate(
  t: McpTemplate,
  values: Record<string, string>
): McpTemplateInstance {
  const used = templatePlaceholderKeys(t)
  const declared = (t.placeholders ?? []).map((p) => p.key)
  const all = [...new Set([...used, ...declared])]
  const resolved: Record<string, string> = {}
  for (const key of all) {
    const v = String(values[key] ?? '').trim()
    if (!v) return { error: `missing:${key}` }
    resolved[key] = v
  }
  const sub = (s: string): string => s.replace(/\{\{(\w+)\}\}/g, (_, k: string) => resolved[k] ?? '')
  const subMap = (m?: Record<string, string> | null): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(m ?? {})) out[k] = sub(v)
    return out
  }
  return {
    draft: {
      ...t.draft,
      args: (t.draft.args ?? []).map(sub),
      url: t.draft.url ? sub(t.draft.url) : null,
      env: subMap(t.draft.env),
      headers: subMap(t.draft.headers)
    }
  }
}

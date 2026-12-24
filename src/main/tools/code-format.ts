// 代码格式化工具：prettier 本地格式化，零网络零 API Key
//
// 设计口径：
//   - 用 prettier v3（支持 ESM），覆盖 JS/TS/JSON/CSS/HTML/Markdown/YAML/Vue/SVG/GraphQL 等；
//   - parser 可显式指定，也可留空让 prettier 自动推断（靠 filepath 扩展名；没 filepath 时默认 babel）；
//   - 纯文本处理，permission='auto'，timeout 30s（大文件 prettier 可能吃 CPU）；
//   - 上限 500KB 输入 / 500KB 输出，防超长卡死。

import * as prettier from 'prettier'

/** 输入/输出文本最大字节数（500KB） */
const MAX_INPUT_BYTES = 500 * 1024

/** prettier v3 内置 parser 列表（选高频的） */
const SUPPORTED_PARSERS = [
  'babel',
  'babel-flow',
  'babel-ts',
  'typescript',
  'flow',
  'acorn',
  'meriyah',
  'json',
  'json-stringify',
  'css',
  'scss',
  'less',
  'html',
  'vue',
  'angular',
  'markdown',
  'mdx',
  'yaml',
  'yml',
  'graphql',
  'gql',
  'xml',
  'svg',
  'lwc'
] as const

export type PrettierParser = (typeof SUPPORTED_PARSERS)[number]

const SUPPORTED_PARSER_SET: ReadonlySet<string> = new Set(SUPPORTED_PARSERS)

/** 常用扩展名 → prettier parser 映射（filepath 推断用） */
const EXT_TO_PARSER: Readonly<Record<string, PrettierParser>> = {
  '.js': 'babel',
  '.jsx': 'babel',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.mjs': 'babel',
  '.cjs': 'babel',
  '.json': 'json',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.html': 'html',
  '.htm': 'html',
  '.vue': 'vue',
  '.md': 'markdown',
  '.mdx': 'mdx',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.graphql': 'graphql',
  '.gql': 'graphql',
  '.xml': 'xml',
  '.svg': 'svg'
}

function isSupportedParser(p: string): p is PrettierParser {
  return SUPPORTED_PARSER_SET.has(p)
}

/** 从 filepath 推断 parser；推断不出回 null */
function inferParser(filepath: string | undefined): PrettierParser | null {
  if (!filepath) return null
  const lower = filepath.toLowerCase()
  const idx = lower.lastIndexOf('.')
  if (idx < 0) return null
  const ext = lower.slice(idx)
  return EXT_TO_PARSER[ext] ?? null
}

/** 从 parser 名推断默认 filepath（prettier 需要 filename 来决定 embedded parsers） */
function defaultFilePath(parser: PrettierParser): string {
  const map: Partial<Record<PrettierParser, string>> = {
    babel: 'stdin.js',
    typescript: 'stdin.ts',
    json: 'stdin.json',
    css: 'stdin.css',
    scss: 'stdin.scss',
    less: 'stdin.less',
    html: 'stdin.html',
    vue: 'stdin.vue',
    markdown: 'stdin.md',
    mdx: 'stdin.mdx',
    yaml: 'stdin.yaml',
    graphql: 'stdin.graphql',
    xml: 'stdin.xml',
    svg: 'stdin.svg'
  }
  return map[parser] ?? 'stdin.txt'
}

/** prettier 默认风格（VSCode / Tailwind 社区共识） */
const DEFAULT_OPTIONS: prettier.Options = {
  semi: false,
  singleQuote: true,
  trailingComma: 'none',
  printWidth: 100,
  tabWidth: 2,
  arrowParens: 'always',
  bracketSpacing: true,
  bracketSameLine: false,
  endOfLine: 'lf'
}

export interface CodeFormatInput {
  /** 要格式化的源码文本 */
  code: string
  /** 显式指定 prettier parser（babel/typescript/json/css/html/markdown/yaml/graphql/xml/svg ...） */
  parser?: string
  /** 源文件路径（用于扩展名推断 parser + embedded parsers 联动如 CSS-in-JS） */
  filepath?: string
  /** 覆盖默认 prettier 选项（可选，极少需要） */
  options?: Partial<prettier.Options>
}

export interface CodeFormatOutput {
  /** 格式化后的代码 */
  formatted: string
  /** 输入字节数 */
  inputBytes: number
  /** 输出字节数 */
  outputBytes: number
  /** 最终使用的 parser */
  parser: string
  /** 是否有改动（formatted !== input） */
  changed: boolean
}

/**
 * 代码格式化：prettier 本地执行
 *
 * 推断策略：
 *   1. 显式 parser 参数 > 一切；
 *   2. 否则 filepath 扩展名推断；
 *   3. 都没给 → 默认 babel（通用 JS/TS 兼容）。
 */
export async function formatCode(input: CodeFormatInput): Promise<CodeFormatOutput> {
  const text = String(input.code ?? '')
  if (!text.trim()) throw new Error('code 不能为空')

  const inputBytes = Buffer.byteLength(text, 'utf8')
  if (inputBytes > MAX_INPUT_BYTES) {
    throw new Error(`code ${Math.ceil(inputBytes / 1024)}KB 超过 ${MAX_INPUT_BYTES / 1024}KB 上限`)
  }

  // 决定 parser
  let parser: PrettierParser | null = null
  if (input.parser && isSupportedParser(input.parser)) {
    parser = input.parser
  } else if (input.parser) {
    // 显式传了但不在支持列表：让 prettier 自己试试，不行就报错
    parser = input.parser as PrettierParser
  }
  if (!parser) {
    parser = inferParser(input.filepath) ?? 'babel'
  }

  // 决定 filepath
  const filepath = input.filepath && pathLooksValid(input.filepath)
    ? input.filepath
    : defaultFilePath(parser)

  // 合并选项
  const options: prettier.Options = {
    ...DEFAULT_OPTIONS,
    ...(input.options ?? {}),
    parser,
    filepath
  }

  let formatted: string
  try {
    formatted = await prettier.format(text, options)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // prettier 报错常见两类：parser 不识别代码语法、parser 名本身不合法
    if (msg.includes('Unknown parser') || msg.includes('Couldn\'t resolve parser')) {
      throw new Error(`不支持的 parser: ${parser}`)
    }
    if (msg.includes('SyntaxError') || msg.includes('Unterminated')) {
      throw new Error(`语法错误，无法格式化: ${truncate(msg, 200)}`)
    }
    throw new Error(`prettier 格式化失败: ${truncate(msg, 200)}`)
  }

  const outputBytes = Buffer.byteLength(formatted, 'utf8')
  if (outputBytes > MAX_INPUT_BYTES) {
    throw new Error(`格式化后 ${Math.ceil(outputBytes / 1024)}KB 超过 ${MAX_INPUT_BYTES / 1024}KB 上限（异常膨胀）`)
  }

  return {
    formatted,
    inputBytes,
    outputBytes,
    parser,
    changed: formatted !== text
  }
}

function pathLooksValid(p: string): boolean {
  // 只做最基础的 sanity check：非空、长度合理
  return p.length > 0 && p.length < 512
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '...' : s
}

/** 对外暴露的 parser 列表（供 schema enum 参考） */
export { SUPPORTED_PARSERS }

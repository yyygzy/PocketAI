// 格式转换工具：JSON ↔ YAML ↔ CSV + JSON 美化/压缩
//
// 设计口径：
//   - 纯本地转换，零网络依赖，零权限要求（permission='auto'）；
//   - 所有输入走"文本 → 中间值 → 文本"三阶段，中间值是 JS 对象/数组/字符串；
//   - 上限 200KB 输入 / 2MB 中间值，防超长卡死；
//   - CSV 只支持"二维表格"（数组 of 数组），对象数组（数组 of 对象）也接受，按表头展开。
import * as yaml from 'js-yaml'

/** 输入/输出文本最大字节数（200KB） */
const MAX_INPUT_BYTES = 200 * 1024
/** 中间值（JS 对象）序列化后最大字节数（2MB） */
const MAX_INTERMEDIATE_BYTES = 2 * 1024 * 1024

type Format = 'json' | 'yaml' | 'csv'

const FORMATS: ReadonlySet<Format> = new Set(['json', 'yaml', 'csv'])

function bad(msg: string): Error {
  return new Error(`[FORMAT_INVALID] ${msg}`)
}

function badCode(code: string, msg: string): never {
  throw new Error(`[${code}] ${msg}`)
}

/**
 * JSON 必须在 JSON.parse 前检查：JS Number 在 2^53 以上会静默改变数值，解析后再看已经晚了。
 * 这里只处理 JSON；YAML 用 JSON_SCHEMA 解析后按值检查，避免把块标量或数字样式的普通字符串误判成数字。
 */
function assertNoUnsafeIntegers(text: string): void {
  let quote: string | null = null
  let escaped = false
  for (let i = 0; i < text.length; ) {
    const ch = text[i]!

    if (quote) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = null
      }
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      i++
      continue
    }
    if (ch !== '-' && ch !== '+' && !(ch >= '0' && ch <= '9')) {
      i++
      continue
    }

    const match = /^[+-]?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
      text.slice(i)
    )
    if (!match) {
      i++
      continue
    }
    const token = match[0]
    // 统一按 JS 实际解析值判定：1.5e20、100000000000000000000.5 这类写法
    // 同样会落成超出 2^53 的整数，只按字面形态匹配会漏放（与 YAML 侧 assertNoUnsafeValues 同口径）
    const numeric = Number(token)
    if (!Number.isFinite(numeric) || (Number.isInteger(numeric) && !Number.isSafeInteger(numeric))) {
      badCode(
        'FORMAT_UNSAFE_INTEGER',
        `输入包含超出 JS 安全整数范围（或非有限）的数字：${token}；请改成字符串后再转换，避免静默改值。`
      )
    }
    i += token.length
  }
}

/** 递归检查解析后的 YAML 值：字符串/块标量不会被误判，只有真的数字才拦。 */
function assertNoUnsafeValues(value: unknown): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      badCode(
        'FORMAT_UNSAFE_INTEGER',
        `输入包含超出 JS 安全整数范围（或非有限）的数字：${value}；请改成字符串后再转换，避免静默改值。`
      )
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoUnsafeValues(item)
    return
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) assertNoUnsafeValues(item)
  }
}

/** 读文本并校验大小 */
function readText(input: unknown, name: string): string {
  const s = String(input ?? '')
  const bytes = Buffer.byteLength(s, 'utf8')
  if (bytes === 0) throw bad(`${name} 不能为空`)
  if (bytes > MAX_INPUT_BYTES) {
    throw bad(`${name} ${Math.ceil(bytes / 1024)}KB 超过 ${MAX_INPUT_BYTES / 1024}KB 上限`)
  }
  return s
}

/** 中间值（JS 对象）序列化后大小校验 */
function checkIntermediateSize(value: unknown): void {
  const str = JSON.stringify(value)
  if (str) {
    const bytes = Buffer.byteLength(str, 'utf8')
    if (bytes > MAX_INTERMEDIATE_BYTES) {
      throw bad(`中间数据 ${Math.ceil(bytes / 1024 / 1024)}MB 超过 ${MAX_INTERMEDIATE_BYTES / 1024 / 1024}MB 上限`)
    }
  }
}

// ─── CSV ↔ 中间值 ────────────────────────────────

/** 字段 → CSV 单元格：双引号包裹 + 内嵌双引号翻倍 */
function csvEscape(v: unknown): string {
  if (v === null || v === undefined) return ''
  const s = typeof v === 'string' ? v : String(v)
  // 含逗号/双引号/换行 → 必须包裹引号
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

/** 中间值（数组 of 数组 / 数组 of 对象）→ CSV 文本 */
function toCsv(value: unknown): string {
  if (!Array.isArray(value)) throw bad('CSV 输出只支持数组（数组 of 数组 或 数组 of 对象）')
  if (value.length === 0) return ''

  // 数组 of 对象 → 收集全量表头
  if (value.every((row) => row !== null && typeof row === 'object' && !Array.isArray(row))) {
    const headers: string[] = []
    const seen = new Set<string>()
    for (const row of value as Record<string, unknown>[]) {
      for (const k of Object.keys(row)) {
        if (!seen.has(k)) {
          seen.add(k)
          headers.push(k)
        }
      }
    }
    const lines: string[] = [headers.map(csvEscape).join(',')]
    for (const row of value as Record<string, unknown>[]) {
      lines.push(headers.map((h) => csvEscape(row[h])).join(','))
    }
    return lines.join('\n')
  }

  // 数组 of 数组
  if (value.every((row) => Array.isArray(row))) {
    return (value as unknown[][]).map((row) => row.map(csvEscape).join(',')).join('\n')
  }

  throw bad('CSV 输出要求每一行都是数组，或每一行都是同名键的对象')
}

/** CSV 文本 → 中间值（数组 of 数组；首行是表头时展开成对象数组） */
function fromCsv(rawText: string, asObject: boolean): unknown {
  // Excel 导出的 UTF-8 CSV 常带 BOM：不剥掉会把首列表头污染成 "\uFEFFname"，下游按 name 取值全落空
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText
  // 朴素 CSV 解析器：只处理双引号包裹的字段和 "→ "" 转义
  const rows: string[][] = []
  let curRow: string[] = []
  let curField = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        // "" → 转义引号；" 后跟非 " → 引号结束
        if (text[i + 1] === '"') {
          curField += '"'
          i++ // 跳过多一个引号
        } else {
          inQuotes = false
        }
      } else {
        curField += ch
      }
    } else {
      if (ch === '"') {
        // 只有字段开头的引号才算 quoting：字段中段裸引号（如 `27" 屏`）按普通字符收下，
        // 与知识库 parsers/index.ts 同口径；字段起始的未闭合引号仍照旧抛 [CSV_UNTERMINATED_QUOTE]
        if (curField === '') inQuotes = true
        else curField += ch
      } else if (ch === ',') {
        curRow.push(curField)
        curField = ''
      } else if (ch === '\r') {
        // \r\n 或单独 \r 都是换行（Classic Mac CSV）；\r\n 只算一次，避免造出空行
        if (text[i + 1] === '\n') i++
        curRow.push(curField)
        curField = ''
        rows.push(curRow)
        curRow = []
      } else if (ch === '\n') {
        curRow.push(curField)
        curField = ''
        rows.push(curRow)
        curRow = []
      } else {
        curField += ch
      }
    }
  }
  // 文件末尾没有换行时，最后一个字段和行也要收
  if (inQuotes) {
    throw new Error(
      '[CSV_UNTERMINATED_QUOTE] CSV 中存在未闭合的双引号；请补全引号后重试（不静默把剩余内容并进最后一个字段）'
    )
  }
  if (curField.length > 0 || curRow.length > 0) {
    curRow.push(curField)
    rows.push(curRow)
  }
  // 去掉完全空的尾行
  while (rows.length > 0 && rows[rows.length - 1]!.every((c) => c === '')) rows.pop()
  if (rows.length === 0) return []

  if (!asObject) return rows

  // 展开成对象数组
  const headers = rows[0]!
  const result: Record<string, unknown>[] = []
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r]!
    if (cells.length !== headers.length) {
      throw new Error(
        `[CSV_COLUMN_COUNT_MISMATCH] CSV 第 ${r + 1} 行有 ${cells.length} 列，但表头有 ${headers.length} 列；请修正该行后重试（不静默丢弃或补空数据）`
      )
    }
    // 用无原型对象，避免表头为 __proto__ / constructor 时触发原型 setter 丢弃整列
    const row: Record<string, unknown> = Object.create(null)
    for (let c = 0; c < headers.length; c++) {
      row[headers[c]!] = cells[c] ?? ''
    }
    result.push(row)
  }
  return result
}

// ─── JSON ↔ 中间值 ───────────────────────────────

function fromJson(text: string): unknown {
  assertNoUnsafeIntegers(text)
  try {
    return JSON.parse(text)
  } catch (e) {
    throw bad(`JSON 解析失败: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function toJson(value: unknown, pretty: boolean): string {
  try {
    return pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)
  } catch (e) {
    if (e instanceof TypeError && e.message.includes('circular')) {
      throw bad('JSON 序列化失败：输入包含循环引用')
    }
    throw bad(`JSON 序列化失败: ${e instanceof Error ? e.message : String(e)}`)
  }
}

// ─── YAML ↔ 中间值 ───────────────────────────────

function fromYaml(text: string): unknown {
  try {
    const data = yaml.load(text, { schema: yaml.JSON_SCHEMA })
    assertNoUnsafeValues(data)
    return data
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('[FORMAT_UNSAFE_INTEGER]')) throw e
    throw bad(`YAML 解析失败: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function toYaml(value: unknown): string {
  try {
    return yaml.dump(value, {
      schema: yaml.JSON_SCHEMA,
      lineWidth: 120,
      noRefs: true
    })
  } catch (e) {
    throw bad(`YAML 序列化失败: ${e instanceof Error ? e.message : String(e)}`)
  }
}

// ─── 主转换函数 ────────────────────────────────

export interface ConvertInput {
  /** 源格式：json / yaml / csv */
  from: Format
  /** 目标格式：json / yaml / csv */
  to: Format
  /** 要转换的文本 */
  input: string
  /** JSON 美化（pretty=true，默认压缩）——仅 from=json 或 to=json 时有效 */
  pretty?: boolean
  /** CSV 输入展开为对象数组（默认 true；false=保留二维数组）——仅 from=csv 时有效 */
  csvAsObject?: boolean
}

export interface ConvertOutput {
  from: Format
  to: Format
  inputBytes: number
  outputBytes: number
  output: string
}

/** 三阶段格式转换：文本 → 中间值 → 文本 */
export function convertFormat(input: ConvertInput): ConvertOutput {
  const { from, to } = input
  if (!FORMATS.has(from)) throw bad(`不支持的源格式: ${String(from)}`)
  if (!FORMATS.has(to)) throw bad(`不支持的目标格式: ${String(to)}`)
  if (from === to) throw bad('源格式与目标格式相同，无需转换')

  const text = readText(input.input, 'input')
  const inputBytes = Buffer.byteLength(text, 'utf8')

  // 阶段一：文本 → 中间值
  let value: unknown
  if (from === 'json') value = fromJson(text)
  else if (from === 'yaml') value = fromYaml(text)
  else value = fromCsv(text, input.csvAsObject !== false) // 默认 true（展开成对象）
  // YAML 只有空白（如 " "）时 yaml.load 返回 undefined（注释-only 返回 null 不受影响）；
  // 不拦住会让 toJson 得到 undefined，最后 Buffer.byteLength(undefined) 抛原生 TypeError
  if (value === undefined) {
    badCode('FORMAT_EMPTY_DOCUMENT', '输入没有可解析的内容（空文档或只有空白/注释）；请提供实际数据')
  }
  checkIntermediateSize(value)

  // 阶段二：中间值 → 目标文本
  let outText: string
  if (to === 'json') outText = toJson(value, input.pretty === true || from !== 'json')
  else if (to === 'yaml') outText = toYaml(value)
  else outText = toCsv(value)

  const outputBytes = Buffer.byteLength(outText, 'utf8')
  return { from, to, inputBytes, outputBytes, output: outText }
}

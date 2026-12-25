// 内置工具（M3.3 / M4.3）
// v1 实现：time.now / calculator / web.fetch
// v2 批次六：web.search 联网搜索真实现（websearch.ts + websearch-config.ts，默认关闭）
// v2 批次九：weather.query 免费天气（weather.ts，无需 Key）；calendar.read 本地 .ics 日历
// （calendar-ics.ts，默认关闭，Agent 页配置）。文件读写（fs.list / fs.read / fs.write）在
// fs-tools.ts，按工作目录配置动态注册；kb_search 知识库混合检索在
// kb-search.ts，kbIds 由引擎按次运行经 ctx 透传。
import vm from 'node:vm'
import path from 'node:path'
import type { ToolSchema } from '../../shared/types'
import type { ToolPolicyReasonCode } from '../../shared/tool-policy-reasons'
import { runWebSearch } from './websearch'
import { runJsEval } from '../sandbox/js-eval-runner'
import { safeFetch } from '../net/safe-fetch'
import { extractReadableText, extractTitle } from '../net/readable'
import { weatherTool } from './weather'
import { errMsg } from '../error'
import { requireNonEmpty, requireRange } from './args-guard'
import {
  exchangeRateTool,
  ipLookupTool,
  cryptoPriceTool,
  publicHolidayTool,
  wikiSummaryTool,
  airQualityTool,
  dictionaryTool,
  translateTool,
  worldBankTool,
  btcFeesTool,
  metalPriceTool,
  earthquakeTool,
  sunTimesTool
} from './free-api'
import { calendarReadTool } from './calendar-ics'
import { kbSearchTool } from './kb-search'
import { todoWriteTool } from './todo-write'
import { memorySaveTool } from './memory-save'
import { reminderSetTool, reminderListTool, reminderCancelTool } from './reminder'
import { delegateTaskTool } from './delegate-tool'
import { convertFormat } from './format-convert'
import { runImageProcess } from './image-process'
import { mergePdf, splitPdf } from './pdf-process'
import { formatCode, SUPPORTED_PARSERS } from './code-format'
import { createZip, extractZip } from './archive-process'

/** 工具安全判定结果（与 ToolSchema.permission 基线取更严） */
export type ToolDecision = 'allow' | 'confirm' | 'deny'

export interface ToolClassification {
  decision: ToolDecision
  /** 稳定 reason code（如 DANGEROUS_DELETE / SHELL_DISABLED），供渲染端 i18n */
  reason?: string
  /** confirm 时的风险档；danger 会禁用「本次会话总是允许」 */
  risk?: 'danger'
  /** 强制逐次确认：跳过会话白名单，且弹窗不提供「总是允许」 */
  forceConfirm?: boolean
}

export interface BuiltinTool {
  schema: ToolSchema
  /** ctx.signal 在 Agent 被中止时触发，长时运行工具（如 shell_exec）应据此立即终止 */
  execute(args: Record<string, unknown>, ctx?: ToolExecuteContext): Promise<string>
  /** 工具级动态判定（如 shell_exec 按策略/命令内容判定）；缺省时只看 schema.permission */
  classify?(args: Record<string, unknown>): ToolClassification
  /** 静态基线为 confirm 时的原因码（与 schema 同处定义，策略屏直接读取，不另写名单） */
  policyReason?: ToolPolicyReasonCode
}

/** Agent 运行级上下文片段（todo_write 等需要向渲染端发事件的工具使用） */
export interface ToolAgentContext {
  requestId: string
  conversationId: string
  emit: (channel: string, payload: unknown) => void
  stepIndex?: number
}

/** 工具执行上下文（目前只透传中止信号与按次运行的运行时数据） */
export interface ToolExecuteContext {
  signal?: AbortSignal
  /** 当前 Agent 运行绑定的知识库 id 列表（kb_search 用，引擎按次运行透传） */
  kbIds?: string[]
  /** §236：当前 Agent 运行绑定的技能 id 列表（load_skill 用）——没有它这颗工具读不到任何技能，
   *  判据是「这次运行绑了哪些」，不是「库里有哪些」 */
  skillIds?: string[]
  /** 当前 Agent 运行标识与事件出口（todo_write 用） */
  agent?: ToolAgentContext
}

const TIME_OFFSET_MIN_DAYS = -365_000
const TIME_OFFSET_MAX_DAYS = 365_000

function invalidTimeOffset(message: string): never {
  throw new Error(`[TIME_OFFSET_INVALID] ${message}`)
}

const timeNowTool: BuiltinTool = {
  schema: {
    id: 'time.now',
    name: 'time_now',
    description:
      '获取本地时间（ISO 8601 与人类可读格式 + Unix 毫秒时间戳）。可选 offset_days 参数做整数天数偏移：如查"100天后"传 {"offset_days": 100}，"3天前"传 {"offset_days": -3}。offset_days 必须是 -365000 到 365000 之间的整数（约 ±1000 年），不接受小数或超范围值。无参数时返回当前时间。返回中的 baseIso/baseLocal 是未偏移基准时间，offset_days 非 0 时 iso/local 是目标时间，不要和基准时间混淆。',
    parameters: {
      type: 'object',
      properties: {
        offset_days: {
          type: 'integer',
          minimum: TIME_OFFSET_MIN_DAYS,
          maximum: TIME_OFFSET_MAX_DAYS,
          description: '整数偏移天数（可负，范围 -365000 到 365000）。例如 100 表示 100 天后，-7 表示一周前；小数会被拒绝。'
        }
      },
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 3_000 // 纯本地操作，3s 足够
  },
  async execute(args) {
    const raw = args.offset_days
    if (raw === undefined) {
      return timeNowPayload(0)
    }
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
      invalidTimeOffset(`offset_days 必须是整数天数，收到：${String(raw)}`)
    }
    if (raw < TIME_OFFSET_MIN_DAYS || raw > TIME_OFFSET_MAX_DAYS) {
      invalidTimeOffset(
        `offset_days 超出允许范围 ${TIME_OFFSET_MIN_DAYS} 到 ${TIME_OFFSET_MAX_DAYS}，收到：${raw}`
      )
    }
    return timeNowPayload(raw)
  }
}

function timeNowPayload(offsetDays: number): string {
  const base = new Date()
  // 按本地日历日加减保留钟点：DST 切换日不是 24h，固定毫秒会偏 ±1h 并算错星期
  const target = new Date(base)
  target.setDate(target.getDate() + offsetDays)
  const formatLocal = (d: Date) => d.toLocaleString('zh-CN', { hour12: false })
  const weekdays = ['日', '一', '二', '三', '四', '五', '六']
  return JSON.stringify({
    iso: target.toISOString(),
    local: formatLocal(target),
    weekday: `星期${weekdays[target.getDay()]}`,
    timestamp: target.getTime(),
    offset_days: offsetDays,
    baseIso: base.toISOString(),
    baseLocal: formatLocal(base),
    note:
      offsetDays === 0
        ? 'offset_days=0，iso/local 为当前时间'
        : `offset_days=${offsetDays}，iso/local 是从当前时间偏移 ${offsetDays} 天后的目标时间，不是当前日期`,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone
  })
}

const calculatorTool: BuiltinTool = {
  schema: {
    id: 'calculator',
    name: 'calculator',
    description:
      '数学表达式求值。仅支持数字与 + - * / ** % () 以及函数：abs, sqrt, min, max, sin, cos, tan, ln, log10, exp, round, floor, ceil。参数：expression (string)。',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: '数学表达式，如 2+3*4 或 sqrt(16)+max(1,2)' }
      },
      required: ['expression'],
      additionalProperties: false
    },
    source: 'builtin',
    timeoutMs: 5_000, // 纯计算，5s 足够
    permission: 'auto'
  },
  async execute(args) {
    const expr = String(args?.expression ?? '').trim()
    if (!expr) throw new Error('expression 不能为空')
    return JSON.stringify({ expression: expr, result: safeMathEval(expr) })
  }
}

const webFetchTool: BuiltinTool = {
  schema: {
    id: 'web.fetch',
    name: 'web_fetch',
    description:
      '抓取指定 URL 的网页正文（剥除导航/脚本/样式，保留主要文本内容）。参数：url (string)，maxChars (number, 可选, 默认 8000)。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要抓取的 URL（http/https）' },
        maxChars: { type: 'integer', minimum: 1, maximum: 100000, description: '返回文本最大字符数 1-100000，默认 8000；非正数/越界会拒绝而非回退' }
      },
      required: ['url'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 30_000 // 网络请求，默认 30s
  },
  async execute(args, ctx) {
    const url = String(args?.url ?? '').trim()
    // 前置闸：maxChars 显式给出时必须合法，不静默回退默认值。
    const maxChars = requireRange(args?.maxChars ?? 8000, 1, 100000, 'maxChars', { integer: true })
    if (!url) throw new Error('url 不能为空')
    if (!/^https?:\/\//i.test(url)) throw new Error('url 必须以 http:// 或 https:// 开头')

    // safeFetch：逐跳 SSRF 校验（重定向不绕过）、响应体 5MB 上限、总超时、响应中止信号
    const res = await safeFetch(url, {
      signal: ctx?.signal,
      timeoutMs: 15_000,
      maxBytes: 5 * 1024 * 1024,
      headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' }
    })
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`)
    const html = res.body.toString('utf8')
    const text = await extractReadableText(html, maxChars)
    const title = extractTitle(html)
    return JSON.stringify({ url, title, content: text })
  }
}

// ---- 联网搜索（可插拔 provider）：默认关闭；未启用返回可引导的结构化提示，不摘工具 ----
const webSearchTool: BuiltinTool = {
  schema: {
    id: 'web.search',
    name: 'web_search',
    description:
      '联网搜索实时信息（新闻/资料/价格等），返回「标题+链接+摘要」列表。支持 Tavily / 博查 / SearXNG（SearXNG 免 Key）。需用户在 Agent 输入框「+」→「工具配置」中启用；未启用时返回结构化指引（error.code=WEB_SEARCH_DISABLED），请据此引导用户开启。参数：query (string)，count (number, 可选, 默认 5, 最多 8)，depth (quick|deep, 可选, 默认 quick；deep 会并行扩展 3 路检索并对前 3 条补读正文，耗时更长)。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        count: { type: 'number', minimum: 1, maximum: 8, description: '返回结果条数，默认 5，最多 8' },
        depth: {
          type: 'string',
          enum: ['quick', 'deep'],
          description: '搜索深度：quick=标题+摘要（默认）；deep=并行 3 路 + 前 3 条补读正文，更慢更全'
        }
      },
      required: ['query'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    // 高成本提示：Tavily／博查按次计费（SearXNG 免 Key 免费），只展示不改变执行
    costTier: 'high',
    // deep 自带 30s 总预算＋最长 10s 的正文补读，工具层留出余量；quick 由 provider 的 15s 超时兜住
    timeoutMs: 45_000
  },
  async execute(args, ctx) {
    const query = String(args?.query ?? '').trim()
    if (!query) throw new Error('query 不能为空')
    try {
      const depthRaw = args?.depth
      const depth = depthRaw === 'deep' || depthRaw === 'quick' ? depthRaw : undefined
      const out = await runWebSearch(query, Number(args?.count), ctx?.signal, depth)
      if (Array.isArray(out)) {
        if (out.length === 0) return JSON.stringify({ query, results: [], note: '无搜索结果' })
        return JSON.stringify({ query, results: out })
      }
      // deep：模型可见输出是纯文本编号清单（[n] 标题 — URL + 摘要/正文），不再套 JSON 信封
      return out.text
    } catch (e) {
      // 按 error.code 识别（跨模块 class 身份在 mock/打包边界不可靠），未启用是「可引导」不是失败
      if (e && typeof e === 'object' && (e as { code?: string }).code === 'WEB_SEARCH_DISABLED') {
        return JSON.stringify({
          ok: false,
          code: 'WEB_SEARCH_DISABLED',
          error: '联网搜索当前未启用',
          hint: '请引导用户点击 Agent 输入框旁的「+」→「工具配置」→ 勾选 🌐「联网搜索」，然后选择服务商：Tavily / 博查需填写 API Key；SearXNG 免 Key，但需填写自建或可信实例地址。'
        })
      }
      throw e
    }
  }
}

// ---- 沙箱 JS 执行（v2 批次八）：隐藏 sandbox 窗口，无 Node/网络/DOM，5s 超时 ----
const jsEvalTool: BuiltinTool = {
  schema: {
    id: 'js.eval',
    name: 'js_eval',
    description:
      '在隔离沙箱中执行 JavaScript 进行计算或数据处理（无受信网络与文件访问、无 DOM、无 Node API；5 秒超时；结果序列化后截断 2000 字符）。代码是异步函数体，用 return 返回结果，例如 return [1,2,3].reduce((a,b)=>a+b,0)。结果为 JSON；JSON 无法表达的值会标注为 {\"$type\":...}：undefined / NaN / Infinity / -Infinity / bigint（值在 value 字段，不带 n 后缀）/ function / symbol / circular（循环引用），不会静默变成 null 或丢键。',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'JavaScript 代码（异步 IIFE 函数体，可用 return 返回结果）' }
      },
      required: ['code'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto'
  },
  async execute(args, ctx) {
    const code = String(args?.code ?? '')
    if (!code.trim()) throw new Error('code 不能为空')
    return runJsEval(code, ctx?.signal)
  }
}

// ---- 格式转换（v80 本地三件套：JSON/YAML/CSV 互转 + JSON 美化压缩） ----
const formatConvertTool: BuiltinTool = {
  schema: {
    id: 'format.convert',
    name: 'format_convert',
    description:
      'JSON / YAML / CSV 格式互转，以及 JSON 美化或压缩（纯本地、零网络、零 API Key）。参数：from (json|yaml|csv) 源格式；to (json|yaml|csv) 目标格式；input (string) 要转换的文本；pretty (boolean, 可选, 默认 true) 输出 JSON 时是否美化；csvAsObject (boolean, 可选, 默认 true) CSV 解析后是否展开为对象数组（首行当表头）。输入上限 200KB。YAML 采用 js-yaml JSON_SCHEMA（YAML 1.2 / JSON 风格）：yes/no/on/off 当字符串，0123 是十进制 123、0o123 是八进制 83；超出 JS 安全整数范围的整数会明确拒绝，不静默改值。',
    parameters: {
      type: 'object',
      properties: {
        from: {
          type: 'string',
          enum: ['json', 'yaml', 'csv'],
          description: '源格式：json / yaml / csv'
        },
        to: {
          type: 'string',
          enum: ['json', 'yaml', 'csv'],
          description: '目标格式：json / yaml / csv'
        },
        input: { type: 'string', description: '要转换的文本（≤200KB）' },
        pretty: { type: 'boolean', description: '输出 JSON 时是否美化（默认 true）' },
        csvAsObject: {
          type: 'boolean',
          description: 'CSV 解析后是否展开为对象数组（默认 true；false 保留二维数组）'
        }
      },
      required: ['from', 'to', 'input'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 5_000 // 纯本地字符串处理，5s 足够
  },
  async execute(args) {
    const from = String(args?.from ?? '').toLowerCase() as 'json' | 'yaml' | 'csv'
    const to = String(args?.to ?? '').toLowerCase() as 'json' | 'yaml' | 'csv'
    const input = String(args?.input ?? '')
    const pretty = args?.pretty !== false // 默认 true
    const csvAsObject = args?.csvAsObject !== false // 默认 true

    const result = convertFormat({ from, to, input, pretty, csvAsObject })
    return result.output
  }
}

// ---- 图片本地处理（压缩 / 缩放 / 格式互转 / 批量；sharp 原生模块，零网络零 API Key） ----
const imageProcessTool: BuiltinTool = {
  schema: {
    id: 'image.process',
    name: 'image_process',
    description:
      '本地图片处理：压缩（调质量）、缩放（指定宽高）、格式互转（JPG/PNG/WebP/AVIF/HEIF/TIFF/GIF），支持批量（最多 20 张、2 张并发）。纯本地，零网络。输入必须是绝对路径，默认不覆盖源文件。上限：50MB 输入 / 30MB 输出 / 4096 像素。参数：input (string, 绝对路径) / operations (array) / batch (array, 可选批量)。',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: '输入图片的绝对路径（JPG/PNG/WebP/HEIF/TIFF/GIF）' },
        output: { type: 'string', description: '可选输出绝对路径；省略则在源文件旁生成 *_optimized.*' },
        operations: {
          type: 'array',
          description: '操作链，按顺序依次执行。每个元素是一个操作对象',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['resize', 'compress', 'convert'], description: '操作类型' },
              width: { type: 'number', description: 'resize 宽度（像素，1-4096）' },
              height: { type: 'number', description: 'resize 高度（像素，1-4096）' },
              fit: { type: 'string', enum: ['inside', 'cover', 'contain'], description: 'resize 裁剪策略，默认 inside（不放大）' },
              quality: { type: 'number', description: 'compress/convert 质量 1-100（默认 80）' },
              format: { type: 'string', enum: ['jpeg', 'png', 'webp', 'avif', 'heif', 'tiff', 'gif'], description: 'convert 目标格式' }
            },
            required: ['type'],
            additionalProperties: false
          }
        },
        batch: {
          type: 'array',
          maxItems: 20,
          description: '批量模式：多组 input + operations 同时处理（最多 20 项）',
          items: {
            type: 'object',
            properties: {
              input: { type: 'string' },
              output: { type: 'string' },
              operations: { type: 'array' }
            },
            required: ['input', 'operations']
          }
        }
      },
      required: ['input', 'operations'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 30_000 // 图片处理可能较慢，单图最多 30s
  },
  async execute(args) {
    const input = String(args?.input ?? '')
    const output = args?.output ? String(args.output) : undefined
    const operations = Array.isArray(args?.operations) ? args.operations : []
    const batch = Array.isArray(args?.batch)
      ? args.batch.map((b: Record<string, unknown>) => ({
          input: String(b.input ?? ''),
          output: b.output ? String(b.output) : undefined,
          operations: Array.isArray(b.operations) ? b.operations : []
        }))
      : undefined

    // 兼容批量
    if (batch !== undefined && batch.length > 0) {
      const results = await runImageProcess({ input: '', operations: [], batch })
      return JSON.stringify(results, null, 2)
    }

    const result = await runImageProcess({ input, output, operations })
    return JSON.stringify(result, null, 2)
  }
}

// ---- PDF 合并（pdf-lib，纯 JS，零网络） ----
const pdfMergeTool: BuiltinTool = {
  schema: {
    id: 'pdf.merge',
    name: 'pdf_merge',
    description:
      '本地合并多个 PDF 文件为一个大 PDF，按 inputs 数组的顺序合并。纯本地，零网络。上限：单文件 100MB / 最多 20 个。参数：inputs (string[], 绝对路径数组) / output (string, 可选输出路径)。',
    parameters: {
      type: 'object',
      properties: {
        inputs: { type: 'array', items: { type: 'string' }, description: '要合并的 PDF 绝对路径数组，按顺序排列' },
        output: { type: 'string', description: '可选，合并后输出路径（省略则在第一个输入旁生成 _merged.pdf）' },
      },
      required: ['inputs'],
      additionalProperties: false,
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 60000,
  },
  async execute(args) {
    const inputs = args.inputs as string[]
    const output = args.output as string | undefined
    const result = await mergePdf({ inputs, output })
    if (!result.ok) throw new Error(`[PDF_MERGE_FAILED] ${result.error}`)
    return JSON.stringify(result, null, 2)
  },
}

// ---- PDF 拆分（pdf-lib，纯 JS，零网络） ----
const pdfSplitTool: BuiltinTool = {
  schema: {
    id: 'pdf.split',
    name: 'pdf_split',
    description:
      '按页码范围拆分 PDF 为多个文件。range 格式："1-3"（第 1 到 3 页）/ "5"（单页）/ "7-"（第 7 页到结尾）/ "1-3, 5, 7-"（多段）。纯本地，零网络。上限：最多拆出 50 个文件 / 单文件 100MB。参数：input (string, 绝对路径) / range (string) / outputDir (string, 可选输出目录)。',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: '要拆分的 PDF 绝对路径' },
        range: { type: 'string', description: '页码范围，比如 "1-3, 5, 7-"' },
        outputDir: { type: 'string', description: '可选，输出目录（省略则在输入文件旁生成 split_*.pdf）' },
      },
      required: ['input', 'range'],
      additionalProperties: false,
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 60000,
  },
  async execute(args) {
    const input = args.input as string
    const range = args.range as string
    const outputDir = args.outputDir as string | undefined
    const result = await splitPdf({ input, range, outputDir })
    if (!result.ok) throw new Error(`[PDF_SPLIT_FAILED] ${result.error}`)
    return JSON.stringify(result, null, 2)
  },
}

// ---- 代码格式化（prettier 本地执行，覆盖 JS/TS/JSON/CSS/HTML/Markdown/YAML/Vue/SVG/GraphQL） ----
const codeFormatTool: BuiltinTool = {
  schema: {
    id: 'code.format',
    name: 'code_format',
    description:
      '本地 prettier 代码格式化（零网络、零 API Key）。参数：code (string) 要格式化的源码；parser (string, 可选) prettier parser 名，支持 ' +
      SUPPORTED_PARSERS.join('/') +
      '；filepath (string, 可选) 源文件路径，不传则尝试从 parser 推断。输入上限 500KB；风格默认：无分号、单引号、无尾逗号、100 列宽。',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '要格式化的源码（≤500KB）' },
        parser: {
          type: 'string',
          enum: SUPPORTED_PARSERS as unknown as string[],
          description: 'prettier parser：babel/typescript/json/css/html/markdown/yaml/graphql/xml/svg ...（可选，不传则从 filepath 扩展名推断或默认 babel）'
        },
        filepath: {
          type: 'string',
          description: '源文件路径（用于扩展名推断 + 支持 embedded parsers 如 Vue 的 CSS-in-JS）'
        }
      },
      required: ['code'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 30_000
  },
  async execute(args) {
    const code = String(args?.code ?? '')
    const parser = args?.parser ? String(args.parser) : undefined
    const filepath = args?.filepath ? String(args.filepath) : undefined
    const result = await formatCode({ code, parser, filepath })
    // 有改动才返回格式化结果；否则直接回原文（避免 prettier 格式化导致的无意义替换）
    return result.changed ? result.formatted : code
  }
}

// ---- ZIP 打包（archiver 纯本地，零网络） ----
const archiveCreateTool: BuiltinTool = {
  schema: {
    id: 'archive.create',
    name: 'archive_create',
    description:
      '将多个文件/目录打包成一个 ZIP。纯本地（archiver），零网络。参数：inputs (string[]) 要打包的文件或目录绝对路径数组；output (string, 可选) 输出 zip 绝对路径；rootName (string, 可选) 归档内的根目录名，不填则平铺。上限 100 个输入 / 200MB 总大小。',
    parameters: {
      type: 'object',
      properties: {
        inputs: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: '文件/目录绝对路径数组，至少一个'
        },
        output: { type: 'string', description: '可选，输出 zip 绝对路径（省略则在第一个输入旁生成 archive_时间戳.zip）' },
        rootName: { type: 'string', description: '可选，归档根目录名（不填则平铺）' },
      },
      required: ['inputs'],
      additionalProperties: false,
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 60_000,
  },
  async execute(args) {
    const inputs = args.inputs as string[]
    const output = args.output as string | undefined
    const rootName = args.rootName as string | undefined
    const result = await createZip({ inputs, output, rootName })
    if (!result.ok) throw new Error(`[ARCHIVE_CREATE_FAILED] ${result.error}`)
    return JSON.stringify(result, null, 2)
  },
}

/** archive_extract 结果的“这个目录在哪”说明：fs/shell 都锚定工作目录，归档工具却接受任意绝对路径 */
interface ArchiveWorkspaceInfo {
  configured: boolean
  path: string | null
  /** 工作目录内时为可传给 fs_list/shell_exec 的相对路径；工作目录外为 null */
  relativePath: string | null
  insideWorkspace: boolean
  hint: string
}

function archiveWorkspaceInfo(outputDir: string, workspaceDir: string): ArchiveWorkspaceInfo {
  if (!workspaceDir) {
    return {
      configured: false,
      path: null,
      relativePath: null,
      insideWorkspace: false,
      hint: '未设置 Agent 工作目录，shell_exec/fs_list 都不可用；只能用 archive_extract 返回的绝对路径访问该目录。'
    }
  }
  const relRaw = path.relative(workspaceDir, outputDir)
  const inside = relRaw === '' || (!relRaw.startsWith('..') && !path.isAbsolute(relRaw))
  const relativePath = inside ? relRaw.replace(/\\/g, '/') || '.' : null
  return {
    configured: true,
    path: workspaceDir,
    relativePath,
    insideWorkspace: inside,
    hint: inside
      ? `目录在工作目录内；后续 fs_list 可用 path="${relativePath}"，shell_exec 的 cwd 默认也是工作目录。`
      : `目录不在当前工作目录内；shell_exec 的 cwd 锚定工作目录，不能用裸目录名访问。请用返回的绝对路径 "${outputDir}" 复查，或把 outputDir 放到工作目录内。`
  }
}

/** outputDir 必须落在配置的工作目录内；工作目录本身也算在内 */
function isInsideWorkspace(target: string, workspaceDir: string): boolean {
  const rel = path.relative(workspaceDir, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

// ---- ZIP 解压（unzipper 纯本地，零网络；防 zip slip + 防 zip bomb + outputDir 边界） ----
const archiveExtractTool: BuiltinTool = {
  schema: {
    id: 'archive.extract',
    name: 'archive_extract',
    description:
      '解压 ZIP 到指定目录。纯本地（unzipper），零网络。参数：input (string) zip 文件绝对路径；outputDir (string, 可选) 输出目录（省略则用 zip 同名目录；配置了 Agent 工作目录时必须位于工作目录内，相对路径按工作目录解析）；overwrite (boolean, 可选) 是否覆盖已存在文件，默认 false。内置防 zip slip（路径穿越）+ 防 zip bomb（单文件 200MB / 总量 500MB）+ outputDir 工作目录边界校验。',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'zip 文件绝对路径' },
        outputDir: { type: 'string', description: '可选，输出目录；配置工作目录时必须在工作目录内，.. 规范化后越界会被拒绝' },
        overwrite: { type: 'boolean', description: '可选，是否覆盖已存在文件，默认 false' },
      },
      required: ['input'],
      additionalProperties: false,
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 60_000,
  },
  async execute(args) {
    // 前置闸：input 是纯本地必填参数，先于动态 import(fs-tools) 与工作目录解析校验。
    const input = requireNonEmpty(args.input, 'input')
    const outputDirRaw = args.outputDir as string | undefined
    const overwrite = args.overwrite as boolean | undefined
    const { getWorkspaceDir, assertWithinWorkspaceByRealpath } = await import('./fs-tools')
    const workspaceDir = getWorkspaceDir()

    const defaultOutputDir = path.resolve(input).replace(/\.zip$/i, '')
    const outputDirAbs = path.isAbsolute(outputDirRaw ?? defaultOutputDir)
      ? path.resolve(outputDirRaw ?? defaultOutputDir)
      : path.resolve(workspaceDir || process.cwd(), outputDirRaw ?? defaultOutputDir)

    // 工作目录是 Agent 可见文件的边界；解压前先拦住 normalize 后越界的 outputDir。
    if (workspaceDir && !isInsideWorkspace(outputDirAbs, workspaceDir)) {
      throw new Error(
        `[ARCHIVE_OUTPUT_OUTSIDE_WORKSPACE] outputDir 必须位于 Agent 工作目录内：${workspaceDir}；实际解析为 ${outputDirAbs}（原始输入：${outputDirRaw ?? input}）`
      )
    }
    // 词法边界过了不代表真实落点在里面：工作目录内的 junction/符号链接可能指向外部，
    // 复用 fs-tools 的逐段链接校验把真实落点钳回工作目录（与 fs.* / shell_exec 同一口径）。
    if (workspaceDir) {
      try {
        assertWithinWorkspaceByRealpath(outputDirAbs, workspaceDir)
      } catch (e) {
        throw new Error(
          `[ARCHIVE_OUTPUT_OUTSIDE_WORKSPACE] outputDir 经符号链接解析后越出 Agent 工作目录：${workspaceDir}；实际解析为 ${outputDirAbs}（${errMsg(e)}）`
        )
      }
    }

    const result = await extractZip({ input, outputDir: outputDirAbs, overwrite })
    if (!result.ok) throw new Error(`[ARCHIVE_EXTRACT_FAILED] ${result.error}`)
    // fs-tools 顶层会拉起 Electron/DB 依赖；只有真正执行解压时才动态载入，
    // 避免纯计算类工具测试在 import builtin 时被工作目录配置拖下水。
    const workspace = archiveWorkspaceInfo(result.outputDir, workspaceDir)
    return JSON.stringify({ ...result, workspace }, null, 2)
  },
}

export const BUILTIN_TOOLS: BuiltinTool[] = [
  timeNowTool,
  calculatorTool,
  webFetchTool,
  webSearchTool,
  jsEvalTool,
  weatherTool,
  formatConvertTool,
  imageProcessTool,
  pdfMergeTool,
  pdfSplitTool,
  codeFormatTool,
  archiveCreateTool,
  archiveExtractTool,
  exchangeRateTool,
  ipLookupTool,
  cryptoPriceTool,
  publicHolidayTool,
  wikiSummaryTool,
  airQualityTool,
  dictionaryTool,
  translateTool,
  worldBankTool,
  btcFeesTool,
  metalPriceTool,
  earthquakeTool,
  sunTimesTool,
  calendarReadTool,
  kbSearchTool,
  todoWriteTool,
  memorySaveTool,
  reminderSetTool,
  reminderListTool,
  reminderCancelTool,
  delegateTaskTool
]

// ---- 辅助：安全的数学表达式求值 ----
// 安全设计（修复原 new Function 沙箱逃逸 RCE）：
//  1. 字符白名单：仅数字/运算符/括号/逗号/点/字母/下划线，无引号、反引号、方括号、
//     分号、等号、反斜杠——无法构造字符串、属性下标或语句；
//  2. 标识符白名单：剥掉数字字面量（含科学计数法）后，剩余标识符必须全部在函数
//     白名单内。原实现仅解构白名单函数，process/globalThis 等自由标识符仍沿作用域
//     链可达全局，可经 process.mainModule.require(...) 任意执行命令；
//  3. vm 纵深防御：在无原型空沙箱对象 + 独立 V8 realm 中求值（100ms 超时），
//     白名单之外的内置对象（Function/Object 等）在 realm 内也无名字可达。
const MATH_ALLOWED: Record<string, number | ((...args: number[]) => number)> = {
  abs: Math.abs,
  sqrt: Math.sqrt,
  min: Math.min,
  max: Math.max,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  ln: Math.log,
  log: Math.log10,
  log10: Math.log10,
  exp: Math.exp,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
  PI: Math.PI,
  E: Math.E
}
const MATH_ALLOWED_KEYS = new Set(Object.keys(MATH_ALLOWED))

/** 安全数学表达式求值（白名单 + vm 沙箱）。导出供测试 */
export function safeMathEval(expr: string): number {
  if (expr.length > 500) throw new Error('表达式过长（上限 500 字符）')
  // 仅允许：数字、空格、运算符、()、函数名、点
  if (!/^[\d\s+\-*/%().,a-z_]+$/i.test(expr)) {
    throw new Error('表达式包含非法字符')
  }
  // 标识符白名单：数字字面量（含 1.5e-3 科学计数法）剥掉后，逐个校验剩余标识符
  const withoutNumbers = expr.replace(/\d+\.?\d*(?:[eE][+-]?\d+)?/g, ' ')
  for (const ident of withoutNumbers.match(/[a-z_][a-z0-9_]*/gi) ?? []) {
    if (!MATH_ALLOWED_KEYS.has(ident)) throw new Error(`不允许的标识符: ${ident}`)
  }
  try {
    const sandbox = Object.create(null) as Record<string, unknown>
    Object.assign(sandbox, MATH_ALLOWED)
    const context = vm.createContext(sandbox)
    // 超时是有界保险，不是主防线：防线是上面的字符白名单 + 标识符白名单（写不出循环，
    // 幂运算也只是浮点，实测 9**9**9 用 1ms 溢出成 Infinity）。原来给 100ms，
    // 结果机器一忙（全量跑批 240 worker）连合法表达式都会被墙钟超时误判成「求值失败」。
    const result: unknown = vm.runInContext(`(${expr})`, context, { timeout: 1000 })
    if (typeof result !== 'number' || !Number.isFinite(result)) {
      throw new Error('结果不是有限数字')
    }
    return result
  } catch (e) {
    throw new Error(`表达式求值失败: ${errMsg(e)}`)
  }
}

// ---- 辅助：从 HTML 抽取正文已抽到 ../net/readable.ts（web_fetch 与 deep 共用）----

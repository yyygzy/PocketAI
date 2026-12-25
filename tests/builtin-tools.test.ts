// builtin 工具聚合与 execute 测试
//
// 覆盖 src/main/tools/builtin.ts：
//  - BUILTIN_TOOLS 聚合：13 个 tool，id 集合
//  - timeNowTool.execute：无参/offset_days 偏移/非数字兜底
//  - calculatorTool.execute：正常表达式/空表达式/非法表达式
//  - webFetchTool.execute：mock safeFetch + 真 cheerio 解析小 HTML；空 url/非 http(s)/HTTP 非 2xx
//  - webSearchTool.execute：mock runWebSearch 返回 hits/空数组；空 query
//  - jsEvalTool.execute：mock runJsEval 透传；空 code
//
// 不重复测：safeMathEval（builtin-safematheval.test.ts 已覆盖 13 用例）。
// 不测：weatherTool（weather.test.ts 独立测）、calendarRead/kbSearch/todoWrite/memorySave/reminder（各有独立测试）。
//
// 策略：builtin.ts 顶层 import 重依赖链，全部 mock 为 stub（同 builtin-safematheval.test.ts 范式）；
//       webFetchTool 用真 cheerio（dependencies 已装）测小 HTML 解析。
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../src/main/tools/websearch', () => ({ runWebSearch: vi.fn() }))
vi.mock('../src/main/sandbox/js-eval-runner', () => ({ runJsEval: vi.fn() }))
vi.mock('../src/main/net/safe-fetch', () => ({ safeFetch: vi.fn() }))
vi.mock('../src/main/tools/weather', () => ({ weatherTool: { schema: { id: 'weather.query' }, execute: vi.fn() } }))
vi.mock('../src/main/tools/calendar-ics', () => ({ calendarReadTool: { schema: { id: 'calendar.read' }, execute: vi.fn() } }))
vi.mock('../src/main/tools/kb-search', () => ({ kbSearchTool: { schema: { id: 'kb_search' }, execute: vi.fn() } }))
vi.mock('../src/main/tools/todo-write', () => ({ todoWriteTool: { schema: { id: 'todo_write' }, execute: vi.fn() } }))
vi.mock('../src/main/tools/memory-save', () => ({ memorySaveTool: { schema: { id: 'memory_save' }, execute: vi.fn() } }))
vi.mock('../src/main/tools/reminder', () => ({
  reminderSetTool: { schema: { id: 'reminder.set' }, execute: vi.fn() },
  reminderListTool: { schema: { id: 'reminder.list' }, execute: vi.fn() },
  reminderCancelTool: { schema: { id: 'reminder.cancel' }, execute: vi.fn() }
}))

// P7：archive_extract 的工作目录提示要读 fs-tools，这里只验证返回结构。
// 动态 import 的 fs-tools 与真实 extractZip 都替身掉，避免拉 Electron/DB 依赖和真解压。
const archiveState = vi.hoisted(() => ({
  workspace: 'C:\\agent-workspace',
  extractResult: undefined as
    | { ok: true; outputDir: string; totalFiles: number; totalBytes: number }
    | { ok: false; error: string }
    | undefined
}))
vi.mock('../src/main/tools/archive-process', () => ({
  createZip: vi.fn(),
  extractZip: vi.fn(() => Promise.resolve(archiveState.extractResult))
}))
vi.mock('../src/main/tools/fs-tools', () => ({
  getWorkspaceDir: () => archiveState.workspace,
  // V4-Iter-595：archive.extract 增加真实落点校验（junction/符号链接）；这里工作目录是假路径，
  // 只测返回结构，链接校验替身为空实现
  assertWithinWorkspaceByRealpath: vi.fn()
}))

import { extractZip } from '../src/main/tools/archive-process'
import { BUILTIN_TOOLS } from '../src/main/tools/builtin'
import { safeFetch } from '../src/main/net/safe-fetch'
import { runWebSearch } from '../src/main/tools/websearch'
import { runJsEval } from '../src/main/sandbox/js-eval-runner'

const mockSafeFetch = vi.mocked(safeFetch)
const mockRunWebSearch = vi.mocked(runWebSearch)
const mockRunJsEval = vi.mocked(runJsEval)

function findTool(id: string) {
  const t = BUILTIN_TOOLS.find((x) => x.schema.id === id)
  if (!t) throw new Error(`tool ${id} not in BUILTIN_TOOLS`)
  return t
}

beforeEach(() => {
  vi.clearAllMocks()
})

// ── BUILTIN_TOOLS 聚合 ────────────────────────────────────

describe('BUILTIN_TOOLS 聚合', () => {
  it('含 34 个工具', () => {
    // 这一条是**有意的绊线**：加一个内置工具会抬高每个助手的可见面（'*' 直接覆盖内置），
    // 所以必须显式改这里。V4-Iter-144 加的是第 14 个：agent.delegate（委派本身）；
    // v77 加的是第 15-22 个：8 枚免 Key 免费公共 API 工具（free-api.ts，全部 permission=auto）；
    // v79 加的是第 23-27 个：世界银行/链上费率/金银/地震/日出日落（同一文件）；
    // v80 加的是第 28 个：format.convert（本地格式转换，permission=auto）
    // v81 加的是第 29 个：image.process（本地图片处理，permission=auto）
    // v82 起又加 5 个：pdf.merge / pdf.split / code.format / archive.create / archive.extract
    expect(BUILTIN_TOOLS).toHaveLength(34)
  })

  it('id 集合包含全部预期工具', () => {
    const ids = BUILTIN_TOOLS.map((t) => t.schema.id)
    expect(ids).toEqual(
      expect.arrayContaining([
        'time.now', 'calculator', 'web.fetch', 'web.search', 'js.eval',
        'weather.query', 'exchange.rate', 'ip.lookup', 'crypto.price',
        'holiday.public', 'wiki.summary', 'air.quality', 'dict.en', 'translate.mymemory',
        'worldbank.indicator', 'btc.fees', 'metal.price', 'earthquake.feed', 'sun.times',
        'calendar.read', 'kb_search', 'todo_write',
        'memory_save', 'reminder.set', 'reminder.list', 'reminder.cancel',
        'agent.delegate', 'format.convert', 'image.process',
        'pdf.merge', 'pdf.split', 'code.format', 'archive.create', 'archive.extract'
      ])
    )
  })

  it('每个 tool 有 schema + execute', () => {
    for (const t of BUILTIN_TOOLS) {
      expect(t.schema).toBeTruthy()
      expect(typeof t.execute).toBe('function')
    }
  })
})

// ── time.now ─────────────────────────────────────────────

describe('time.now execute', () => {
  const tool = findTool('time.now')

  it('无参数 → 返回当前时间，offset_days=0', async () => {
    const before = Date.now()
    const out = JSON.parse(await tool.execute({}))
    const after = Date.now()
    expect(out.offset_days).toBe(0)
    expect(out.timestamp).toBeGreaterThanOrEqual(before)
    expect(out.timestamp).toBeLessThanOrEqual(after)
    expect(out.iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    expect(out.local).toBeTruthy()
    expect(out.weekday).toMatch(/^星期[日一二三四五六]$/)
    expect(out.tz).toBeTruthy()
  })

  it('offset_days=100 → timestamp 接近 now + 100 天', async () => {
    const before = Date.now()
    const out = JSON.parse(await tool.execute({ offset_days: 100 }))
    const expectedMin = before + 100 * 86_400_000 - 1000
    const expectedMax = Date.now() + 100 * 86_400_000 + 1000
    expect(out.offset_days).toBe(100)
    expect(out.timestamp).toBeGreaterThanOrEqual(expectedMin)
    expect(out.timestamp).toBeLessThanOrEqual(expectedMax)
  })

  it('offset_days=-3 → 3 天前', async () => {
    const before = Date.now()
    const out = JSON.parse(await tool.execute({ offset_days: -3 }))
    expect(out.offset_days).toBe(-3)
    expect(out.timestamp).toBeLessThan(before)
  })

  it('offset_days 按本地日历日加、保留钟点与星期（DST 切换日不是固定 24h；V4-Iter-587）', async () => {
    vi.useFakeTimers()
    // 美东 2026-03-07 23:30 EST，次日 3/8 02:00 切到 EDT（当天只有 23 小时）；
    // 在 TZ=America/New_York 下运行本文件时，固定 86_400_000ms 会错成 3/9 00:30 星期一。
    const now = new Date(2026, 2, 7, 23, 30, 0)
    vi.setSystemTime(now)
    try {
      const out = JSON.parse(await tool.execute({ offset_days: 1 }))
      const expected = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds())
      const pad = (n: number) => String(n).padStart(2, '0')
      expect(out.timestamp).toBe(expected.getTime())
      expect(out.local).toContain(
        `${expected.getFullYear()}/${expected.getMonth() + 1}/${expected.getDate()} ${pad(expected.getHours())}:${pad(expected.getMinutes())}:00`
      )
      expect(out.weekday).toBe(`星期${['日', '一', '二', '三', '四', '五', '六'][expected.getDay()]}`)
    } finally {
      vi.useRealTimers()
    }
  })

  it('schema 声明 offset_days 为整数并带范围', () => {
    const params = tool.schema.parameters as { properties: Record<string, Record<string, unknown>> }
    expect(params.properties.offset_days).toMatchObject({
      type: 'integer',
      minimum: -365000,
      maximum: 365000
    })
  })

  it('小数 / 非数字 / NaN / Infinity → 明确拒绝', async () => {
    for (const bad of [0.5, 1.9, -0.5, 'abc', NaN, Infinity]) {
      await expect(tool.execute({ offset_days: bad })).rejects.toThrow(/TIME_OFFSET_INVALID/)
    }
  })

  it('超出 ±365000 天 → 明确拒绝，不再产出负年份时间戳', async () => {
    await expect(tool.execute({ offset_days: -1000000 })).rejects.toThrow(/超出允许范围/)
    await expect(tool.execute({ offset_days: 365001 })).rejects.toThrow(/TIME_OFFSET_INVALID/)
  })
})

// ── calculator ───────────────────────────────────────────

describe('calculator execute', () => {
  const tool = findTool('calculator')

  it('正常表达式 → {expression, result}', async () => {
    const out = JSON.parse(await tool.execute({ expression: '2 + 3 * 4' }))
    expect(out.expression).toBe('2 + 3 * 4')
    expect(out.result).toBe(14)
  })

  it('空表达式 → 抛错', async () => {
    await expect(tool.execute({ expression: '' })).rejects.toThrow('expression 不能为空')
    await expect(tool.execute({ expression: '   ' })).rejects.toThrow('expression 不能为空')
  })

  it('非法表达式 → 抛错（走 safeMathEval）', async () => {
    await expect(tool.execute({ expression: 'process' })).rejects.toThrow('不允许的标识符')
  })
})

// ── web.fetch ────────────────────────────────────────────

describe('web.fetch execute', () => {
  const tool = findTool('web.fetch')

  const sampleHtml = `<!doctype html>
<html><head><title>测试页面</title></head>
<body>
  <nav>导航栏</nav>
  <script>var x=1</script>
  <main><article><p>这是正文内容，应当被抽取。</p></article></main>
  <footer>页脚</footer>
</body></html>`

  it('空 url → 抛错', async () => {
    await expect(tool.execute({ url: '' })).rejects.toThrow('url 不能为空')
  })

  it('非 http(s) 协议 → 抛错', async () => {
    await expect(tool.execute({ url: 'ftp://x.example' })).rejects.toThrow('url 必须以 http:// 或 https:// 开头')
    await expect(tool.execute({ url: 'example.com' })).rejects.toThrow('url 必须以')
  })

  it('HTTP 非 2xx → 抛错', async () => {
    mockSafeFetch.mockResolvedValueOnce({ status: 404, body: Buffer.alloc(0) } as any)
    await expect(tool.execute({ url: 'https://example.com/404' })).rejects.toThrow('HTTP 404')
  })

  it('正常抓取 → 返回 {url, title, content}', async () => {
    mockSafeFetch.mockResolvedValueOnce({ status: 200, body: Buffer.from(sampleHtml, 'utf8') } as any)
    const out = JSON.parse(await tool.execute({ url: 'https://example.com' }))
    expect(out.url).toBe('https://example.com')
    expect(out.title).toBe('测试页面')
    expect(out.content).toContain('这是正文内容')
    expect(out.content).not.toContain('导航栏')
    expect(out.content).not.toContain('var x=1')
    expect(out.content).not.toContain('页脚')
  }, 20_000) // 首次 await import('cheerio') 冷加载约 2s，全量并行跑时需放宽

  it('maxChars 截断 → 末尾加 …', async () => {
    const longBody = '<html><head><title>x</title></head><body><main>' + 'a'.repeat(100) + '</main></body></html>'
    mockSafeFetch.mockResolvedValueOnce({ status: 200, body: Buffer.from(longBody, 'utf8') } as any)
    const out = JSON.parse(await tool.execute({ url: 'https://example.com', maxChars: 10 }))
    expect(out.content.length).toBeLessThanOrEqual(11) // 10 + …
    expect(out.content).toMatch(/…$/)
  })

  it('maxChars 不传 → 默认 8000；非正数 → 拒绝而非静默回退', async () => {
    mockSafeFetch.mockResolvedValueOnce({ status: 200, body: Buffer.from(sampleHtml, 'utf8') } as any)
    const out = JSON.parse(await tool.execute({ url: 'https://example.com' }))
    expect(out.content).toContain('这是正文内容')
    await expect(tool.execute({ url: 'https://example.com', maxChars: -5 }))
      .rejects.toThrow('maxChars 必须在 1-100000 之间')
  })
})

// ── web.search ───────────────────────────────────────────

describe('web.search execute', () => {
  const tool = findTool('web.search')

  it('空 query → 抛错', async () => {
    await expect(tool.execute({ query: '' })).rejects.toThrow('query 不能为空')
    await expect(tool.execute({ query: '   ' })).rejects.toThrow('query 不能为空')
  })

  it('有结果 → {query, results}', async () => {
    mockRunWebSearch.mockResolvedValueOnce([
      { title: '结果1', url: 'https://r1.example', snippet: '摘要1' }
    ])
    const out = JSON.parse(await tool.execute({ query: 'test' }))
    expect(out.query).toBe('test')
    expect(out.results).toHaveLength(1)
    expect(out.results[0].title).toBe('结果1')
  })

  it('无结果 → {query, results:[], note}', async () => {
    mockRunWebSearch.mockResolvedValueOnce([])
    const out = JSON.parse(await tool.execute({ query: 'noresults' }))
    expect(out.results).toEqual([])
    expect(out.note).toBeTruthy()
  })

  it('count 透传给 runWebSearch', async () => {
    mockRunWebSearch.mockResolvedValueOnce([])
    await tool.execute({ query: 'x', count: 8 })
    expect(mockRunWebSearch).toHaveBeenCalledWith('x', 8, undefined, undefined)
  })

  it('depth=deep 透传给 runWebSearch；非法/缺省得 undefined（交给 adapter 按配置解析）', async () => {
    mockRunWebSearch.mockResolvedValueOnce([])
    await tool.execute({ query: 'x', depth: 'deep' })
    expect(mockRunWebSearch).toHaveBeenLastCalledWith('x', NaN, undefined, 'deep')

    mockRunWebSearch.mockResolvedValueOnce([])
    await tool.execute({ query: 'x', depth: 'turbo' })
    expect(mockRunWebSearch).toHaveBeenLastCalledWith('x', NaN, undefined, undefined)
  })

  it('deep 结果 → 直接返回纯文本清单，不再套 JSON 信封', async () => {
    mockRunWebSearch.mockResolvedValueOnce({
      depth: 'deep',
      query: 'x',
      results: [],
      text: '深度检索（3 路）：无搜索结果',
      angles: 3,
      truncated: false
    })
    const out = await tool.execute({ query: 'x', depth: 'deep' })
    expect(out).toBe('深度检索（3 路）：无搜索结果')
    expect(() => JSON.parse(out)).toThrow()
  })

  it('未启用（code=WEB_SEARCH_DISABLED）→ 返回可引导 JSON，不抛错', async () => {
    const err = Object.assign(new Error('联网搜索当前未启用'), { code: 'WEB_SEARCH_DISABLED' })
    mockRunWebSearch.mockRejectedValueOnce(err)
    const out = JSON.parse(await tool.execute({ query: '今天新闻' }))
    expect(out.ok).toBe(false)
    expect(out.code).toBe('WEB_SEARCH_DISABLED')
    expect(out.hint).toContain('「+」')
    expect(out.hint).toContain('SearXNG')
  })

  it('其它错误（429/401）仍抛出，交给引擎按 isError 回灌', async () => {
    mockRunWebSearch.mockRejectedValueOnce(new Error('搜索服务限流（HTTP 429）'))
    await expect(tool.execute({ query: 'q' })).rejects.toThrow('HTTP 429')
  })
})

// ── js.eval ──────────────────────────────────────────────

describe('js.eval execute', () => {
  const tool = findTool('js.eval')

  it('空 code → 抛错', async () => {
    await expect(tool.execute({ code: '' })).rejects.toThrow('code 不能为空')
    await expect(tool.execute({ code: '   ' })).rejects.toThrow('code 不能为空')
  })

  it('有 code → 透传 runJsEval 结果', async () => {
    mockRunJsEval.mockResolvedValueOnce('eval-result')
    const out = await tool.execute({ code: 'return 1+2' })
    expect(out).toBe('eval-result')
    expect(mockRunJsEval).toHaveBeenCalledWith('return 1+2', undefined)
  })
})

// ── archive.extract：P7 工作目录归属提示 ───────────────────────

describe('archive.extract execute — workspace 提示', () => {
  const tool = findTool('archive.extract')
  const mockExtract = vi.mocked(extractZip)

  beforeEach(() => {
    archiveState.workspace = 'C:\\agent-workspace'
    mockExtract.mockReset()
  })

  it('输出目录在工作目录内 → relativePath 可直接给 fs_list/shell_exec 用', async () => {
    const outputDir = 'C:\\agent-workspace\\extract_test'
    mockExtract.mockResolvedValueOnce({ ok: true, outputDir, totalFiles: 2, totalBytes: 77 })
    const out = JSON.parse(await tool.execute({ input: 'a.zip', outputDir }))
    expect(out.workspace.configured).toBe(true)
    expect(out.workspace.insideWorkspace).toBe(true)
    expect(out.workspace.relativePath).toBe('extract_test')
    expect(out.workspace.hint).toContain('fs_list')
  })

  it('输出目录在工作目录外 → 解压前拒绝，不落盘', async () => {
    const outputDir = 'E:\\Moxia\\extract_test'
    await expect(tool.execute({ input: 'a.zip', outputDir })).rejects.toThrow(/ARCHIVE_OUTPUT_OUTSIDE_WORKSPACE/)
    expect(mockExtract).not.toHaveBeenCalled()
  })

  it('outputDir 的 .. 规范化后越界 → 拒绝', async () => {
    const outputDir = 'C:\\agent-workspace\\depth1\\..\\..\\escape_test'
    await expect(tool.execute({ input: 'a.zip', outputDir })).rejects.toThrow(/ARCHIVE_OUTPUT_OUTSIDE_WORKSPACE/)
    expect(mockExtract).not.toHaveBeenCalled()
  })

  it('相对 outputDir 按工作目录解析，仍在工作目录内 → 允许', async () => {
    const outputDir = 'C:\\agent-workspace\\rel_out'
    mockExtract.mockResolvedValueOnce({ ok: true, outputDir, totalFiles: 1, totalBytes: 9 })
    const out = JSON.parse(await tool.execute({ input: 'a.zip', outputDir: 'rel_out' }))
    expect(mockExtract).toHaveBeenCalledWith({ input: 'a.zip', outputDir: outputDir, overwrite: undefined })
    expect(out.workspace.insideWorkspace).toBe(true)
  })

  it('未配置工作目录 → 只给绝对路径提示', async () => {
    archiveState.workspace = ''
    const outputDir = 'E:\\Moxia\\extract_test'
    mockExtract.mockResolvedValueOnce({ ok: true, outputDir, totalFiles: 2, totalBytes: 77 })
    const out = JSON.parse(await tool.execute({ input: 'a.zip', outputDir }))
    expect(out.workspace.configured).toBe(false)
    expect(out.workspace.hint).toContain('绝对路径')
  })

  it('解压失败 → 抛统一错误，不附加 workspace 字段', async () => {
    mockExtract.mockResolvedValueOnce({ ok: false, error: '输入路径不存在: bad.zip' })
    await expect(
      tool.execute({ input: 'bad.zip', outputDir: 'C:\\agent-workspace\\bad_out' })
    ).rejects.toThrow(/\[ARCHIVE_EXTRACT_FAILED\] 输入路径不存在: bad\.zip/)
  })
})

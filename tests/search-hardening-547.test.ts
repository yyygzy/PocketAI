// V4-Iter-547 搜索模块加固回归：
// ① provider 响应数组里混入 null/非对象或结构变体时不再整次搜索崩在 .map/.title 上；
// ② deep 补读正文按 Content-Type charset 解码（gbk/gb2312 中文站点不再整页 U+FFFD）；
// ③ 贴 500 字上限的 query 不再生成被截成同一个串的重复检索路；
// ④ registry / deep 的标题/摘要/正文截断不切开代理对。
import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/main/search/provider-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/search/provider-fetch')>()
  return { ...actual, providerFetchJson: vi.fn() }
})

import { providerFetchJson } from '../src/main/search/provider-fetch'
import { bochaProvider } from '../src/main/search/providers/bocha'
import { tavilyProvider } from '../src/main/search/providers/tavily'
import { searxngProvider } from '../src/main/search/providers/searxng'
import {
  buildSearchAngles,
  decodeHtmlBody,
  renderDeepText
} from '../src/main/search/deep'
import { normalizeSearchHits } from '../src/main/search/registry'

const mockFetchJson = vi.mocked(providerFetchJson)
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const GBK_CHEWEN = [0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4] // GBK「中文测试」

describe('search providers — 坏响应/坏条目不把整次搜索打崩', () => {
  it('bocha：webPages.value 不是数组时返回空列表（旧实现 .map 抛 TypeError）', async () => {
    mockFetchJson.mockResolvedValueOnce({ data: { webPages: { value: { unexpected: true } } } })
    const hits = await bochaProvider.search({
      query: 'q',
      count: 5,
      apiKey: 'k',
      baseUrl: '',
      signal: new AbortController().signal
    })
    expect(hits).toEqual([])
  })

  it('bocha：数组里混入 null/非对象条目被跳过，好条目保留', async () => {
    mockFetchJson.mockResolvedValueOnce({
      data: {
        webPages: {
          value: [null, 'oops', { name: '标题', url: 'https://a.test', snippet: '摘要' }]
        }
      }
    })
    const hits = await bochaProvider.search({
      query: 'q',
      count: 5,
      apiKey: 'k',
      baseUrl: '',
      signal: new AbortController().signal
    })
    expect(hits).toEqual([{ title: '标题', url: 'https://a.test', snippet: '摘要' }])
  })

  it('tavily：results 含 null 条目被跳过，好条目保留', async () => {
    mockFetchJson.mockResolvedValueOnce({
      results: [null, 123, { title: 'T', url: 'https://t.test', content: 'c' }]
    })
    const hits = await tavilyProvider.search({
      query: 'q',
      count: 5,
      apiKey: 'k',
      baseUrl: '',
      signal: new AbortController().signal
    })
    expect(hits).toEqual([{ title: 'T', url: 'https://t.test', snippet: 'c' }])
  })

  it('searxng：results 含坏条目被跳过，好条目保留', async () => {
    mockFetchJson.mockResolvedValueOnce({
      results: [undefined, { title: 'S', url: 'https://s.test', content: 'k' }]
    })
    const hits = await searxngProvider.search({
      query: 'q',
      count: 5,
      apiKey: '',
      baseUrl: 'https://searx.test',
      signal: new AbortController().signal
    })
    expect(hits).toEqual([{ title: 'S', url: 'https://s.test', snippet: 'k' }])
  })
})

describe('decodeHtmlBody — 补读正文按 charset 解码', () => {
  it('charset=gbk 的字节解出正确中文（旧实现按 UTF-8 硬读整页 U+FFFD）', () => {
    const buf = Buffer.concat([
      Buffer.from('<html><body>', 'utf8'),
      Buffer.from(GBK_CHEWEN),
      Buffer.from('</body></html>', 'utf8')
    ])
    const html = decodeHtmlBody(buf, { 'content-type': 'text/html; charset=gbk' })
    expect(html).toContain('中文测试')
    expect(html).not.toContain('\uFFFD')
  })

  it('大写 Content-Type 头 + gb2312 也走 gb18030 超集解码', () => {
    const html = decodeHtmlBody(Buffer.from(GBK_CHEWEN), {
      'Content-Type': 'text/html; CHARSET=GB2312'
    })
    expect(html).toBe('中文测试')
  })

  it('UTF-8 / 无 charset / 不认识的 charset 不抛错并保留原行为', () => {
    expect(decodeHtmlBody(Buffer.from('中文', 'utf8'), { 'content-type': 'text/html; charset=utf-8' })).toBe('中文')
    expect(decodeHtmlBody(Buffer.from('中文', 'utf8'))).toBe('中文')
    expect(decodeHtmlBody(Buffer.from('abc', 'utf8'), { 'content-type': 'text/html; charset=x-nope' })).toBe('abc')
  })
})

describe('buildSearchAngles — 贴上限的 query 不再造重复路', () => {
  it('普通 query 仍是 3 路', () => {
    expect(buildSearchAngles('量子计算')).toEqual(['量子计算', '量子计算 最新', '量子计算 分析'])
  })

  it('500 字 / 498 字 query 只发原 query 一路；497 字仍可追加变体', () => {
    expect(buildSearchAngles('x'.repeat(500))).toEqual(['x'.repeat(500)])
    expect(buildSearchAngles('x'.repeat(498))).toEqual(['x'.repeat(498)])
    const nearly = 'x'.repeat(497)
    expect(buildSearchAngles(nearly)).toEqual([nearly, `${nearly} 最新`, `${nearly} 分析`])
  })
})

describe('搜索截断不切开代理对', () => {
  it('registry：标题 200 字边界落 emoji 半对时退一位再补 …', () => {
    const hits = normalizeSearchHits(
      [{ title: `${'a'.repeat(199)}😀tail`, url: 'https://u.test/x', snippet: 's' }],
      5
    )
    expect(hits[0]?.title).toBe(`${'a'.repeat(199)}…`)
    expect(LONE_SURROGATE.test(hits[0]?.title ?? '')).toBe(false)
    // 完整落在上限内则保留整个 emoji
    const kept = normalizeSearchHits(
      [{ title: `${'a'.repeat(198)}😀tail`, url: 'https://u.test/y', snippet: 's' }],
      5
    )
    expect(kept[0]?.title.startsWith(`${'a'.repeat(198)}😀`)).toBe(true)
  })

  it('deep：摘要 80 字边界同理', () => {
    const out = renderDeepText(
      [{ title: 'T', url: 'https://u.test/z', snippet: `${'a'.repeat(79)}😀tail` }],
      3
    )
    expect(out.truncated).toBe(true)
    expect(LONE_SURROGATE.test(out.text)).toBe(false)
    expect(out.text).toContain(`摘要：${'a'.repeat(79)}…`)
  })
})

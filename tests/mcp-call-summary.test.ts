// MCP 调用记录的预览文本（U-08：只记形状/哈希，原值一个字符都不留）
//
// 这张表要长期留在 app.db 里，而 none 模式下 app.db 是明文；入参/结果正文中的
// 对话内容、文件路径、私人文档都是 PII。这里断言的是「原值绝不出现在预览里」，
// 同时仍能用键名/类型/短哈希对账「哪次调用、参数变没变」。
import { describe, it, expect } from 'vitest'
import {
  summarizeMcpArgs,
  summarizeMcpResult,
  summarizeMcpError,
  redactStrings,
  MCP_CALL_ARGS_PREVIEW_CHARS,
  MCP_CALL_RESULT_PREVIEW_CHARS
} from '../src/main/mcp/call-summary'

describe('summarizeMcpArgs', () => {
  it('普通入参只留键名/类型/哈希，不存值本体', () => {
    const out = summarizeMcpArgs({ url: 'https://a.test', limit: 5 })!
    expect(out).toMatch(/^args#[0-9a-f]{12} /)
    expect(out).toContain('url:string#')
    expect(out).toContain('limit:number#')
    expect(out).not.toContain('https://a.test')
    expect(out).not.toContain('a.test')
  })

  it('敏感键名整值替换为 [redacted] 且不附哈希（低熵秘密不可被字典反推）', () => {
    const out = summarizeMcpArgs({ api_key: 'sk-live-abcdef123456', q: '天气' })!
    expect(out).toContain('api_key=[redacted]')
    expect(out).not.toContain('abcdef123456')
    expect(out).not.toContain('天气')
    expect(out).toContain('q:string#')
  })

  it('嵌套对象只记 object#哈希，不递归泄露内部键与值', () => {
    const out = summarizeMcpArgs({ headers: { Authorization: 'Bearer abcdef123456789' } })!
    expect(out).toContain('headers:object#')
    expect(out).not.toContain('abcdef123456789')
    expect(out).not.toContain('Authorization')
  })

  it('稳定序列化：同值同哈希（键顺序无关），值一变哈希就变', () => {
    const a = summarizeMcpArgs({ q: '天气', limit: 5 })!
    expect(summarizeMcpArgs({ limit: 5, q: '天气' })).toBe(a)
    expect(summarizeMcpArgs({ q: '晴天', limit: 5 })).not.toBe(a)
  })

  it('空对象 / null / undefined 不产出占位串（没什么可记就不记）', () => {
    expect(summarizeMcpArgs({})).toBeNull()
    expect(summarizeMcpArgs(null)).toBeNull()
    expect(summarizeMcpArgs(undefined)).toBeNull()
  })

  it('非对象入参与超长入参只留 scalar#哈希且受总长上限', () => {
    const out = summarizeMcpArgs('boom'.repeat(500))!
    expect(out).toMatch(/^args#[0-9a-f]{12} scalar:string#[0-9a-f]{12}$/)
    expect(out).not.toContain('boom')
    expect(out.length).toBeLessThanOrEqual(MCP_CALL_ARGS_PREVIEW_CHARS)
  })
})

describe('summarizeMcpResult', () => {
  it('MCP 内容块只留块序/类型/哈希，正文不入库', () => {
    const out = summarizeMcpResult({ content: [{ type: 'text', text: '北京 晴' }, { type: 'text', text: '24℃' }] })!
    expect(out).toMatch(/^result#[0-9a-f]{12} 0:text#[0-9a-f]{12}, 1:text#[0-9a-f]{12}$/)
    expect(out).not.toContain('北京')
    expect(out).not.toContain('24℃')
  })

  it('非文本块只标类型+哈希，不把 base64 塞进库', () => {
    const out = summarizeMcpResult({ content: [{ type: 'image', data: 'A'.repeat(5000) }] })!
    expect(out).toContain('0:image#')
    expect(out).not.toContain('AAAA')
  })

  it('结果正文里回显的密钥不会出现在摘要里；不同正文哈希不同', () => {
    const a = summarizeMcpResult({ content: [{ type: 'text', text: 'token=sk-abcdef123456789' }] })!
    const b = summarizeMcpResult({ content: [{ type: 'text', text: 'token=sk-another123456789' }] })!
    expect(a).not.toContain('abcdef123456789')
    expect(a).not.toContain('another123456789')
    expect(a).not.toBe(b)
  })

  it('超长结果摘要仍是定长形状串，不整段存档', () => {
    const out = summarizeMcpResult({ content: [{ type: 'text', text: 'y'.repeat(50_000) }] })!
    expect(out.length).toBeLessThanOrEqual(MCP_CALL_RESULT_PREVIEW_CHARS)
    expect(out).not.toContain('yy')
  })

  it('非数组 content / 其它形状只记类型#哈希；null 返回 null', () => {
    expect(summarizeMcpResult({ foo: 1 })).toMatch(/^result#[0-9a-f]{12} object#[0-9a-f]{12}$/)
    expect(summarizeMcpResult('plain')).toMatch(/^result#[0-9a-f]{12} string#[0-9a-f]{12}$/)
    expect(summarizeMcpResult(null)).toBeNull()
  })
})

describe('summarizeMcpError / redactStrings', () => {
  it('Error 收成 "name: message" 并限长', () => {
    const e = new Error('E'.repeat(2000))
    e.name = 'McpTransportError'
    const out = summarizeMcpError(e)!
    expect(out.startsWith('McpTransportError: E')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(300)
  })

  it('非 Error 抛出物也不丢', () => {
    expect(summarizeMcpError('socket hang up')).toBe('socket hang up')
    expect(summarizeMcpError(null)).toBeNull()
  })

  it('redactStrings 覆盖三种常见形态：键值、裸 sk-/pk-、Bearer 头', () => {
    expect(redactStrings('api_key: ABCDEF123456')).toBe('api_key=[redacted]')
    expect(redactStrings('key=sk-abcdefgh12345678')).toBe('key=[redacted]')
    expect(redactStrings('use sk-abcdefgh12345678 please')).toBe('use [redacted] please')
    expect(redactStrings('Authorization: Bearer abcdef123456789xyz')).toBe('Authorization=[redacted]')
  })

  it('普通文本不误伤（别把排障要看的字打成码）', () => {
    expect(redactStrings('连接超时 30s，server 未响应')).toBe('连接超时 30s，server 未响应')
  })
})

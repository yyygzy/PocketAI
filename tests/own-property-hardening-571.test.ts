// V4-Iter-571 加固回归：三处字典查表只看自有属性，外部/跨 realm 的键不再命中 Object 原型链。
// 1) errMsg 的 CODE_MAP（跨 realm 错误 code 可为 'constructor' 等）
// 2) oauthCodeMessage 的 CODE_MESSAGES（授权服务器 error 字段属外部输入）
// 3) free-api metalPriceTool 的 METALS（工具参数 metal 经小写化后可为 'constructor' 等）
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { h } = vi.hoisted(() => ({ h: { safeFetch: vi.fn() } }))
vi.mock('../src/main/net/safe-fetch', () => ({ safeFetch: h.safeFetch }))

import { errMsg } from '../src/main/error'
import { oauthCodeMessage, humanizeOauthError } from '../src/main/mcp/oauth/errors'
import { metalPriceTool } from '../src/main/tools/free-api'

const PROTO_KEYS = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']

beforeEach(() => {
  h.safeFetch.mockReset()
})

describe('errMsg CODE_MAP 只认自有属性', () => {
  it('原型链 code 不再返回 Function，回落原始 message 且结果一定是 string', () => {
    for (const key of PROTO_KEYS) {
      const text = errMsg({ code: key, message: `raw error ${key}` })
      expect(typeof text).toBe('string')
      expect(text).toBe(`raw error ${key}`)
    }
  })

  it('没有 message 时原型链 code 回落默认 fallback，不返回 Function', () => {
    for (const key of PROTO_KEYS) {
      expect(errMsg({ code: key }, '未知错误')).toBe('未知错误')
    }
  })

  it('真实 fs 错误码人话翻译保持原口径（含 ENOSPC 附带 path）', () => {
    expect(errMsg({ code: 'ENOENT', message: 'missing' })).toBe('文件或目录不存在')
    expect(errMsg({ code: 'ENOSPC', path: '/tmp/x', message: 'no space' })).toBe('磁盘空间不足，请清理后再试: /tmp/x')
    expect(errMsg({ code: 'E_CUSTOM', message: 'custom' })).toBe('custom')
  })
})

describe('oauthCodeMessage / humanizeOauthError 只认自有属性', () => {
  it('原型链 error 码返回 null，humanizeOauthError 给出中文兜底而非 Function', () => {
    for (const key of PROTO_KEYS) {
      expect(oauthCodeMessage(key)).toBeNull()
      const text = humanizeOauthError(key)
      expect(typeof text).toBe('string')
      expect(text).toContain('授权未完成')
    }
  })

  it('已知 OAuth 错误码仍逐字命中', () => {
    expect(oauthCodeMessage('invalid_grant')).toContain('重新授权')
    expect(humanizeOauthError('invalid_grant')).toContain('重新授权')
    expect(oauthCodeMessage('weird_code')).toBeNull()
  })
})

describe('metalPriceTool METALS 只认自有属性', () => {
  it('metal 传原型链键时直接拒绝，且零外部请求', async () => {
    for (const key of PROTO_KEYS) {
      await expect(metalPriceTool.execute({ metal: key })).rejects.toThrow('metal 只支持 gold 或 silver')
    }
    expect(h.safeFetch).not.toHaveBeenCalled()
  })

  it('合法 metal（gold / silver / 别名）仍发出对应 symbol 请求', async () => {
    h.safeFetch.mockImplementationOnce(async (url: string) => {
      expect(url).toContain('/price/XAU')
      return { status: 200, body: Buffer.from(JSON.stringify({ price: 2650 })) } as any
    })
    const out = JSON.parse(await metalPriceTool.execute({ metal: 'gold' }))
    expect(out.symbol).toBe('XAU')
    expect(out.price).toBe(2650)
    expect(h.safeFetch).toHaveBeenCalledTimes(1)
  })
})

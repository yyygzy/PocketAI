// MCP 协议版本双栈（U-09）单元测试：协商矩阵 + 外部输入收窄 + 错误判据
import { describe, it, expect } from 'vitest'
import {
  LATEST_PROTOCOL_VERSION,
  OLDEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  McpInputRequiredError,
  McpProtocolVersionMismatchError,
  McpStatelessServerUnsupportedError,
  inputRequestKindsOf,
  isInitializeRejectedByServer,
  isKnownEraVersion,
  isSupportedProtocolVersion,
  negotiateProtocolVersion,
  parseProtocolVersionReply,
  resolveResultType
} from '../src/main/mcp/protocol'

describe('parseProtocolVersionReply — 外部输入收窄', () => {
  it('合法短 ASCII 版本照实返回', () => {
    expect(parseProtocolVersionReply({ protocolVersion: '2024-11-05' })).toBe('2024-11-05')
    expect(parseProtocolVersionReply({ protocolVersion: '1.2.0' })).toBe('1.2.0')
  })
  it('形状不对（缺失/非串/超长/带空格/注入串）→ null', () => {
    expect(parseProtocolVersionReply(undefined)).toBeNull()
    expect(parseProtocolVersionReply({})).toBeNull()
    expect(parseProtocolVersionReply({ protocolVersion: 42 })).toBeNull()
    expect(parseProtocolVersionReply({ protocolVersion: 'x'.repeat(33) })).toBeNull()
    expect(parseProtocolVersionReply({ protocolVersion: '2024-11-05 <script>' })).toBeNull()
  })
})

describe('版本分类', () => {
  it('受支持集合恰好是新旧两个 era', () => {
    expect(SUPPORTED_PROTOCOL_VERSIONS).toEqual(['2026-07-28', '2024-11-05'])
    expect(isSupportedProtocolVersion('2026-07-28')).toBe(true)
    expect(isSupportedProtocolVersion('2024-11-05')).toBe(true)
    expect(isSupportedProtocolVersion('2025-06-18')).toBe(false)
  })
  it('中间年代官方日期版本按最小子集兼容放行；非日期式不算', () => {
    expect(isKnownEraVersion('2025-06-18')).toBe(true)
    expect(isKnownEraVersion('2024-11-05')).toBe(true)
    expect(isKnownEraVersion('v9.9.9')).toBe(false)
    expect(isKnownEraVersion('2024/11/05')).toBe(false)
  })
})

describe('isInitializeRejectedByServer — 只认「server 明确拒绝」', () => {
  it('stdio 文本业务错误（code=负数）→ 是', () => {
    expect(isInitializeRejectedByServer(new Error('Method not found (code=-32601)'))).toBe(true)
  })
  it('进程退出（code=正数）/网络/超时 → 不是，不回退重试', () => {
    expect(isInitializeRejectedByServer(new Error('进程退出 (code=1)'))).toBe(false)
    expect(isInitializeRejectedByServer(new Error('connect ECONNREFUSED'))).toBe(false)
    expect(isInitializeRejectedByServer(new Error('请求超时'))).toBe(false)
    expect(isInitializeRejectedByServer('not an error')).toBe(false)
  })
  it('http McpBusinessError 形状（name+code 字段）→ 是', () => {
    const e = new Error('Unsupported protocol version (code=-32602)')
    e.name = 'McpBusinessError'
    ;(e as { code?: number }).code = -32602
    expect(isInitializeRejectedByServer(e)).toBe(true)
  })
})

describe('negotiateProtocolVersion — 双栈协商矩阵', () => {
  it('新 era 一次成功 → 采用宣告版本，requested=LATEST', async () => {
    const seen: string[] = []
    const r = await negotiateProtocolVersion(async (v) => {
      seen.push(v)
      return { protocolVersion: '2026-07-28' }
    })
    expect(seen).toEqual(['2026-07-28'])
    expect(r).toEqual({ version: '2026-07-28', requested: '2026-07-28' })
  })

  it('旧 server 宣告 2024-11-05 → 直接采用，不重试', async () => {
    const seen: string[] = []
    const r = await negotiateProtocolVersion(async (v) => {
      seen.push(v)
      return { protocolVersion: '2024-11-05' }
    })
    expect(seen).toEqual([LATEST_PROTOCOL_VERSION])
    expect(r.version).toBe('2024-11-05')
  })

  it('中间年代官方版本（2025-06-18）→ 最小子集兼容，如实采用', async () => {
    const r = await negotiateProtocolVersion(async () => ({ protocolVersion: '2025-06-18' }))
    expect(r.version).toBe('2025-06-18')
    expect(r.requested).toBe(LATEST_PROTOCOL_VERSION)
  })

  it('server 拒绝新 era（JSON-RPC error）→ 回退旧 era 重试一次并成功', async () => {
    const seen: string[] = []
    const logs: string[] = []
    const r = await negotiateProtocolVersion(
      async (v) => {
        seen.push(v)
        if (v === LATEST_PROTOCOL_VERSION) throw new Error('bad version (code=-32602)')
        return { protocolVersion: '2024-11-05' }
      },
      (m) => logs.push(m)
    )
    expect(seen).toEqual(['2026-07-28', OLDEST_PROTOCOL_VERSION])
    expect(r).toEqual({ version: '2024-11-05', requested: '2024-11-05' })
    expect(logs).toHaveLength(1)
  })

  it('server 拒绝且回退重试仍拒绝（两 era 均 -32601）→ 识别为无状态形态抛人话错误', async () => {
    const seen: string[] = []
    await expect(
      negotiateProtocolVersion(async (v) => {
        seen.push(v)
        throw new Error(`no ${v} (code=-32601)`)
      })
    ).rejects.toThrow(McpStatelessServerUnsupportedError)
    expect(seen).toEqual(['2026-07-28', '2024-11-05'])
  })

  it('transport 类失败 → 原样抛，不重试', async () => {
    let attempts = 0
    await expect(
      negotiateProtocolVersion(() => {
        attempts += 1
        throw new Error('ECONNREFUSED')
      })
    ).rejects.toThrow('ECONNREFUSED')
    expect(attempts).toBe(1)
  })

  it('宣告形状合法但两 era 都不兼容 → McpProtocolVersionMismatchError（文案含两端版本）', async () => {
    const err = await negotiateProtocolVersion(async () => ({ protocolVersion: 'v9.9.9-beta' })).catch(
      (e) => e
    )
    expect(err).toBeInstanceOf(McpProtocolVersionMismatchError)
    expect(err.serverVersion).toBe('v9.9.9-beta')
    expect(err.message).toContain('v9.9.9-beta')
    expect(err.message).toContain('2026-07-28')
    expect(err.message).toContain('2024-11-05')
  })

  it('宣告纯乱串（不含数字，如 x）→ 与不可解读同口径，按请求版本放行', async () => {
    const r = await negotiateProtocolVersion(async () => ({ protocolVersion: 'x' }))
    expect(r.version).toBe(LATEST_PROTOCOL_VERSION)
  })

  it('回包缺失/不可解读 → 按请求版本记（兼容不懂协商的 server）', async () => {
    for (const reply of [undefined, {}, { protocolVersion: 1 }, null]) {
      const r = await negotiateProtocolVersion(async () => reply)
      expect(r.version).toBe(LATEST_PROTOCOL_VERSION)
    }
  })

  it('两个 era 都被 -32601 拒绝 → 识别为无状态形态，抛可行动人话错误', async () => {
    const seen: string[] = []
    const err = await negotiateProtocolVersion((v) => {
      seen.push(v)
      throw new Error(`Method not found: ${v} (code=-32601)`)
    }).catch((e) => e)
    expect(seen).toEqual(['2026-07-28', '2024-11-05'])
    expect(err).toBeInstanceOf(McpStatelessServerUnsupportedError)
    expect(err.message).toContain('无状态 MCP')
    expect(err.message).toContain('server/discover')
  })

  it('第二个 era 是其他业务错误 → 原样抛（不误判为无状态）', async () => {
    await expect(
      negotiateProtocolVersion((v) => {
        if (v === LATEST_PROTOCOL_VERSION) throw new Error('Method not found (code=-32601)')
        throw new Error('tool disabled (code=-32002)')
      })
    ).rejects.toThrow(/tool disabled/)
  })
})

describe('resolveResultType / MRTR（SEP-2322 剩余档）', () => {
  it('缺失/非法 resultType → complete（规范 MUST，旧 server 兼容）', () => {
    expect(resolveResultType(undefined)).toBe('complete')
    expect(resolveResultType({ content: [] })).toBe('complete')
    expect(resolveResultType({ resultType: 42 })).toBe('complete')
    expect(resolveResultType({ resultType: 'weird' })).toBe('complete')
  })
  it('合法值照实返回', () => {
    expect(resolveResultType({ resultType: 'complete' })).toBe('complete')
    expect(resolveResultType({ resultType: 'input_required' })).toBe('input_required')
  })
  it('inputRequestKindsOf 只收窄已知词，防注入进展示文案', () => {
    expect(inputRequestKindsOf(undefined)).toEqual([])
    expect(inputRequestKindsOf({})).toEqual([])
    expect(inputRequestKindsOf({ inputRequests: 'not-array' })).toEqual([])
    expect(
      inputRequestKindsOf({
        inputRequests: [{ type: 'elicitation' }, { method: 'sampling' }, { type: '<script>' }, 'junk']
      })
    ).toEqual(['elicitation', 'sampling', 'unknown'])
  })
  it('McpInputRequiredError 文案带收窄后的类型且可行动', () => {
    const e = new McpInputRequiredError(['elicitation', 'unknown'])
    expect(e.message).toContain('MRTR input_required')
    expect(e.message).toContain('elicitation')
    expect(e.message).toContain('暂不支持自动应答')
    expect(e.requestKinds).toEqual(['elicitation', 'unknown'])
  })
})

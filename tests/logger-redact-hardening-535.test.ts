// V4-Iter-535：日志脱敏序列化边界与 DAG 误报回归
import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => { throw new Error('测试环境不提供 userData') } }
}))

import { redactLogValue, capLogString, MAX_LOG_STRING_CHARS } from '../src/main/security/log-redact'
import { createLogger } from '../src/main/logger'

const SECRET = 'sk-535-map-buffer-secret-9f01a2b3c4d5e6f7'

describe('日志脱敏序列化（V4-Iter-535）', () => {
  it('P0：Map / Set / Buffer 中的凭据经 formatArgs 序列化后依然脱敏，不落明文', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const logger = createLogger('probe-535')
      logger.info(new Map([['api_key', SECRET]]))
      logger.info(new Set([`Authorization: Bearer ${SECRET}`]))
      logger.info(Buffer.from(`api_key=${SECRET}`, 'utf8'))
      const printed = spy.mock.calls.map((c) => c.join(' ')).join('\n')
      expect(printed).not.toContain(SECRET)
      expect(printed).toContain('[redacted]')
    } finally {
      spy.mockRestore()
    }
  })

  it('P0：超大 Buffer 经序列化后有长度封顶，不无界膨胀日志', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const logger = createLogger('probe-535')
      logger.info(Buffer.alloc(60_000, 0x41))
      const printed = spy.mock.calls.map((c) => c.join(' ')).join('\n')
      expect(printed.length).toBeLessThan(12_000)
      expect(printed).toContain('more bytes')
    } finally {
      spy.mockRestore()
    }
  })

  it('P2：共享子对象（DAG）不误报 [Circular]，真循环依然标记', () => {
    const shared = { k: 'v' }
    const dag = { a: shared, b: shared }
    expect(redactLogValue(dag)).toEqual({ a: { k: 'v' }, b: { k: 'v' } })
    const cyc: Record<string, unknown> = { k: 'v' }
    cyc.self = cyc
    expect((redactLogValue(cyc) as { self: unknown }).self).toBe('[Circular]')
  })

  it('P2：capLogString 自定义上限仍保留「原长」提示', () => {
    expect(capLogString('abcdef', 3)).toBe('abc…[已截断，原长 6 字符]')
    expect(capLogString('abc', MAX_LOG_STRING_CHARS)).toBe('abc')
  })
})

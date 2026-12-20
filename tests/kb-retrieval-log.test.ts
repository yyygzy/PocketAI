// 检索日志摘要/脱敏纯函数（Iter-70 推迟项闭环）
//
// 这些函数是「查询原文与磁盘路径不进库」这条隐私口径的唯一闸门：
// 写库前的脱敏/截断/路径替换都在这里做，所以单独钉死，不依赖真库。
import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/main/steward/perf-probe', () => ({
  logPerfDebug: vi.fn()
}))

import {
  queryDigest,
  summarizeRetrievalDegradations,
  sanitizeRetrievalError,
  RETRIEVAL_LOG_REASON_MAX_CHARS,
  RETRIEVAL_LOG_ERROR_MAX_CHARS,
  RETRIEVAL_LOG_MAX_DEGRADATIONS
} from '../src/main/knowledge/retrieval-log'
import type { RetrievalDegradation } from '../src/shared/types'

const FAKE_KEY = 'sk-abcdefghijklmnop1234567890'

describe('检索日志：查询指纹', () => {
  it('稳定、12 位 hex、不含查询原文，且不同查询指纹不同', () => {
    const a = queryDigest('退款政策是什么')
    expect(a).toBe(queryDigest('退款政策是什么'))
    expect(a).toMatch(/^[0-9a-f]{12}$/)
    expect(a).not.toContain('退款')
    expect(queryDigest('退款政策是什么？')).not.toBe(a)
    expect(queryDigest('')).toMatch(/^[0-9a-f]{12}$/)
  })
})

describe('检索日志：降级摘要', () => {
  it('先按条数封顶再逐条脱敏截断，stage/kbId 保留', () => {
    const many: RetrievalDegradation[] = Array.from({ length: RETRIEVAL_LOG_MAX_DEGRADATIONS + 4 }, (_, i) => ({
      stage: 'vector',
      kbId: 'kb1',
      reason: `第 ${i} 条失败`
    }))
    const out = summarizeRetrievalDegradations(many)
    expect(out).toHaveLength(RETRIEVAL_LOG_MAX_DEGRADATIONS)
    expect(out[0]).toEqual({ stage: 'vector', kbId: 'kb1', reason: '第 0 条失败' })
    expect(summarizeRetrievalDegradations([{ stage: 'mmr', reason: '无 kbId' }])[0]).toEqual({
      stage: 'mmr',
      reason: '无 kbId'
    })
  })

  it('超长原因截断到上限并以省略号收尾', () => {
    const out = summarizeRetrievalDegradations([{ stage: 'rerank', reason: '长'.repeat(500) }])
    expect(out[0]!.reason.length).toBe(RETRIEVAL_LOG_REASON_MAX_CHARS)
    expect(out[0]!.reason.endsWith('…')).toBe(true)
  })

  it('原因里的密钥与本机路径在落库前被替换', () => {
    const win = '读取 C:\\Users\\alice\\Documents\\secret\\notes.md 失败'
    const unix = '读取 /Users/alice/Documents/secret.md 失败'
    const key = `鉴权失败 token=${FAKE_KEY}`
    const out = summarizeRetrievalDegradations([
      { stage: 'vector', reason: win },
      { stage: 'bm25', reason: unix },
      { stage: 'hyde', reason: key }
    ])
    expect(out[0]!.reason).not.toContain('C:\\Users')
    expect(out[0]!.reason).toContain('<path>')
    expect(out[1]!.reason).not.toContain('/Users/alice')
    expect(out[1]!.reason).toContain('<path>')
    expect(out[2]!.reason).not.toContain(FAKE_KEY)
    expect(out[2]!.reason).toContain('[redacted]')
  })
})

describe('检索日志：错误摘要', () => {
  it('空错误按无错误处理', () => {
    expect(sanitizeRetrievalError(null)).toBeNull()
    expect(sanitizeRetrievalError('')).toBeNull()
    expect(sanitizeRetrievalError('   ')).toBeNull()
  })

  it('脱敏密钥、替换路径并截断到上限', () => {
    const err = `请求失败 ${FAKE_KEY} 文件 D:\\data\\pocketai\\kb.db ${'x'.repeat(600)}`
    const out = sanitizeRetrievalError(err)!
    expect(out).not.toContain(FAKE_KEY)
    expect(out).not.toContain('D:\\data')
    expect(out).toContain('<path>')
    expect(out.length).toBe(RETRIEVAL_LOG_ERROR_MAX_CHARS)
    expect(out.endsWith('…')).toBe(true)
  })
})

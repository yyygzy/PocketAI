// V4-Iter-566 加固回归：
// 1) activation-client 服务端错误码白名单只用自有属性查表：code 为 constructor/toString/__proto__/hasOwnProperty
//    时不再命中原型链（旧实现会返回 Function/Object，不是合法 ActivationErrorCode，Function 还不可克隆）；
// 2) kb-vec 重插入同一 chunkId 时先删旧 vec0 行：旧实现只删映射，孤儿向量行永久残留在虚表里。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { load as loadVec } from 'sqlite-vec'

const realDb = new Database(':memory:')
loadVec(realDb)

vi.mock('../src/main/db/database', () => ({
  dbService: {
    getHandle: () => realDb,
    isVecEnabled: () => true
  }
}))
vi.mock('../src/main/license/license', () => ({
  licenseService: { loadFromString: vi.fn() }
}))
vi.mock('../src/main/net/safe-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/net/safe-fetch')>()
  return { ...actual, safeFetchResponse: vi.fn() }
})

import { kbVecRepo } from '../src/main/db/repositories/kb-vec.repo'
import { activateOnline, unbindOnline } from '../src/main/license/activation-client'
import { safeFetchResponse } from '../src/main/net/safe-fetch'

const fetchMock = vi.mocked(safeFetchResponse)
const FP = 'aaaabbbbccccdddd'

function jsonRes(status: number, body: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body))
  } as unknown as Response
}

describe('activation-client 错误码白名单防原型链命中', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  for (const code of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
    it(`activateOnline 收到 code=${code} → SERVER_ERROR（不是函数/对象）`, async () => {
      fetchMock.mockResolvedValueOnce(jsonRes(403, { ok: false, code }))
      const r = await activateOnline('PA-AAAA-BBBB-CCCC', FP)
      expect(r.ok).toBe(false)
      if (!r.ok) {
        expect(r.code).toBe('SERVER_ERROR')
        expect(typeof r.code).toBe('string')
      }
    })
  }

  it('unbindOnline 同样兜底为 SERVER_ERROR', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(403, { ok: false, code: 'constructor' }))
    const r = await unbindOnline('PA-AAAA-BBBB-CCCC', FP)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.code).toBe('SERVER_ERROR')
  })

  it('白名单内已知 code 照常映射', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(404, { ok: false, code: 'CODE_NOT_FOUND' }))
    const r = await activateOnline('PA-AAAA-BBBB-CCCC', FP)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.code).toBe('CODE_NOT_FOUND')
  })
})

describe('kbVecRepo.insert 重插入不留孤儿向量', () => {
  const vecCount = (dim: number): number =>
    (realDb.prepare(`SELECT COUNT(*) AS c FROM kb_vec_${dim}`).get() as { c: number }).c
  const mapCount = (chunkId: string): number =>
    (realDb.prepare('SELECT COUNT(*) AS c FROM kb_vec_map WHERE chunk_id=?').get(chunkId) as { c: number }).c

  it('同一 chunkId 重插入：旧 vec 行被清掉，映射与虚表各只剩 1 行', () => {
    const r1 = kbVecRepo.insert('chunk-A', new Float32Array([1, 0, 0]), 3)
    const r2 = kbVecRepo.insert('chunk-A', new Float32Array([0, 1, 0]), 3)
    expect(mapCount('chunk-A')).toBe(1)
    expect(vecCount(3)).toBe(1)
    expect(realDb.prepare('SELECT rowid FROM kb_vec_3 WHERE rowid = ?').get(r1)).toBeUndefined()
    expect(r2).not.toBe(r1)
  })

  it('重建索引（insert→insert→deleteByChunk）后该 chunk 映射与向量都归零', () => {
    kbVecRepo.insert('chunk-B', new Float32Array([1, 0, 0]), 3)
    kbVecRepo.insert('chunk-B', new Float32Array([0, 0, 1]), 3)
    expect(vecCount(3)).toBe(2) // chunk-A + chunk-B，各自仅 1 行
    kbVecRepo.deleteByChunk('chunk-B')
    expect(mapCount('chunk-B')).toBe(0)
    expect(vecCount(3)).toBe(1) // 只剩 chunk-A
  })
})

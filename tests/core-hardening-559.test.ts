// @vitest-environment node
// V4-Iter-559：CSV BOM 剥离 / token 校准读库失败不覆盖既有系数 / fs-diff coarse 末尾换行计数同轴
import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  failGet: false,
  setCalls: 0
}))

vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => {
      if (h.failGet) throw new Error('db closed')
      return h.store.get(k) ?? null
    },
    set: (k: string, v: string) => {
      h.setCalls += 1
      h.store.set(k, v)
    }
  }
}))
vi.mock('../src/main/db/repositories/provider.repo', () => ({
  providerRepo: { get: () => undefined }
}))

import { convertFormat } from '../src/main/tools/format-convert'
import {
  TOKEN_CALIBRATION_STORE_KEY,
  clearTokenCalibrationCache,
  getTokenCalibrationFactor,
  recordTokenCalibration
} from '../src/main/agent/token-calibration'
import { buildFileDiff } from '../src/shared/fs-diff'

describe('format_convert — CSV 带 UTF-8 BOM 时首列表头不被污染（V4-Iter-559）', () => {
  it('BOM 不进表头键名，下游按 name 能取到值', () => {
    const out = convertFormat({ from: 'csv', to: 'json', input: '\uFEFFname,age\nA,1' })
    const parsed = JSON.parse(out.output) as Record<string, unknown>[]
    expect(Object.keys(parsed[0]!)).toEqual(['name', 'age'])
    expect(parsed[0]!['name']).toBe('A')
    expect(out.output.includes('\uFEFF')).toBe(false)
  })

  it('不带 BOM 的 CSV 行为不变', () => {
    const out = convertFormat({ from: 'csv', to: 'json', input: 'name,age\nB,2' })
    const parsed = JSON.parse(out.output) as Record<string, unknown>[]
    expect(parsed[0]!['name']).toBe('B')
  })
})

describe('token 校准 — 读库失败不拿空表当基线覆盖既有系数（V4-Iter-559）', () => {
  beforeEach(() => {
    h.store.clear()
    h.failGet = false
    h.setCalls = 0
    clearTokenCalibrationCache()
  })

  it('读库抛错时本次不记样本、不落盘、不污染缓存；恢复后既有条目完好', () => {
    h.store.set(
      TOKEN_CALIBRATION_STORE_KEY,
      JSON.stringify({ 'p0::old': { factor: 0.9, samples: 5, updatedAt: 1 } })
    )
    h.failGet = true
    const r = recordTokenCalibration('p1', 'm1', 1000, 830, 100)
    expect(r).toBeNull()
    expect(h.setCalls).toBe(0)

    h.failGet = false
    expect(getTokenCalibrationFactor('p0', 'old')).toBe(0.9)
    const ok = recordTokenCalibration('p1', 'm1', 1000, 830, 100)
    expect(ok).toEqual({ factor: 0.83, samples: 1, updatedAt: 100 })
    const stored = JSON.parse(h.store.get(TOKEN_CALIBRATION_STORE_KEY) ?? '{}') as Record<string, unknown>
    expect(stored['p0::old']).toEqual({ factor: 0.9, samples: 5, updatedAt: 1 })
    expect(stored['p1::m1']).toEqual({ factor: 0.83, samples: 1, updatedAt: 100 })
  })
})

describe('fs-diff — coarse 分支末尾换行与计数同轴（V4-Iter-559）', () => {
  const big = Array.from({ length: 900 }, (_, i) => `l${i}`).join('\n')

  it('大文件仅末尾补换行：marker 进了 rows 也进 added', () => {
    const d = buildFileDiff(big, `${big}\n`)
    expect(d.coarse).toBe(true)
    expect(d.rows.filter((r) => r.kind === 'add' && r.text.startsWith('\\'))).toHaveLength(1)
    expect(d.added).toBe(901)
    expect(d.removed).toBe(900)
  })

  it('大文件仅末尾去换行：marker 进了 rows 也进 removed', () => {
    const d = buildFileDiff(`${big}\n`, big)
    expect(d.coarse).toBe(true)
    expect(d.rows.filter((r) => r.kind === 'del' && r.text.startsWith('\\'))).toHaveLength(1)
    expect(d.added).toBe(900)
    expect(d.removed).toBe(901)
  })

  it('两侧都无末尾换行时 coarse 计数保持旧口径', () => {
    const next = Array.from({ length: 700 }, (_, i) => `n${i}`).join('\n')
    const d = buildFileDiff(big, next)
    expect(d.coarse).toBe(true)
    expect(d.added).toBe(700)
    expect(d.removed).toBe(900)
  })
})

// DataHealthPanel 重建索引轮询：tick 在 await listKbDocuments 期间组件被卸载，
// 回包落地后不得再 load()/setState/toast（token 已失效）。
// 观测点＝getDataHealth 的调用次数：bug 版本卸载后回包会再触发一次 load()。
// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { mountWithProviders, stubPocketai, pocketaiCalls } from './helpers/renderer'
import { DataHealthPanel } from '../src/renderer/src/modules/settings/DataHealthPanel'
import { zh } from '../src/renderer/src/i18n/zh'
import type { DataHealthReport } from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!

const zeroSizes: DataHealthReport['sizes'] = {
  userDataBytes: 0, dbBytes: 0, attachmentsBytes: 0, extensionsBytes: 0,
  logsBytes: 0, coldOffloadBytes: 0, coldOffloadFiles: 0,
  coldSnapshotBytes: 0, coldSnapshotFiles: 0, otherBytes: 0,
  browserCacheBytes: 0, browserCacheFiles: 0
}

const reportWithBroken: DataHealthReport = {
  sizes: zeroSizes,
  approvals: { rows: 0, writeFailures: 0 },
  toolLoadStats: [],
  kb: {
    total: 1,
    errorDocs: [],
    integrity: {
      orphanVectors: 0, orphanChunks: 0,
      brokenDocs: [{ id: 'doc-1', kbId: 'kb-1', kbName: 'KB', title: 'broken', reason: 'dim-mismatch' }],
      duplicates: [], providerIssues: []
    },
    vectorIndex: { count: 0, dims: [] }
  },
  backup: { configured: false, passwordUndecryptable: false, configUnreadable: false, enabled: false, intervalHours: 24, lastRunAt: null, lastOkAt: null, lastError: null },
  tasks: { kbHealthCheckLastRunAt: null, kbHealthCheckLastOk: null, backupVerifyLastRunAt: null, backupVerifyLastOk: null }
}

describe('DataHealthPanel 卸载后重建轮询的迟到回包', () => {
  it('listKbDocuments 在飞时卸载组件，回包落地后不再 load()', async () => {
    vi.useFakeTimers()
    try {
      let resolveList!: (v: unknown) => void
      const pendingList = new Promise<unknown>((r) => { resolveList = r })
      stubPocketai({
        getDataHealth: () => reportWithBroken,
        listTaskSchedules: () => [],
        reindexKbDocs: () => ({ enqueued: 1 }),
        cleanKbOrphans: () => ({ removedVectors: 0, removedChunks: 0 }),
        deduplicateKbDocs: () => ({ removed: 0 }),
        listKbDocuments: () => pendingList
      })
      const { unmount } = mountWithProviders(<DataHealthPanel />)
      // 冲掉 getDataHealth / listTaskSchedules 的微任务，让重建按钮上屏
      await act(async () => {})

      const callsAfterMount = pocketaiCalls().filter((c) => c.fn === 'getDataHealth').length
      expect(callsAfterMount).toBe(1)

      fireEvent.click(screen.getByText(L('dh.integrity.reindex')))
      await act(async () => {})
      // 推进 2s，让首个 tick 起跑并在 listKbDocuments 处挂起
      await act(async () => { vi.advanceTimersByTime(2000) })

      // 组件在回包到达前卸载（设置页切换 tab 的真实场景）
      unmount()

      // 回包落地：空文档表 ⇒ 非 bug 版本会走 `!stillRunning` 分支再 load() 一次
      await act(async () => {
        resolveList([])
        await Promise.resolve()
      })

      const callsAfterResolve = pocketaiCalls().filter((c) => c.fn === 'getDataHealth').length
      expect(callsAfterResolve).toBe(callsAfterMount)
    } finally {
      vi.useRealTimers()
    }
  })
})

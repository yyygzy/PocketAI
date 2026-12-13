//
// 为什么要有这条：WAL checkpoint 告警曾用「合并页数<50」判「未提交长事务」，
// 但 checkpointed=0 通常只是 WAL 本来就空（如刚做过一次 checkpoint、或无新写入），
// 于是每次空 WAL 都误报。真正的判据是 wal_checkpoint 返回的 busy 列（=1 才是被事务挡住）。
// 这里用假 db 把三列喂进去，钉死「误报消失、真阻塞照样报」。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const M = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn()
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => M
}))

vi.mock('../src/main/portable', () => ({
  DATA_DIR: '',
  DB_PATH: ''
}))

import { checkpointWal } from '../src/main/db/database'

/** 只实现 checkpointWal 用到的 pragma 子集 */
function fakeDb(busy: number, checkpointed: number, walPages = 0) {
  return {
    pragma: (sql: string) => {
      if (sql === 'wal_page_pages') return [{ wal_page_pages: walPages }]
      if (sql === 'page_size') return 4096
      if (sql === 'wal_checkpoint(TRUNCATE)') return [{ busy, log: 10, checkpointed }]
      return []
    }
  }
}

beforeEach(() => {
  M.warn.mockClear()
})

describe('§ WAL checkpoint 判据：busy 列，不是合并页数', () => {
  it('busy=0 且 checkpointed=0（空 WAL，最常见）⇒ 不误报长事务', () => {
    // 这正是体检报告里那条误报：checkpointed=0 但 WAL 本来就是空的。
    checkpointWal(fakeDb(0, 0) as never)
    expect(M.warn).not.toHaveBeenCalled()
  })

  it('busy=0 且 checkpointed 为低值（1~49）⇒ 旧版会报、新版不报', () => {
    checkpointWal(fakeDb(0, 20) as never)
    expect(M.warn).not.toHaveBeenCalled()
  })

  it('busy=1（真有事务挡住 checkpoint）⇒ 照常告警，点名 busy', () => {
    checkpointWal(fakeDb(1, 0) as never)
    expect(M.warn).toHaveBeenCalledTimes(1)
    expect(M.warn.mock.calls[0]![0]).toContain('busy=1')
    expect(M.warn.mock.calls[0]![0]).toContain('阻塞')
  })

  it('busy=1 且 checkpointed 较高（部分页已写回）⇒ 仍按 busy 告警', () => {
    checkpointWal(fakeDb(1, 120) as never)
    expect(M.warn).toHaveBeenCalledTimes(1)
    expect(M.warn.mock.calls[0]![0]).toContain('busy=1')
  })
})

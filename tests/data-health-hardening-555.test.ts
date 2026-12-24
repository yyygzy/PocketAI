// V4-Iter-555 加固回归：数据健康体积桶把 SQLite 的 app.db-shm 归回 db 桶
//
// WAL 模式下 SQLite 除 app.db / app.db-wal 外还会产出 app.db-shm（共享内存索引）；
// 之前只认前两者，-shm 落进「其他」桶，dbBytes 与实际数据库占用对不上。
import { describe, it, expect, vi } from 'vitest'

// mock electron 依赖链（与 data-health.test.ts 同款最小桩）
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/app', getPath: () => '/app' } }))
vi.mock('../src/main/db/database', () => ({
  dbService: { getHandle: () => ({ prepare: () => ({ all: () => [], get: () => undefined, run: () => {} }) }) }
}))
vi.mock('../src/main/db/repositories/kb-doc.repo', () => ({ kbDocRepo: { listAll: () => [] } }))
vi.mock('../src/main/db/repositories/kb.repo', () => ({ kbRepo: { list: () => [] } }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({ appConfigRepo: { get: () => undefined, set: () => {} } }))
vi.mock('../src/main/backup/backup-service', () => ({
  loadWebDAVConfig: () => null,
  readWebDAVConfig: () => ({ cfg: null, passwordUndecryptable: false })
}))

import { classifyDataEntry, aggregateDataSizes } from '../src/main/steward/data-health'

describe('classifyDataEntry：app.db-shm 归 db 桶', () => {
  it('根级 app.db-shm 与 app.db / app.db-wal 同桶', () => {
    expect(classifyDataEntry('app.db-shm')).toBe('db')
    // 反向对照：名字相近的其他库文件仍归 other
    expect(classifyDataEntry('vectors.db-shm')).toBe('other')
  })

  it('aggregateDataSizes 把 app.db-shm 字节计入 dbBytes 与 userDataBytes，不落 otherBytes', () => {
    const s = aggregateDataSizes([
      { rel: 'app.db', bytes: 1000 },
      { rel: 'app.db-wal', bytes: 200 },
      { rel: 'app.db-shm', bytes: 32 }
    ])
    expect(s.dbBytes).toBe(1232)
    expect(s.userDataBytes).toBe(1232)
    expect(s.otherBytes).toBe(0)
  })
})

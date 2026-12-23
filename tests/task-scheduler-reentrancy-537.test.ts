// V4-Iter-537：定时校验任务重入互斥回归
import { describe, it, expect, vi, beforeEach } from 'vitest'

const M = vi.hoisted(() => ({
  cfg: null as unknown,
  backups: [] as Array<{ name: string; mtime: number }>,
  downloads: 0,
  decrypts: 0,
  release: null as (() => void) | null
}))

vi.mock('../src/main/db/database', () => ({ dbService: { isOpen: () => true } }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: () => null,
    set: () => {}
  }
}))
vi.mock('../src/main/db/repositories/kb-doc.repo', () => ({
  kbDocRepo: { listAll: () => [], setStatus: () => {} }
}))
vi.mock('../src/main/db/repositories/kb.repo', () => ({ kbRepo: { list: () => [] } }))
vi.mock('../src/main/knowledge/sync-check', () => ({ checkKbFileUpdates: async () => ({ checked: 0, issues: [] }) }))
vi.mock('../src/main/steward/perf-probe', () => ({ recordPerf: () => {} }))
vi.mock('../src/main/backup/backup-service', () => ({
  ENC_PREFIX: 'PENC1:',
  loadWebDAVConfig: () => M.cfg,
  readWebDAVConfig: () => ({ cfg: M.cfg, passwordUndecryptable: false, configUnreadable: false }),
  toCreds: (cfg: unknown) => ({ cfg }),
  listWebDAVBackups: async () => M.backups,
  isEncryptedBlob: () => true,
  decryptBackup: () => {
    M.decrypts++
    return Buffer.from(JSON.stringify({ kind: 'incremental', db: { sha256: 'abc' } }))
  }
}))
vi.mock('../src/main/backup/webdav-client', () => ({
  downloadFile: async () => {
    M.downloads++
    return new Promise<Buffer<ArrayBufferLike>>((resolve) => {
      M.release = () => resolve(Buffer.from('PENC1:fake'))
    })
  }
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} })
}))

import { verifyBackupNow } from '../src/main/backup/task-scheduler'

beforeEach(() => {
  M.cfg = { url: 'https://dav.example', username: 'u', password: 'p', directory: 'pocketai' }
  M.backups = [{ name: 'pocketai-inc-20261223T000000Z.json', mtime: Date.UTC(2026, 11, 23) }]
  M.downloads = 0
  M.decrypts = 0
  M.release = null
})

describe('task-scheduler 重入互斥（V4-Iter-537）', () => {
  it('P2：定时/手动校验并发时第二个任务直接 skipped，不重复下载与解密', async () => {
    const first = verifyBackupNow()
    // 等第一个任务进入 downloadFile（此时持有 runningTasks 锁）
    for (let i = 0; i < 20 && M.downloads === 0; i++) await Promise.resolve()
    expect(M.downloads).toBe(1)
    const second = await verifyBackupNow()
    expect(second).toEqual({ status: 'skipped', reason: '任务正在执行' })
    expect(M.downloads).toBe(1)
    expect(M.decrypts).toBe(0)
    M.release!()
    await expect(first).resolves.toEqual({ status: 'passed' })
    expect(M.decrypts).toBe(1)
    // 锁释放后手动校验可再次正常执行
    const third = verifyBackupNow()
    for (let i = 0; i < 20 && M.downloads < 2; i++) await Promise.resolve()
    M.release!()
    await expect(third).resolves.toEqual({ status: 'passed' })
    expect(M.downloads).toBe(2)
    expect(M.decrypts).toBe(2)
  })
})

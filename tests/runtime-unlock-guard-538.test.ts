// V4-Iter-538：运行时错误密码与解锁窗关闭回归
import { describe, it, expect, vi, beforeEach } from 'vitest'

const M = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  lockState: 'unlocked' as string,
  verifyOk: false,
  dbOpen: false,
  masterCleared: 0,
  closeUnlockCalls: 0,
  rateFail: 0
}))

vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => M.handlers.set(ch, fn) },
  BrowserWindow: class {
    static getAllWindows() { return [] }
    static fromWebContents() { return undefined }
  },
  dialog: { showErrorBox: () => {} },
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd(), quit: () => {} }
}))
vi.mock('../src/main/db/database', () => ({
  dbService: {
    isOpen: () => M.dbOpen,
    getEncryptionMode: () => 'db',
    open: () => { M.dbOpen = true },
    close: () => { M.dbOpen = false }
  }
}))
vi.mock('../src/main/crypto/master-key', () => ({
  masterKeyManager: {
    init: () => {}, setKey: () => Buffer.alloc(32), setRawKey: () => {},
    getDbKey: () => Buffer.alloc(32), getFieldKey: () => Buffer.alloc(32),
    generateSalt: () => Buffer.alloc(16), getMode: () => 'db',
    isDbEncrypted: () => true, hasKey: () => true,
    clear: () => { M.masterCleared++ }
  }
}))
vi.mock('../src/main/crypto/master-password', () => ({
  verifyAndOpenMasterKey: () => (M.verifyOk ? { N: 131072, r: 8, p: 1 } : null),
  prepareNewMasterKey: () => ({ key: Buffer.alloc(32), salt: Buffer.alloc(16), params: { N: 131072, r: 8, p: 1 } }),
  commitNewMasterKeyState: () => {}, kdfStatus: () => ({ N: 131072, atCurrent: true })
}))
vi.mock('../src/main/crypto/unlock-coordinator', () => ({
  unlockCoordinator: { isWaiting: () => false, submit: () => {}, waitForUnlock: async () => null }
}))
vi.mock('../src/main/crypto/auth-ratelimit', () => ({
  authRateLimiter: {
    check: () => ({ allowed: true, retryAfterMs: 0, attempts: 0 }),
    fail: () => { M.rateFail++; return { retryAfterMs: 0, attempts: 1 } },
    reset: () => {}
  },
  AUTH_BUCKET: { UNLOCK: 'unlock', RECOVER: 'recover' }
}))
vi.mock('../src/main/crypto/credential-rotation', () => ({ exportFieldCredentials: () => ({}), restoreFieldCredentials: () => {} }))
vi.mock('../src/main/crypto/recovery-key', () => ({
  recoveryKeyManager: { hasRecovery: () => false, enableRecovery: () => 'X', disableRecovery: () => {}, recoverMasterKey: () => Buffer.alloc(32) }
}))
vi.mock('../src/main/crypto/clipboard-guard', () => ({ clipboardGuard: { purge: () => {} } }))
vi.mock('../src/main/lock/lock', () => ({
  lockService: {
    lock: () => {}, unlock: () => {}, getStatus: () => ({ state: M.lockState }),
    setAutoTimeout: () => {}, markActive: () => {}, onStateChange: () => {}
  }
}))
vi.mock('../src/main/windows/unlock-window', () => ({
  closeUnlockWindow: () => { M.closeUnlockCalls++ },
  showUnlockWindow: () => {}
}))
vi.mock('../src/main/net/external-links', () => ({ denyNewWindows: () => {} }))
vi.mock('../src/main/logger', () => ({ createLogger: () => ({ error: () => {}, warn: () => {}, info: () => {}, debug: () => {} }) }))
vi.mock('../src/main/backup/backup-service', () => ({
  loadWebDAVConfig: () => null, saveWebDAVConfig: () => {},
  captureWebDAVForRekey: () => ({ cfg: null, undecryptable: false }),
  restoreWebDAVAfterRekey: () => false, deriveKeySync: () => Buffer.alloc(32),
  ENC_PREFIX: 'PKBK1', isEncryptedBlob: () => false,
  decryptBackup: () => Buffer.alloc(0), BackupDecryptError: class extends Error {}
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { getKdfParams: () => ({ N: 131072, r: 8, p: 1 }), setKdfParams: () => {}, getMasterPasswordSalt: () => Buffer.alloc(16), get: () => null, set: () => {}, delete: () => {}, setAutoLockTimeout: () => {} }
}))
vi.mock('../src/main/db/repositories/security-event.repo', () => ({
  securityEventRepo: { record: () => {} }
}))
vi.mock('../src/main/ipc/broadcast', () => ({ broadcast: () => {} }))
vi.mock('../src/main/ipc/safe-handle', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/ipc/safe-handle')>()
  return {
    ...real,
    safeHandle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => M.handlers.set(ch, fn)
  }
})
vi.mock('../src/main/knowledge/index-queue', () => ({ indexQueue: { resume: () => {}, pause: () => {} } }))

import { IPC } from '../src/shared/types'
import { registerEncryptionHandlers } from '../src/main/ipc/handlers/encryption'
import { registerLockHandlers } from '../src/main/ipc/handlers/lock'

const eventStub = { sender: {} }
const PW = 'runtime-password-long-enough'

beforeEach(() => {
  M.handlers.clear()
  M.lockState = 'unlocked'
  M.verifyOk = false
  M.dbOpen = true
  M.masterCleared = 0
  M.closeUnlockCalls = 0
  M.rateFail = 0
  registerEncryptionHandlers()
  registerLockHandlers()
})

describe('运行时解锁与窗口清理（V4-Iter-538）', () => {
  it('P1：非锁态下 ENCRYPTION_UNLOCK 输错密码不关库、不清密钥，仍正常计入限流', async () => {
    const fn = M.handlers.get(IPC.ENCRYPTION_UNLOCK)!
    const res = await fn(eventStub, PW) as Record<string, unknown>
    expect(res.ok).toBe(false)
    expect(M.rateFail).toBe(1)
    expect(M.dbOpen).toBe(true)
    expect(M.masterCleared).toBe(0)
  })

  it('P1：锁态下 ENCRYPTION_UNLOCK 输错密码仍按原契约清密钥并关库', async () => {
    M.lockState = 'locked'
    const fn = M.handlers.get(IPC.ENCRYPTION_UNLOCK)!
    await fn(eventStub, PW)
    expect(M.dbOpen).toBe(false)
    expect(M.masterCleared).toBe(1)
  })

  it('P2：LOCK_UNLOCK 成功后关闭置顶解锁窗', async () => {
    M.verifyOk = true
    const fn = M.handlers.get(IPC.LOCK_UNLOCK)!
    const res = await fn(eventStub, PW) as Record<string, unknown>
    expect(res.ok).toBe(true)
    expect(M.closeUnlockCalls).toBe(1)
  })
})

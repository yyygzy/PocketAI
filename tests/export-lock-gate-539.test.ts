// V4-Iter-539：弹原生对话框期间锁屏后禁止写明文（恢复密钥/会话导出）
import { describe, it, expect, vi, beforeEach } from 'vitest'

const M = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  state: 'unlocked' as string,
  writes: [] as string[],
  savePath: 'C:\\out\\secret.txt',
  openDir: 'C:\\out\\dir'
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => M.handlers.set(ch, fn),
    on: () => {}
  },
  BrowserWindow: class {
    static getAllWindows() { return [{}] }
    static fromWebContents() { return ({}) }
  },
  dialog: {
    showSaveDialog: async () => ({ canceled: false, filePath: M.savePath }),
    showOpenDialog: async () => ({ canceled: false, filePaths: [M.openDir] })
  },
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd(), quit: () => {} },
  nativeImage: { createFromPath: () => ({ resize: () => ({}) }) }
}))
vi.mock('../src/main/db/database', () => ({
  dbService: {
    isOpen: () => true, getEncryptionMode: () => 'db', open: () => {}, close: () => {},
    getHandle: () => ({ prepare: () => ({ get: () => 1, all: () => [], run: () => {} }), pragma: () => [] })
  }
}))
vi.mock('../src/main/crypto/master-key', () => ({
  masterKeyManager: {
    init: () => {}, setKey: () => Buffer.alloc(32), setRawKey: () => {},
    getDbKey: () => Buffer.alloc(32), getFieldKey: () => Buffer.alloc(32),
    generateSalt: () => Buffer.alloc(16), getMode: () => 'db',
    isDbEncrypted: () => true, hasKey: () => true, clear: () => {}
  }
}))
vi.mock('../src/main/crypto/master-password', () => ({
  verifyAndOpenMasterKey: () => null,
  prepareNewMasterKey: () => ({ key: Buffer.alloc(32), salt: Buffer.alloc(16), params: { N: 131072, r: 8, p: 1 } }),
  commitNewMasterKeyState: () => {}, kdfStatus: () => ({ N: 131072, atCurrent: true })
}))
vi.mock('../src/main/crypto/unlock-coordinator', () => ({
  unlockCoordinator: { isWaiting: () => false, submit: () => {}, waitForUnlock: async () => null }
}))
vi.mock('../src/main/crypto/auth-ratelimit', () => ({
  authRateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0, attempts: 0 }), fail: () => ({ retryAfterMs: 0, attempts: 1 }), reset: () => {} },
  AUTH_BUCKET: { UNLOCK: 'unlock', RECOVER: 'recover' }
}))
vi.mock('../src/main/crypto/credential-rotation', () => ({ exportFieldCredentials: () => ({}), restoreFieldCredentials: () => {} }))
vi.mock('../src/main/crypto/recovery-key', () => ({
  recoveryKeyManager: { hasRecovery: () => false, enableRecovery: () => 'X', disableRecovery: () => {}, recoverMasterKey: () => Buffer.alloc(32) }
}))
vi.mock('../src/main/crypto/clipboard-guard', () => ({ clipboardGuard: { purge: () => {}, copySensitive: () => {} } }))
vi.mock('../src/main/lock/lock', () => ({
  lockService: {
    lock: () => {}, unlock: () => {}, getStatus: () => ({ state: M.state }),
    setAutoTimeout: () => {}, markActive: () => {}, onStateChange: () => {}
  }
}))
vi.mock('../src/main/windows/unlock-window', () => ({ closeUnlockWindow: () => {}, showUnlockWindow: () => {} }))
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
  appConfigRepo: { getKdfParams: () => ({ N: 131072, r: 8, p: 1 }), setKdfParams: () => {}, getMasterPasswordSalt: () => Buffer.alloc(16), get: () => null, set: () => {}, delete: () => {} }
}))
vi.mock('../src/main/db/repositories/security-event.repo', () => ({ securityEventRepo: { record: () => {} } }))
vi.mock('../src/main/db/repositories/conversation.repo', () => ({ conversationRepo: { get: () => ({ id: 'c1', title: '秘密会话' }) } }))
vi.mock('../src/main/db/repositories/message.repo', () => ({ messageRepo: { listByConversation: () => [] } }))
vi.mock('../src/main/db/repositories/assistant.repo', () => ({ assistantRepo: { get: () => null } }))
vi.mock('../src/main/db/repositories/conversation-group.repo', () => ({ conversationGroupRepo: {} }))
vi.mock('../src/main/db/repositories/agent-trace.repo', () => ({ agentTraceRepo: {} }))
vi.mock('../src/main/agent/tool-output-offload', () => ({ setProtectedColdRefsProvider: () => {} }))
vi.mock('../src/main/attachment/attachment-ingestion', () => ({ deleteMessageAttachmentDocs: () => {} }))
vi.mock('../src/main/crypto/portable-crypto', () => ({ encryptWithPassword: () => '', decryptWithPassword: () => '' }))
vi.mock('../src/main/export/pdf', () => ({ htmlToPdf: async () => Buffer.from('%PDF') }))
vi.mock('../src/main/files/atomic-write', () => ({
  writeFileAtomicSync: (p: string) => { M.writes.push(p) }
}))
vi.mock('../src/main/ipc/broadcast', () => ({ broadcast: () => {} }))
vi.mock('../src/main/agent/tool-approval', () => ({ clearSessionAllow: () => {} }))
vi.mock('../src/main/agent/cold-data', () => ({ purgeConversationColdData: () => {} }))
vi.mock('../src/main/conversation/title-config', () => ({ isSmartTitleEnabled: () => false, setSmartTitleEnabled: () => {} }))
vi.mock('../src/main/ipc/safe-handle', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/ipc/safe-handle')>()
  return {
    ...real,
    safeHandle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => M.handlers.set(ch, fn)
  }
})

import { IPC } from '../src/shared/types'
import { registerEncryptionHandlers } from '../src/main/ipc/handlers/encryption'
import { registerConversationHandlers } from '../src/main/ipc/handlers/conversations'

const eventStub = { sender: {} }
const RECOVERY_CODE = 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ12-3456'

beforeEach(() => {
  M.handlers.clear()
  M.state = 'unlocked'
  M.writes = []
  registerEncryptionHandlers()
  registerConversationHandlers()
  // 对话框返回时已锁屏：模拟自动超时锁屏在用户选路径期间生效
  M.state = 'locked'
})

describe('对话框期间锁屏后不写明文（V4-Iter-539）', () => {
  it('ENCRYPTION_SAVE_RECOVERY_FILE 不写恢复密钥文件', async () => {
    const res = await M.handlers.get(IPC.ENCRYPTION_SAVE_RECOVERY_FILE)!(eventStub, RECOVERY_CODE) as Record<string, unknown>
    expect(res.ok).toBe(false)
    expect(M.writes).toEqual([])
  })

  it('CONVERSATION_EXPORT_MD / HTML / MESSAGES 不写会话明文', async () => {
    const md = await M.handlers.get(IPC.CONVERSATION_EXPORT_MD)!(eventStub, 'c1') as Record<string, unknown>
    const html = await M.handlers.get(IPC.CONVERSATION_EXPORT_HTML)!(eventStub, 'c1', '<p>secret</p>') as Record<string, unknown>
    const msg = await M.handlers.get(IPC.CONVERSATION_EXPORT_MESSAGES)!(eventStub, { defaultName: 'm', content: 'secret' }) as Record<string, unknown>
    expect([md.ok, html.ok, msg.ok]).toEqual([false, false, false])
    expect(M.writes).toEqual([])
  })

  it('CONVERSATION_EXPORT_BATCH / PDF_BATCH 不写批量明文', async () => {
    const files = [{ name: 'a.md', content: 'secret' }]
    const batch = await M.handlers.get(IPC.CONVERSATION_EXPORT_BATCH)!(eventStub, files) as Record<string, unknown>
    const pdfBatch = await M.handlers.get(IPC.CONVERSATION_EXPORT_PDF_BATCH)!(eventStub, files) as Record<string, unknown>
    expect([batch.ok, pdfBatch.ok]).toEqual([false, false])
    expect(M.writes).toEqual([])
  })

  it('CONVERSATION_EXPORT_PDF 在 htmlToPdf 前后均复核锁态', async () => {
    const res = await M.handlers.get(IPC.CONVERSATION_EXPORT_PDF)!(eventStub, 'c1', '<p>secret</p>') as Record<string, unknown>
    expect(res.ok).toBe(false)
    expect(M.writes).toEqual([])
  })
})

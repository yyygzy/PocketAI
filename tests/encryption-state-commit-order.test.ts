// 加密状态落盘顺序的失败注入测试（SEC-33）
//
// 钉住一条不变量：**库操作成功之前，不得写入 salt / 档位 / 加密模式 / has_master_password**。
// 反例曾导致两种「数据完好但界面锁死」的状态：
// - 改密时新 salt 先覆盖了旧 salt，随后 rekey 抛错 ⇒ 库里旧密钥、配置里新盐，
//   逐档重试也用错盐，用户再也解不开（旧盐已被销毁，无从自愈）；
// - 启用加密时先把模式标成 db，随后 enableEncryption 抛错 ⇒ boot 走 unlock 分支
//   却面对明文库，只能报「数据库已损坏」。
// 做法：mock 掉全部依赖，让库操作按需抛错，断言写序与回滚。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  seq: [] as string[],
  failEnable: false,
  failRekey: false,
  /** §310：接下来 N 次「无密钥开库」抛错（改密校验那趟是带密钥开的，不受这颗开关影响） */
  failPlainOpenTimes: 0,
  /** §310：rekey 成功后第一次 close 抛错（模拟"越过不可逆点才撞上文件锁"那个窗口） */
  failCloseAfterRekey: false,
  closeThrowLeft: 0,
  /** A2：接下来 N 次写 salt 抛错（模拟 config.json 只读；恢复路径须能回滚） */
  failSetSaltTimes: 0,
  /** 新：commit 后凭据/恢复码重写阶段失败次数（模拟尾段失败） */
  failRestoreSnapshotTimes: 0,
  failEnableRecoveryTimes: 0,
  hasRecoveryValue: false,
  recoveryBlob: 'old-recovery-blob',
  /** §310：`isOpen()` 改成有状态的——补齐分支靠它判"这次到底开开没" */
  opened: true,
  cfg: { salt: null as Buffer | null, kdf: null as unknown, mode: 'none', hasPw: false }
}))

vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => mocks.handlers.set(ch, fn) },
  BrowserWindow: class {
    static getAllWindows() { return [] }
    static fromWebContents() { return undefined }
  },
  dialog: { showErrorBox: () => {}, showOpenDialog: async () => ({ canceled: true }) },
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd(), quit: () => {} },
  ipcRenderer: {},
  contextBridge: { exposeInMainWorld: () => {} }
}))

// 主密钥管理器：纯状态桩，顺带记录调用序
vi.mock('../src/main/crypto/master-key', () => {
  let masterKey: Buffer | null = null
  let mode = 'none'
  let fixedKey: Buffer | null = null
  const mgr = {
    init: (m: string) => { mocks.seq.push(`init:${m}`); mode = m; masterKey = null; fixedKey = Buffer.alloc(32, 9); return undefined },
    setKey: (pw: string, salt?: Buffer) => { mocks.seq.push('setKey'); masterKey = Buffer.alloc(32, pw.length + (salt?.length ?? 0)); return masterKey },
    setRawKey: (k: Buffer) => { mocks.seq.push('setRawKey'); masterKey = k; mode = 'db' },
    getDbKey: () => masterKey,
    getFieldKey: () => masterKey ?? fixedKey ?? Buffer.alloc(32, 1),
    generateSalt: () => Buffer.alloc(16, 3),
    getMode: () => mode as 'none' | 'db',
    isDbEncrypted: () => mode === 'db' && !!masterKey,
    hasKey: () => true,
    clear: () => { masterKey = null },
    __setMode: (m: string) => { mode = m }
  }
  return { masterKeyManager: mgr }
})

vi.mock('../src/main/db/database', () => ({
  dbService: {
    isOpen: () => mocks.opened,
    getEncryptionMode: () => mocks.cfg.mode,
    open: (key?: Buffer) => {
      mocks.seq.push(key ? 'open:withKey' : 'open:plain')
      // §310：无密钥开库按需抛错（校验密码那一趟是带密钥开的，不受这颗开关影响）
      if (!key && mocks.failPlainOpenTimes > 0) {
        mocks.failPlainOpenTimes -= 1
        throw new Error('file locked')
      }
      mocks.opened = true
    },
    close: () => {
      mocks.seq.push('close')
      if (mocks.closeThrowLeft > 0) {
        mocks.closeThrowLeft -= 1
        throw new Error('close failed')
      }
      mocks.opened = false
    },
    enableEncryption: () => {
      mocks.seq.push('enableEncryption')
      if (mocks.failEnable) throw new Error('disk locked')
      mocks.cfg.mode = 'db'
    },
    runMigrations: () => {},
    getHandle: () => ({
      prepare: () => ({ get: () => 1, all: () => [], run: () => {} }),
      pragma: (sql: string) => {
        mocks.seq.push(`pragma:${sql.split(' ')[0]}`)
        if (sql.startsWith('rekey')) {
          // §310：把抛错点钉在"库已改为明文"之后第一步（close）——这正是分档里最难的一档。
          // 一次性开关：恢复路径重新 rekey 回去时不该再次撞上同一把锁。
          if (mocks.failCloseAfterRekey) {
            mocks.failCloseAfterRekey = false
            mocks.closeThrowLeft = 1
          }
          if (mocks.failRekey) throw new Error('rekey failed')
        }
        return []
      },
      transaction: (fn: () => void) => fn
    })
  }
}))

vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    getEncryptionMode: () => mocks.cfg.mode,
    hasMasterPassword: () => mocks.cfg.hasPw,
    getMasterPasswordSalt: () => mocks.cfg.salt,
    setMasterPasswordSalt: (s: Buffer) => {
      mocks.seq.push('setSalt')
      if (mocks.failSetSaltTimes > 0) { mocks.failSetSaltTimes -= 1; throw new Error('salt 写 config.json 失败') }
      mocks.cfg.salt = s
    },
    clearMasterPasswordSalt: () => { mocks.seq.push('clearSalt'); mocks.cfg.salt = null },
    getKdfParams: () => mocks.cfg.kdf ?? { N: 32768, r: 8, p: 1 },
    setKdfParams: (p: unknown) => { mocks.seq.push('setKdf'); mocks.cfg.kdf = p },
    clearKdfParams: () => { mocks.seq.push('clearKdf'); mocks.cfg.kdf = null },
    setEncryptionMode: (m: string) => { mocks.seq.push(`setMode:${m}`); mocks.cfg.mode = m },
    setHasMasterPassword: (v: boolean) => { mocks.seq.push(`setHasPw:${v}`); mocks.cfg.hasPw = v },
    get: () => null,
    set: () => {},
    delete: () => {},
    getRecoveryBlob: () => mocks.recoveryBlob,
    setRecoveryBlob: (b: string | null) => { mocks.seq.push('setRecoveryBlob'); mocks.recoveryBlob = b ?? 'old-recovery-blob' }
  },
  clearAppConfigCache: () => {}
}))

vi.mock('../src/main/crypto/credential-rotation', () => ({
  exportFieldCredentials: () => { mocks.seq.push('exportSnapshot'); return {} },
  restoreFieldCredentials: () => {
    mocks.seq.push('restoreSnapshot')
    if (mocks.failRestoreSnapshotTimes > 0) {
      mocks.failRestoreSnapshotTimes -= 1
      throw new Error('restoreFieldCredentials failed')
    }
  }
}))
vi.mock('../src/main/crypto/recovery-key', () => ({
  recoveryKeyManager: {
    hasRecovery: () => mocks.hasRecoveryValue,
    // §369：这一发通道回来的是两件事（包在不在＋是不是从坏文件扫回来的），真注册＋真 invoke 由下面那条用例判
    recoveryStatus: () => { mocks.seq.push('recoveryStatus'); return { has: true, carriedFrom: 'config.json.corrupt-1700000000000' } },
    enableRecovery: () => {
      mocks.seq.push('enableRecovery')
      if (mocks.failEnableRecoveryTimes > 0) {
        mocks.failEnableRecoveryTimes -= 1
        throw new Error('enableRecovery failed')
      }
      mocks.recoveryBlob = 'new-recovery-blob'
      return 'CODE-CODE-CODE'
    },
    disableRecovery: () => { mocks.seq.push('disableRecovery') },
    recoverMasterKey: () => Buffer.alloc(32, 5)
  }
}))
vi.mock('../src/main/crypto/clipboard-guard', () => ({ clipboardGuard: { purge: () => {} } }))
vi.mock('../src/main/crypto/unlock-coordinator', () => ({
  unlockCoordinator: { isWaiting: () => false, submit: () => {}, waitForUnlock: async () => null }
}))
vi.mock('../src/main/crypto/auth-ratelimit', () => ({
  authRateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0, attempts: 0 }), fail: () => ({ retryAfterMs: 0, attempts: 1 }), reset: () => {} },
  AUTH_BUCKET: { UNLOCK: 'unlock', RECOVER: 'recover' }
}))
vi.mock('../src/main/lock/lock', () => ({
  lockService: { lock: () => {}, unlock: () => {}, getStatus: () => ({ state: 'unlocked' }), setAutoTimeout: () => {}, markActive: () => {}, onStateChange: () => {} }
}))
vi.mock('../src/main/net/external-links', () => ({ denyNewWindows: () => {} }))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ error: () => {}, warn: () => {}, info: () => {}, debug: () => {} })
}))
vi.mock('../src/main/backup/backup-service', () => ({
  loadWebDAVConfig: () => null,
  saveWebDAVConfig: () => {},
  // §385：轮换那几发改走这一对出口。手抄桩漏成员不会在装载时报错，
  // 只有跑到那一发才以「handler 抛 ⇒ 回 {ok:false}」的脸出现（§381 的 G 同族），所以必须一起抄。
  captureWebDAVForRekey: () => ({ cfg: null, undecryptable: false }),
  restoreWebDAVAfterRekey: () => false,
  deriveKeySync: () => Buffer.alloc(32),
  ENC_PREFIX: 'PKBK1',
  isEncryptedBlob: () => false,
  decryptBackup: () => Buffer.alloc(0),
  BackupDecryptError: class extends Error {}
}))

import { IPC } from '../src/shared/types'
import { registerEncryptionHandlers } from '../src/main/ipc/handlers/encryption'
import { masterKeyManager } from '../src/main/crypto/master-key'

const eventStub = { sender: {} }
const call = (channel: string, ...args: unknown[]) => mocks.handlers.get(channel)!(eventStub, ...args)

const OLD_PW = 'old-password-6'
const NEW_PW = 'brand-new-master-password'

beforeEach(() => {
  mocks.handlers.clear()
  mocks.seq = []
  mocks.failEnable = false
  mocks.failRekey = false
  mocks.failPlainOpenTimes = 0
  mocks.failCloseAfterRekey = false
  mocks.closeThrowLeft = 0
  mocks.failSetSaltTimes = 0
  mocks.failRestoreSnapshotTimes = 0
  mocks.failEnableRecoveryTimes = 0
  mocks.hasRecoveryValue = false
  mocks.recoveryBlob = 'old-recovery-blob'
  mocks.opened = true
  mocks.cfg.salt = Buffer.alloc(16, 1)
  mocks.cfg.kdf = { N: 32768, r: 8, p: 1 }
  mocks.cfg.mode = 'none'
  mocks.cfg.hasPw = false
  // 桩里的 mode/masterKey 是模块级状态：commit 现在会 setRawKey(mode='db') ⇒ 每条用例前必须复位
  masterKeyManager.clear()
  ;(masterKeyManager as unknown as { __setMode: (m: 'none' | 'db') => void }).__setMode('none')
  registerEncryptionHandlers()
})

describe('ENCRYPTION_ENABLE：明文库启用加密', () => {
  it('成功路径下 salt/档位/模式都排在 enableEncryption 之后', async () => {
    const r = (await call(IPC.ENCRYPTION_ENABLE, NEW_PW)) as { ok: boolean }
    expect(r.ok).toBe(true)
    const seq = mocks.seq
    const at = (s: string) => seq.indexOf(s)
    expect(at('enableEncryption')).toBeGreaterThanOrEqual(0)
    expect(at('setSalt')).toBeGreaterThan(at('enableEncryption'))
    expect(at('setKdf')).toBeGreaterThan(at('enableEncryption'))
    expect(at('setMode:db')).toBeGreaterThan(at('enableEncryption'))
    expect(at('setHasPw:true')).toBeGreaterThan(at('enableEncryption'))
  })

  it('enableEncryption 抛错 ⇒ 一个状态位都不写，并回滚成无密码模式', async () => {
    mocks.failEnable = true
    const r = (await call(IPC.ENCRYPTION_ENABLE, NEW_PW)) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('未完成')
    expect(mocks.seq).not.toContain('setSalt')
    expect(mocks.seq).not.toContain('setKdf')
    expect(mocks.seq).not.toContain('setMode:db')
    expect(mocks.seq).not.toContain('setHasPw:true')
    // 回滚：切回 fixed key 模式并重新以明文打开（否则会话里留着解不开的 master key）
    expect(mocks.seq).toContain('init:none')
    expect(mocks.seq).toContain('open:plain')
    expect(mocks.cfg.mode).toBe('none')
    expect(mocks.cfg.hasPw).toBe(false)
  })

  it('密码短于 10 位在 schema 层就被拒（不进业务逻辑）', async () => {
    const r = (await call(IPC.ENCRYPTION_ENABLE, 'short9')) as { ok?: boolean; error?: string }
    expect(mocks.seq.filter((s) => s === 'setKey' || s === 'enableEncryption')).toEqual([])
    expect(r?.ok === false || r?.error !== undefined).toBe(true)
  })
})

describe('ENCRYPTION_CHANGE_PASSWORD：改密 rekey 失败不得销毁旧 salt', () => {
  beforeEach(() => {
    mocks.cfg.mode = 'db'
    mocks.cfg.hasPw = true
    const mgr = masterKeyManager as unknown as { __setMode: (m: string) => void; setRawKey: (k: Buffer) => void }
    mgr.__setMode('db')
    // 会话里先持有「旧密钥」，与真实改密场景一致（库已用旧密码打开着）
    mgr.setRawKey(Buffer.alloc(32, 4))
    mocks.seq = []
  })

  it('rekey 抛错 ⇒ salt/档位未前进、旧盐仍在、旧密钥回滚到会话', async () => {
    const saltBefore = mocks.cfg.salt
    mocks.failRekey = true
    const r = (await call(IPC.ENCRYPTION_CHANGE_PASSWORD, OLD_PW, NEW_PW)) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('未写入配置')
    // SEC-33 勘误：真抛错的 I/O 场景没造出来，不能把「旧密码仍可用」这种未证实保证写回文案
    expect(r.error).not.toContain('旧密码仍然有效')
    expect(r.error).not.toContain('数据库未能加密')
    expect(mocks.seq).not.toContain('setSalt')
    expect(mocks.seq).not.toContain('setKdf')
    expect(mocks.cfg.salt).toBe(saltBefore) // 旧盐没被覆盖 ⇒ 仍可继续用旧密码解锁
    expect(mocks.seq).toContain('setRawKey') // 回滚持钥
    expect(mocks.seq).not.toContain('restoreSnapshot') // 凭据没被新钥重加密过，不能误恢复
  })

  it('成功路径下 salt/档位写在 rekey 之后', async () => {
    const r = (await call(IPC.ENCRYPTION_CHANGE_PASSWORD, OLD_PW, NEW_PW)) as { ok: boolean }
    expect(r.ok).toBe(true)
    const seq = mocks.seq
    const rekeyAt = seq.findIndex((s) => s === 'pragma:rekey')
    expect(rekeyAt).toBeGreaterThanOrEqual(0)
    expect(seq.indexOf('setSalt')).toBeGreaterThan(rekeyAt)
    expect(seq.indexOf('setKdf')).toBeGreaterThan(rekeyAt)
  })

  // B5：此前两档边界只有 schema 单测，没人真把「旧 6 位 + 新 9 位」送进这条 IPC。
  // 主进程这边 argsSchema(masterPasswordSchema, newMasterPasswordSchema) 必须挡住新密码，
  // 且绝不触碰 rekey/salt/档位——否则渲染层闸门一漏就成了真改密。
  it('B5：旧 6 位 + 新 9 位真调 CHANGE_PASSWORD，被主进程 schema 挡住', async () => {
    const r = (await call(IPC.ENCRYPTION_CHANGE_PASSWORD, '123456', '123456789')) as {
      ok: boolean
      error?: string
    }
    expect(r.ok).toBe(false)
    expect(r.error).toBeTruthy()
    expect(mocks.seq).not.toContain('pragma:rekey')
    expect(mocks.seq).not.toContain('setSalt')
    expect(mocks.seq).not.toContain('setKdf')
  })

  it('B6：旧 6 位 + 新 10 位真走完整轮换，档位固化到现行 N=131072', async () => {
    const r = (await call(IPC.ENCRYPTION_CHANGE_PASSWORD, '123456', '1234567890')) as {
      ok: boolean
      error?: string
    }
    expect(r.ok, r.error ?? '').toBe(true)
    expect(mocks.seq).toContain('pragma:rekey')
    expect(mocks.seq).toContain('setSalt')
    expect(mocks.cfg.kdf).toEqual({ N: 131072, r: 8, p: 1 })
  })

  it('commit 后凭据重加密抛错 ⇒ 按旧钥补偿并退回原密码', async () => {
    const oldKey = Buffer.alloc(32, 4)
    const oldSalt = mocks.cfg.salt
    const oldKdf = mocks.cfg.kdf
    mocks.hasRecoveryValue = true
    mocks.failRestoreSnapshotTimes = 1

    const r = (await call(IPC.ENCRYPTION_CHANGE_PASSWORD, OLD_PW, NEW_PW)) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('已回滚到原密码状态')
    expect(mocks.seq.filter((s) => s === 'pragma:rekey')).toHaveLength(2)
    expect(mocks.seq.filter((s) => s === 'restoreSnapshot')).toHaveLength(2)
    expect(mocks.cfg.salt).toEqual(oldSalt)
    expect(mocks.cfg.kdf).toEqual(oldKdf)
    expect(mocks.recoveryBlob).toBe('old-recovery-blob')
    expect(masterKeyManager.getDbKey()?.equals(oldKey)).toBe(true)
  })

  it('尾段失败且补偿也失败 ⇒ 明确提示备份恢复，不假装成功', async () => {
    mocks.hasRecoveryValue = true
    mocks.failRestoreSnapshotTimes = 2

    const r = (await call(IPC.ENCRYPTION_CHANGE_PASSWORD, OLD_PW, NEW_PW)) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('请用备份恢复')
  })
})

// §310：禁用加密此前把"改库＋改配置"整段裸着（既没 catch 也没分档），抛错就留下
// 「库关着＋config 说要密码」的半状态——本会话 IPC 全挂，下次启动走 unlock 分支开不了明文库。
// `rekey = ''` 是不可逆点，所以两种半状态要分开钉：越过之前能真回滚，越过之后只能把禁用做完。
describe('ENCRYPTION_DISABLE：以 rekey 为不可逆点分两档收尾', () => {
  beforeEach(() => {
    mocks.cfg.mode = 'db'
    mocks.cfg.hasPw = true
    const mgr = masterKeyManager as unknown as { __setMode: (m: string) => void; setRawKey: (k: Buffer) => void }
    mgr.__setMode('db')
    mgr.setRawKey(Buffer.alloc(32, 4))
    mocks.seq = []
  })

  it('正向对照：一次做完 ⇒ 库按无密重开、config 四条落齐、凭据与恢复码尾巴照跑', async () => {
    const r = (await call(IPC.ENCRYPTION_DISABLE, OLD_PW)) as { ok: boolean }
    expect(r.ok).toBe(true)
    const seq = mocks.seq
    const rekeyAt = seq.indexOf('pragma:rekey')
    expect(rekeyAt).toBeGreaterThanOrEqual(0)
    expect(seq.indexOf('init:none')).toBeGreaterThan(rekeyAt)
    expect(seq.lastIndexOf('open:plain')).toBeGreaterThan(rekeyAt)
    expect(seq.indexOf('setMode:none')).toBeGreaterThan(rekeyAt)
    // 凭据必须按固定密钥重裹（跳过这一步＝下次启动全解不开，界面上像 Key 全没了）
    expect(seq).toContain('restoreSnapshot')
    expect(seq).toContain('disableRecovery')
    expect(mocks.cfg.mode).toBe('none')
    expect(mocks.cfg.hasPw).toBe(false)
    expect(mocks.cfg.salt).toBeNull()
    expect(mocks.cfg.kdf).toBeNull()
  })

  it('抛在不可逆点之前（rekey 自己失败）⇒ 真回滚：旧密钥回到会话、配置一个字节不写', async () => {
    mocks.failRekey = true
    const r = (await call(IPC.ENCRYPTION_DISABLE, OLD_PW)) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('库与配置都未改动')
    const seq = mocks.seq
    expect(seq).toContain('setRawKey') // 回滚持钥
    expect(seq[seq.length - 1]).toBe('open:withKey') // 用旧密钥把会话重新打开
    expect(seq).not.toContain('init:none')
    expect(seq).not.toContain('setMode:none')
    expect(seq).not.toContain('setHasPw:false')
    expect(seq).not.toContain('clearSalt')
    expect(seq).not.toContain('restoreSnapshot')
    expect(mocks.cfg.mode).toBe('db')
    expect(mocks.cfg.hasPw).toBe(true)
    expect(mocks.cfg.salt).not.toBeNull()
  })

  it('越过不可逆点后才抛（无密开库失败一次）⇒ 不退旧密钥，重试开库并把禁用做完', async () => {
    mocks.failPlainOpenTimes = 1
    const r = (await call(IPC.ENCRYPTION_DISABLE, OLD_PW)) as { ok: boolean; error?: string }
    expect(r.ok, r.error).toBe(true)
    const seq = mocks.seq
    const rekeyAt = seq.indexOf('pragma:rekey')
    expect(rekeyAt).toBeGreaterThanOrEqual(0)
    // 库已是明文：拿旧主密钥重开必然再失败 ⇒ 这一档绝不许出现 setRawKey（错修"一律当真回滚处理"就红在这）
    expect(seq).not.toContain('setRawKey')
    expect(seq.filter((s) => s === 'open:plain').length).toBeGreaterThanOrEqual(2) // 抛一次 + 补齐一次
    expect(seq.indexOf('setMode:none')).toBeGreaterThan(rekeyAt)
    expect(seq).toContain('setHasPw:false')
    expect(seq).toContain('restoreSnapshot') // 凭据按固定密钥重裹过，下次启动才解得开
    expect(seq).toContain('disableRecovery')
    expect(mocks.cfg.mode).toBe('none')
    expect(mocks.cfg.hasPw).toBe(false)
  })

  it('抛在"库已明文、还没切无密模式"那一步（close 失败）⇒ 补齐分支自己切模式，会话不许留着旧主密钥', async () => {
    mocks.failCloseAfterRekey = true
    const r = (await call(IPC.ENCRYPTION_DISABLE, OLD_PW)) as { ok: boolean; error?: string }
    expect(r.ok, r.error).toBe(true)
    const seq = mocks.seq
    const rekeyAt = seq.indexOf('pragma:rekey')
    expect(rekeyAt).toBeGreaterThanOrEqual(0)
    expect(seq).not.toContain('setRawKey')
    // 这一档的 `init:none` 是补齐分支自己发的（try 里那句还没跑到）——删掉它，会话就留着旧主密钥、
    // 而库已是明文：字段密钥与"是否加密"两处读数一起说谎（V4-Iter-195 的同族）
    expect(seq.filter((s) => s === 'init:none').length).toBeGreaterThanOrEqual(1)
    expect(seq.indexOf('setMode:none')).toBeGreaterThan(rekeyAt)
    expect(masterKeyManager.getMode()).toBe('none')
    expect(masterKeyManager.isDbEncrypted()).toBe(false)
    expect(mocks.cfg.mode).toBe('none')
    expect(mocks.cfg.hasPw).toBe(false)
  })

  it('补齐也做不完（开库一直失败）⇒ 明说"没有一次做完"，不许留下半个不加密标记', async () => {
    mocks.failPlainOpenTimes = 99
    const r = (await call(IPC.ENCRYPTION_DISABLE, OLD_PW)) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('没有一次做完')
    const seq = mocks.seq
    // 库没开 ⇒ config 写不了、凭据也不许重裹（否则密文换了钥而标记还是旧的＝第二种半状态）
    expect(seq).not.toContain('setMode:none')
    expect(seq).not.toContain('setHasPw:false')
    expect(seq).not.toContain('restoreSnapshot')
    expect(seq).not.toContain('disableRecovery')
    expect(mocks.cfg.mode).toBe('db')
    expect(mocks.cfg.hasPw).toBe(true)
  })
})

// §369：这一发通道从布尔改成两件事——真注册＋真 invoke 判一次形状（源码级那颗在 config-json-recovery-gate-369）
describe('ENCRYPTION_HAS_RECOVERY：回来的是两件事，不是一个布尔', () => {
  it('屏上要有料可读：has 与 carriedFrom 各是一件（回退成布尔＝那句"从留档取回"没有来源）', async () => {
    const r = await call(IPC.ENCRYPTION_HAS_RECOVERY)
    expect(r).toEqual({ has: true, carriedFrom: 'config.json.corrupt-1700000000000' })
    expect(typeof r, '布尔形状＝§369 之前的样子').toBe('object')
  })

  it('这一发走的是 recoveryStatus（改回旧的 hasRecovery＝来源永远读不到，这条当场红）', async () => {
    await call(IPC.ENCRYPTION_HAS_RECOVERY)
    expect(mocks.seq).toContain('recoveryStatus')
  })
})

// A2：恢复码重置与改密/禁用同档——rekey 越过不可逆点后失败，必须退回旧钥+旧盐
describe('ENCRYPTION_RECOVER：rekey 后半程失败要补偿', () => {
  const RECOVER_PAYLOAD = { code: 'ANY-RECOVERY-CODE', newPassword: NEW_PW }
  const RAW = Buffer.alloc(32, 5)

  beforeEach(() => {
    mocks.cfg.mode = 'db'
    mocks.cfg.hasPw = true
    const mgr = masterKeyManager as unknown as { __setMode: (m: 'none' | 'db') => void; setRawKey: (k: Buffer) => void }
    mgr.__setMode('db')
    mgr.setRawKey(RAW)
    mocks.seq = []
  })

  it('rekey 后第一次 close 抛错 ⇒ 退回恢复码里的旧钥，config 盐仍是旧的', async () => {
    mocks.cfg.mode = 'db'
    mocks.cfg.hasPw = true
    const oldSalt = mocks.cfg.salt
    mocks.failCloseAfterRekey = true

    const r = (await call(IPC.ENCRYPTION_RECOVER, RECOVER_PAYLOAD)) as { ok: boolean; error?: string }

    expect(r.ok).toBe(false)
    expect(r.error).toContain('已回滚到原密码状态')
    expect(mocks.seq.filter((s) => s === 'pragma:rekey')).toHaveLength(2) // 新钥 + 旧钥
    expect(mocks.cfg.salt).toBe(oldSalt)
    expect(masterKeyManager.getDbKey()?.equals(RAW)).toBe(true)
    expect(mocks.seq).not.toContain('setSalt')
  })

  it('rekey 成功但写新盐失败 ⇒ 再 rekey 回去并恢复旧盐/旧档位', async () => {
    mocks.cfg.mode = 'db'
    mocks.cfg.hasPw = true
    const oldSalt = mocks.cfg.salt
    const oldKdf = mocks.cfg.kdf ? { ...mocks.cfg.kdf } : null
    mocks.failSetSaltTimes = 1

    const r = (await call(IPC.ENCRYPTION_RECOVER, RECOVER_PAYLOAD)) as { ok: boolean; error?: string }

    expect(r.ok).toBe(false)
    expect(r.error).toContain('已回滚到原密码状态')
    expect(mocks.seq.filter((s) => s === 'pragma:rekey')).toHaveLength(2)
    expect(mocks.seq.filter((s) => s === 'setSalt')).toHaveLength(2) // 第一次失败 + 补偿恢复
    expect(mocks.cfg.salt).toBe(oldSalt)
    expect(mocks.cfg.kdf).toEqual(oldKdf)
    expect(masterKeyManager.getDbKey()?.equals(RAW)).toBe(true)
  })

  it('commit 后重生恢复码失败 ⇒ 旧凭据按旧钥写回并退回原密码', async () => {
    mocks.cfg.mode = 'db'
    mocks.cfg.hasPw = true
    const oldSalt = mocks.cfg.salt
    const oldKdf = mocks.cfg.kdf ? { ...mocks.cfg.kdf } : null
    mocks.failEnableRecoveryTimes = 1

    const r = (await call(IPC.ENCRYPTION_RECOVER, RECOVER_PAYLOAD)) as { ok: boolean; error?: string }

    expect(r.ok).toBe(false)
    expect(r.error).toContain('已回滚到原密码状态')
    expect(mocks.seq.filter((s) => s === 'pragma:rekey')).toHaveLength(2)
    expect(mocks.seq.filter((s) => s === 'restoreSnapshot')).toHaveLength(2) // 尾段一次 + 补偿一次
    expect(mocks.cfg.salt).toBe(oldSalt)
    expect(mocks.cfg.kdf).toEqual(oldKdf)
    expect(mocks.recoveryBlob).toBe('old-recovery-blob')
    expect(masterKeyManager.getDbKey()?.equals(RAW)).toBe(true)
  })
})

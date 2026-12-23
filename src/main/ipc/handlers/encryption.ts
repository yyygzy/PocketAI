// 加密 IPC：主密码设置/解锁/轮换/启停、恢复密钥、剪贴板敏感内容守卫
import { BrowserWindow, dialog } from 'electron'
import { IPC, type CredentialProtection } from '../../../shared/types'
import { dbService } from '../../db/database'
import { masterKeyManager } from '../../crypto/master-key'
import { isOsKeychainAvailable, newFieldKey, sealFieldKey } from '../../crypto/os-keychain'
import { commitNewMasterKeyState, kdfStatus, prepareNewMasterKey, verifyAndOpenMasterKey } from '../../crypto/master-password'
import type { KdfParams } from '../../crypto'
import { exportFieldCredentials, restoreFieldCredentials, type FieldCredentialSnapshot } from '../../crypto/credential-rotation'
import type { WebDAVRekeyTicket } from '../../backup/backup-service'
import { countStoredCredentials, type CredentialInventory } from '../../crypto/credential-inventory'
import { securityEventRepo } from '../../db/repositories/security-event.repo'
import { recoveryKeyManager } from '../../crypto/recovery-key'
import { clipboardGuard } from '../../crypto/clipboard-guard'
import { unlockCoordinator } from '../../crypto/unlock-coordinator'
import { authRateLimiter, AUTH_BUCKET } from '../../crypto/auth-ratelimit'
import { appConfigRepo } from '../../db/repositories/app-config.repo'
import { indexQueue } from '../../knowledge/index-queue'
import { lockService } from '../../lock/lock'
import { closeUnlockWindow, showUnlockWindow } from '../../windows/unlock-window'
import { createLogger } from '../../logger'
import { safeHandle, errMsg, argsSchema, z } from '../safe-handle'
import { writeFileAtomicSync } from '../../files/atomic-write'
import {
  masterPasswordSchema,
  newMasterPasswordSchema,
  recoveryCodeSchema,
  recoverPayloadSchema
} from '../../../shared/schemas/encryption'

const log = createLogger('encryption')

/**
 * 禁用加密前的「凭据降级」确认。
 * 必须由主进程弹原生框：渲染层对话框可被注入代点，用户本人却没被告知；
 * `Cancel`/关闭窗口一律视为取消，调用方据此**一个字节都不改**地退出。
 */
async function confirmCredentialDowngrade(
  e: Electron.IpcMainInvokeEvent,
  inventory: CredentialInventory
): Promise<boolean> {
  const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: ['取消', '确认禁用'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: '禁用加密会降低凭据保护',
    message: `当前有 ${inventory.total} 项已加密凭据`,
    detail:
      '禁用后数据库将改为明文，这些凭据会改用源码中公开常量派生的固定密钥做本地混淆——' +
      '拿到数据目录的人可以还原，等同于没有保护。\n\n仍要禁用加密吗？'
  }
  const { response } = win
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options)
  return response === 1
}

/**
 * 已 commitNewMasterKeyState 后的尾段（凭据重加密／恢复码重生）失败补偿。
 *
 * 此时库与 salt 都已是新钥，不能简单退 config：部分凭据可能已按新字段密钥落盘，
 * 直接换回旧钥会让它们 fail-closed 成空串。先把快照里的明文按旧字段密钥重写回去，
 * 再把库 rekey 回旧钥、config 恢复旧 salt/KDF/恢复包，才能回到可解锁的原状态。
 * 任一补偿步骤失败就返回 false——调用方必须明说「请用备份恢复」，绝不假装成功。
 */
function compensateCommittedKeyRotation(
  oldKey: Buffer,
  newKey: Buffer,
  previousSalt: Buffer | null,
  previousKdf: KdfParams,
  previousRecoveryBlob: string | null,
  webdavTicket: WebDAVRekeyTicket,
  fieldSnapshot: FieldCredentialSnapshot,
  restoreWebdav: (ticket: WebDAVRekeyTicket) => void
): boolean {
  try {
    if (!dbService.isOpen()) dbService.open(newKey)
    // 先把 masterKeyManager 切回旧字段密钥：接下来两处 write 必须用旧 Key 落盘，
    // 否则退回旧密码后这些凭据依然解不开。
    masterKeyManager.setRawKey(oldKey)
    restoreWebdav(webdavTicket)
    restoreFieldCredentials(fieldSnapshot)
    if (previousRecoveryBlob) appConfigRepo.setRecoveryBlob(previousRecoveryBlob)

    dbService.getHandle().pragma('journal_mode = DELETE')
    dbService.getHandle().pragma(`rekey = "x'${oldKey.toString('hex')}'"`)
    dbService.close()
    masterKeyManager.setRawKey(oldKey)
    dbService.open(oldKey)
    dbService.getHandle().pragma('journal_mode = WAL')

    if (previousSalt) appConfigRepo.setMasterPasswordSalt(previousSalt)
    appConfigRepo.setKdfParams(previousKdf)
    return true
  } catch (e) {
    log.error('已提交新密钥后的尾段补偿失败:', errMsg(e))
    return false
  }
}

export function registerEncryptionHandlers(): void {
  safeHandle(IPC.ENCRYPTION_GET_STATUS, () => {
    // 档位是给设置页看的「这条库用了多硬的派生」；无密码模式没有主密码派生可言。
    // 是否已到现行档由主进程判定，渲染层不再复制一份阈值（两处常量会漂移）
    const kdf = masterKeyManager.getMode() === 'db' ? kdfStatus() : null
    return {
      mode: masterKeyManager.getMode(),
      unlocked: masterKeyManager.hasKey(),
      // 用模式判断而非「是否有 key」：锁定清 key 后此字段必须仍为 true，
      // 否则锁屏 UI 会误判为无密码模式，用户无法提交密码解锁
      dbEncrypted: masterKeyManager.getMode() === 'db',
      // 「字段现在能不能加解密」，不是「有没有主密码」：none 模式用固定弱密钥、db 模式锁定时为 false
      fieldEncrypted: masterKeyManager.hasKey(),
      // §359：这一发过去也算 `hasKey()`，而 `hasKey()` 在 none 模式恒为 true（`init('none')` 直接标已解锁）
      // ⇒ 一把主密码都没设过的库会被告知「主密码已验证通过」。备份那格（唯一读者）本来还与 `dbEncrypted` 相与，
      // 所以屏上没差别＝无牙；但字段名会被下一个人当事实用（`backup-service.ts` 早就为同一个坑写过注释）。
      masterPasswordVerified: masterKeyManager.isDbEncrypted(),
      kdfN: kdf?.N ?? null,
      kdfAtCurrentTier: kdf?.atCurrent ?? false,
      credentialProtection: masterKeyManager.isDbEncrypted()
        ? 'master'
        : masterKeyManager.hasKeychainKey()
          ? 'keychain'
          : appConfigRepo.getCredentialProtection(),
      keychainAvailable: isOsKeychainAvailable()
    }
  })
  safeHandle(IPC.ENCRYPTION_AUTH_STATUS, () => {
    // 解锁窗挂载/刷新时拉取：渲染层不再自持计数，锁定态以主进程为准
    const now = Date.now()
    const u = authRateLimiter.check(AUTH_BUCKET.UNLOCK, now)
    const r = authRateLimiter.check(AUTH_BUCKET.RECOVER, now)
    return {
      unlock: { retryAfterMs: u.retryAfterMs, attempts: u.attempts },
      recover: { retryAfterMs: r.retryAfterMs, attempts: r.attempts }
    }
  })
  safeHandle(IPC.ENCRYPTION_UNLOCK, (_e, password: string) => {
    // 主进程限流：锁定中直接拒绝（渲染层计数可被刷新窗口绕过，以此处为权威）
    const gate = authRateLimiter.check(AUTH_BUCKET.UNLOCK)
    if (!gate.allowed) {
      return {
        ok: false as const,
        error: '尝试过于频繁，请稍后再试',
        locked: true,
        retryAfterMs: gate.retryAfterMs,
        attempts: gate.attempts
      }
    }
    // Boot 阶段：交给 unlock coordinator
    if (unlockCoordinator.isWaiting()) {
      // 正常加密 boot 时 DB 尚未打开：先在 handler 内预验证密码——
      // 错误直接返回让解锁窗重试并计入限流（此前 boot 密码错误是原生弹框 + app.quit，
      // 应用每次退出，限流无从生效）。验证后关闭句柄，boot 仍按原状态机打开。
      // 令牌只在这一次真验过之后发（V4-Iter-187）：boot 见令牌 + 内存里真有密钥才跳过第二趟派生
      let preverified = false
      if (!dbService.isOpen()) {
        // 逐档派生 + 真正开库探测（档位记录缺失时自动回退试档，成功后固化档位）
        if (!verifyAndOpenMasterKey(password)) {
          masterKeyManager.clear()
          dbService.close()
          const v = authRateLimiter.fail(AUTH_BUCKET.UNLOCK)
          return {
            ok: false as const,
            error: '密码错误',
            locked: v.retryAfterMs > 0,
            retryAfterMs: v.retryAfterMs,
            attempts: v.attempts
          }
        }
        dbService.close()
        preverified = true
      }
      // dbService 已打开（config 标记有密码但库可明文打开的异常态）：
      // 不在此预验证，也不发令牌，维持原 boot 流程（错误时弹框退出）
      authRateLimiter.reset(AUTH_BUCKET.UNLOCK)
      unlockCoordinator.submit(preverified ? { password, preverified: true } : { password })
      return { ok: true as const }
    }
    // 运行时解锁（加密锁后重新打开 DB）
    try {
      if (!verifyAndOpenMasterKey(password)) throw new Error('密码错误')
      // 关闭解锁窗口（与启动期共用同一份实现，按窗内状态关，不靠标题匹配）
      closeUnlockWindow()
      // 与隐私锁状态机同步（加密锁已把 lockService 置为 locked）
      lockService.unlock()
      // 加密锁走的是 ENCRYPTION_LOCK，不会经过 LOCK_UNLOCK 那条已恢复队列的路径。
      // 这里不 resume 的话，索引队列会永久停在 paused，直到应用重启。
      indexQueue.resume()
      authRateLimiter.reset(AUTH_BUCKET.UNLOCK)
      return { ok: true as const }
    } catch {
      // 运行时（非锁态）输错密码：不能关库/清密钥，否则 IPC 闸仍放行但 DB 已关且无解锁窗，
      // 应用会瘫痪到重启；只在锁态/启动预验证失败路径才做清密钥与关库清理。
      if (lockService.getStatus().state === 'locked') {
        masterKeyManager.clear()
        dbService.close()
      }
      const v = authRateLimiter.fail(AUTH_BUCKET.UNLOCK)
      return {
        ok: false as const,
        error: '密码错误',
        locked: v.retryAfterMs > 0,
        retryAfterMs: v.retryAfterMs,
        attempts: v.attempts
      }
    }
  }, argsSchema(masterPasswordSchema))
  safeHandle(IPC.ENCRYPTION_SET_MASTER_PASSWORD, (_e, password: string) => {
    unlockCoordinator.submit({ setPassword: password })
    return { ok: true }
  }, argsSchema(newMasterPasswordSchema))
  safeHandle(IPC.ENCRYPTION_LOCK, () => {
    // 先进隐私锁状态机，使 IPC 网关与主窗口遮罩在加密锁期间同样生效。
    // 清密钥/关库由 index.ts 的 state-change 订阅在 indexQueue.drain() 之后统一做；
    // 这里若再同步 clear/close，会绕过 drain，把在途索引任务写成失败甚至写进已关闭的库。
    lockService.lock('manual')
    // 显示解锁窗口供用户重新解锁。必须走与启动期同一份实现：那边有置顶、加载重试
    // 与显示兜底，之前这里自己 new 一份，锁屏后重弹会缺这些（白屏/被遮挡只在锁屏路径复现）
    showUnlockWindow('unlock')
    return { ok: true }
  })
  safeHandle(IPC.ENCRYPTION_CHANGE_PASSWORD, async (_e, oldPassword: string, newPassword: string) => {
    // 密码轮换：用旧密码按落盘档位打开 → rekey → 更新 salt 与档位
    // config.json 中的恢复包与 DB 开闭无关，rekey 前记录
    const hadRecovery = recoveryKeyManager.hasRecovery()
    // 尾段（凭据/恢复码重加密）失败时要把 config 也退回原样；恢复包可能已被新钥重包，必须留旧包。
    const previousSalt = appConfigRepo.getMasterPasswordSalt()
    const previousKdf = appConfigRepo.getKdfParams()
    const previousRecoveryBlob = hadRecovery ? appConfigRepo.getRecoveryBlob() : null
    // 保存当前正确密钥，验证失败时回滚
    const currentKey = masterKeyManager.getDbKey()
    // 关闭 DB 并用旧密钥重新打开，真正校验旧密码（逐档重试，见 crypto/master-password.ts）
    if (!verifyAndOpenMasterKey(oldPassword)) {
      // 旧密码错误，回滚到正确密钥
      dbService.close()
      if (currentKey) {
        masterKeyManager.setRawKey(currentKey)
        dbService.open(currentKey)
      } else {
        dbService.open()
      }
      return { ok: false, error: '旧密码错误' }
    }
    // ⚠️ key 还没切换：先在旧钥下读一次（§385 起五处轮换点共用同一对出口，见 backup-service）
    const { captureWebDAVForRekey, restoreWebDAVAfterRekey } = await import('../../backup/backup-service')
    const webdavTicket = captureWebDAVForRekey()
    const fieldSnapshot = exportFieldCredentials()

    // rekey：先在内存里派生新密钥，库操作成功后才落盘 salt 与档位。
    // 顺序很重要：rekey 若在 salt 被覆盖之后才抛错，库里还是旧密钥、配置里却是新 salt，
    // 旧 salt 已被就地覆盖 ⇒ 逐档重试也用错盐，用户会卡在「密码错误」且无法自愈。
    const prepared = prepareNewMasterKey(newPassword)
    const newKey = prepared.key
    try {
      dbService.getHandle().pragma('journal_mode = DELETE')
      const hex = newKey.toString('hex')
      dbService.getHandle().pragma(`rekey = "x'${hex}'"`)
      // 重新打开
      dbService.close()
      dbService.open(newKey)
      dbService.getHandle().pragma('journal_mode = WAL')
    } catch (e) {
      // 回滚时只处理内存与连接：配置一个字节都还没写，旧 salt 完好无损。
      // ⚠️ 不宣称「库一定还是旧密钥」——本地实测（见台账第三节 27 条）未能造出「rekey 抛错」
      // 的场景：畸形密钥字面量与 query_only 都被 SQLCipher 当作合法改密接受（不抛错、旧密钥随即失效），
      // 因此真抛错（磁盘满/文件锁）时能否回滚到旧密钥并未证实。此处尽力做到的是
      // 「失败时不留下比原状更糟的配置」，而非保证可恢复。
      log.error('密码轮换 rekey 未成功，已停止提交配置（未写入 salt/档位）:', errMsg(e))
      dbService.close()
      if (currentKey) {
        masterKeyManager.setRawKey(currentKey)
        dbService.open(currentKey)
      } else {
        dbService.open()
      }
      return { ok: false, error: '改密未完成：新密码与盐值都未写入配置，旧密码与备份仍是你该试的路径；若库已打不开，请改用备份恢复' }
    }
    commitNewMasterKeyState(prepared)

    // ⚠️ key 已切换：把旧钥下读到的那份明文在新密钥下重新落盘（没读到／解不开＝不写）
    // 这一段已经越过 commit：抛错时不能只报失败，必须把凭据/恢复包按旧钥写回去再退库与 config。
    let newRecoveryCode: string | undefined
    try {
      // 体检第四批 F3：restoreWebDAVAfterRekey 可能因为 app_config 写失败返回 false，
      // 原代码完全吞掉返回值，导致磁盘上还是旧密钥密文、下次启动解不开。
      // 这里检查并标记 undecryptable，让统计口径与界面提示一致。
      if (webdavTicket.cfg && !restoreWebDAVAfterRekey(webdavTicket)) {
        log.warn('WebDAV 备份口令重加密回写失败，将计入 undecryptable')
        webdavTicket.undecryptable = true
      }
      // §381：解不开那一档不进回写＝本次没被重写；这里留痕（界面那半由这一发的 count 说一句，同 §375 口径）
      if (webdavTicket.undecryptable) log.warn('WebDAV 备份口令用旧字段密钥解不开，本次轮换未重写（需用户在设置页重填）')
      restoreFieldCredentials(fieldSnapshot)

      // masterKey 已换 → 旧恢复包解密的是旧 key，必须重生（用户需重新保存新恢复码）
      if (hadRecovery) {
        newRecoveryCode = recoveryKeyManager.enableRecovery(newKey)
      }
    } catch (e) {
      const reason = errMsg(e)
      log.error('密码轮换凭据/恢复码重加密失败:', reason)
      if (compensateCommittedKeyRotation(
        currentKey!, newKey, previousSalt, previousKdf, previousRecoveryBlob,
        webdavTicket, fieldSnapshot, restoreWebDAVAfterRekey
      )) {
        return { ok: false, error: `改密未完成：已回滚到原密码状态，请重试；${reason}` }
      }
      return { ok: false, error: `改密未完成：部分凭据/恢复码可能处于新旧密钥之间，请用备份恢复或在设置页重填；${reason}` }
    }

    log.info('密码轮换成功')
    // §375：解不开而没被重写的凭据条目数——透给界面，别让「轮换成功」盖住「有 N 行凭据没跟着换、得手动重填」
    // （与 restoreFieldCredentials 同一口径：undecryptable 缺失按 0 算，别当崩）
    // §381：WebDAV 备份口令是这族的第四张快照（另存配置文件、不经 fieldSnapshot），
    // 解不开时同样计进这一格——同一句界面话术、同一个「去对应位置重填」的出口，不另起一句文案。
    return {
      ok: true,
      recoveryCode: newRecoveryCode,
      undecryptableCount: (fieldSnapshot.undecryptable?.length ?? 0) + (webdavTicket.undecryptable ? 1 : 0)
    }
  }, argsSchema(masterPasswordSchema, newMasterPasswordSchema))
  safeHandle(IPC.ENCRYPTION_DISABLE, async (e, password: string) => {
    // 禁用加密：用密码验证 → rekey 空密码 → 清 app_config
    // 保存当前密钥，验证失败时回滚
    const currentKey = masterKeyManager.getDbKey()
    // 关闭 DB 并用密钥重新打开，真正校验密码（逐档重试）
    if (!verifyAndOpenMasterKey(password)) {
      dbService.close()
      if (currentKey) {
        masterKeyManager.setRawKey(currentKey)
        dbService.open(currentKey)
      } else {
        dbService.open()
      }
      return { ok: false, error: '密码错误' }
    }
    // SEC-1：禁用会把字段凭据从「主密码保护」降级为「公开常量派生密钥混淆」。
    // 主进程自己清点并弹原生确认——渲染层的对话框可被注入代点，这里不行；
    // 用户取消时库仍是加密态、config 未动，直接返回（不 rekey、不写审计）。
    const inventory = countStoredCredentials()
    if (inventory.total > 0 && !(await confirmCredentialDowngrade(e, inventory))) {
      log.info('用户取消了禁用加密（凭据降级未确认），库与配置均未改动')
      return { ok: false, canceled: true, error: '已取消：未禁用加密，库与配置均未改动' }
    }
    // ⚠️ key 还没切换：先在旧钥下读一次（§385 起五处轮换点共用同一对出口，见 backup-service）
    const { captureWebDAVForRekey, restoreWebDAVAfterRekey } = await import('../../backup/backup-service')
    const webdavTicket = captureWebDAVForRekey()
    const fieldSnapshot = exportFieldCredentials()

    // §310：这一段是"改库＋改配置"的两步棋，此前**一句 try 都没有**，而同文件两个兄弟路径都有回滚
    // （改密 :200-215、启用 :351-357；:345-347 的注释还专门写了"反过来做会留下 config 与库不符的半状态"）。
    // safeHandle 把抛出转成 `{ok:false}`，于是抛在 `dbService.open()`（文件锁/磁盘满）时留下的是：
    // 库关着（本会话所有 IPC 撞 "Database not opened"）＋ config 仍说要主密码——下次启动库能以明文打开，
    // 但 boot 见 `mode==='db' || hasPw` 走 **unlock** 分支，拿派生密钥去开明文库必失败 ⇒ 弹「密码错误或
    // 数据库已损坏」然后 quit（`index.ts:334-340/360-381`）。
    // 三种半状态的可救性不同，所以分两档：`rekey = ''` 是**不可逆点**——越过它库已是明文，
    // 把内存密钥退回旧主密钥反而打不开。
    //   ① 没越过 ⇒ 库与配置都还是原样 ⇒ 照改密那条真回滚；
    //   ② 越过了 ⇒ 不退密钥，改成**把禁用做完**（重试无密打开 → config 落齐 → 凭据尾巴照跑，
    //      否则字段密文仍按旧主密钥裹着，下次用固定密钥解不开＝界面上"Key 全没了"，见 crypto/master-key.ts:48-50）；
    //      做不完就明说，绝不返回"已禁用"。
    const commitDisabledConfig = (): void => {
      appConfigRepo.setEncryptionMode('none')
      appConfigRepo.setHasMasterPassword(false)
      appConfigRepo.clearMasterPasswordSalt()
      appConfigRepo.clearKdfParams() // 档位与 salt 成对：留下与库不符的标记会误导下次派生
    }
    let rekeyed = false
    try {
      dbService.getHandle().pragma('journal_mode = DELETE')
      dbService.getHandle().pragma("rekey = ''")
      rekeyed = true // ← 从这里起库已是明文，退不回旧密钥
      dbService.close()
      masterKeyManager.init('none')  // ← key 切换为 fixed key
      dbService.open()
      commitDisabledConfig()
      log.info('已禁用加密')
    } catch (e) {
      const reason = errMsg(e)
      if (!rekeyed) {
        // 库还是加密原样、配置一个字节没动 ⇒ 真回滚（open() 里会把 journal_mode 带回 WAL）
        log.error('禁用加密在改库之前就抛错，库与配置保持原状:', reason)
        dbService.close()
        if (currentKey) {
          masterKeyManager.setRawKey(currentKey)
          dbService.open(currentKey)
        } else {
          dbService.open()
        }
        return { ok: false, error: '禁用加密未完成：库与配置都未改动，主密码照常用' }
      }
      log.error('禁用加密中途抛错（库已改为明文，退不回旧密钥），改为把禁用做完:', reason)
      try {
        // 抛在 `close`/`init`/`open`/config 哪一步都可能：这三步自身幂等（open 已开就 no-op），
        // 所以补齐直接重放一遍，不判断"上一步做到哪"
        masterKeyManager.init('none')
        dbService.open()
        commitDisabledConfig()
      } catch (e2) {
        log.error('补齐无密会话与加密标记也未成功:', errMsg(e2))
        return { ok: false, error: '禁用加密没有一次做完：库已改为不加密，但这次没能把连接与加密标记写齐。请重启应用；若启动时仍要求输入主密码且解不开，请用备份恢复。' }
      }
      log.info('已禁用加密（中途抛错后补齐）')
    }
    // ⚠️ key 已切为 fixed：把旧钥下读到的那份明文在新密钥下重新落盘
    // 体检第四批 F3：检查 restoreWebDAVAfterRekey 返回值，失败则标记 undecryptable
    if (webdavTicket.cfg && !restoreWebDAVAfterRekey(webdavTicket)) {
      log.warn('WebDAV 备份口令重加密回写失败，将计入 undecryptable')
      webdavTicket.undecryptable = true
    }
    // §381：解不开那一档不进回写＝本次没被重写；留痕＋随这一发的 count 上屏（§385 起三发都带）
    if (webdavTicket.undecryptable) log.warn('WebDAV 备份口令用旧字段密钥解不开，本次轮换未重写（需用户在设置页重填）')
    restoreFieldCredentials(fieldSnapshot)
    // 已无主密码，恢复密钥失去意义（也避免残留包指向旧 masterKey）
    recoveryKeyManager.disableRecovery()
    // SEC-1 留痕：说明这些凭据现在靠什么保护（只记计数，不记值）
    securityEventRepo.append({
      kind: 'encryption_disabled',
      message:
        inventory.total > 0
          ? `禁用加密：${inventory.total} 项已加密字段凭据改用源码公开常量派生的固定密钥混淆（不再受主密码保护）`
          : '禁用加密：当时没有已加密字段凭据，无凭据被降级',
      detail: { ...inventory }
    })
    return {
      ok: true,
      // §385：「已禁用」不许盖住「有 N 项凭据没能跟着换钥」——同 §375 口径（缺失按 0 算，别当崩）
      undecryptableCount: (fieldSnapshot.undecryptable?.length ?? 0) + (webdavTicket.undecryptable ? 1 : 0)
    }
  }, argsSchema(masterPasswordSchema))
  safeHandle(IPC.ENCRYPTION_ENABLE, async (_e, password: string) => {
    // 设置页启用加密（DB 当前是明文打开状态）
    if (masterKeyManager.isDbEncrypted()) {
      return { ok: false, error: '已经加密' }
    }
    // 先清点：此刻的凭据还在固定密钥下，换钥后会被主密钥重写——审计要说明「重写了多少项」
    const inventory = countStoredCredentials()
    // ⚠️ key 还没切换（当前是 fixed key）：先在旧钥下读一次（§385 起五处轮换点共用同一对出口）
    const { captureWebDAVForRekey, restoreWebDAVAfterRekey } = await import('../../backup/backup-service')
    const webdavTicket = captureWebDAVForRekey()
    const fieldSnapshot = exportFieldCredentials()

    // 启用加密＝新设主密码：内存派生 → enableEncryption 成功 → 才写 salt/档位/模式/标记。
    // 反过来做会留下「config 说需要密码、库却还是明文」的状态：boot 会走 unlock 分支
    // （has_master_password 已为真），逐档派生都打不开明文库，只能报「数据库已损坏」。
    const prepared = prepareNewMasterKey(password)
    try {
      dbService.enableEncryption(prepared.key)
    } catch (e) {
      log.error('启用加密未成功，已退回无密码会话（未写入 salt/档位/模式/标记）:', errMsg(e))
      dbService.close()
      masterKeyManager.init('none')
      dbService.open()
      return { ok: false, error: '启用加密未完成：盐值与加密标记均未写入配置，请重试；若库此后打不开，请用备份恢复' }
    }
    commitNewMasterKeyState(prepared)
    appConfigRepo.setEncryptionMode('db')
    appConfigRepo.setHasMasterPassword(true)
    // 防御：清掉历史残留恢复包（其包裹的是过去的 masterKey，对新库无效且会误导）
    recoveryKeyManager.disableRecovery()
    log.info('已启用加密')

    // ⚠️ key 已切为 master：把旧钥下读到的那份明文在新密钥下重新落盘
    // 体检第四批 F3：检查 restoreWebDAVAfterRekey 返回值，失败则标记 undecryptable
    if (webdavTicket.cfg && !restoreWebDAVAfterRekey(webdavTicket)) {
      log.warn('WebDAV 备份口令重加密回写失败，将计入 undecryptable')
      webdavTicket.undecryptable = true
    }
    // §381：解不开那一档不进回写＝本次没被重写；留痕＋随这一发的 count 上屏（§385 起三发都带）
    if (webdavTicket.undecryptable) log.warn('WebDAV 备份口令用旧字段密钥解不开，本次轮换未重写（需用户在设置页重填）')
    restoreFieldCredentials(fieldSnapshot)
    // SEC-1 留痕：与禁用反向——说明凭据已从固定密钥改由主密码派生密钥保护
    securityEventRepo.append({
      kind: 'encryption_enabled',
      message: `启用加密：${inventory.total} 项字段凭据已用主密码派生密钥重写`,
      detail: { ...inventory }
    })
    return {
      ok: true,
      // §385：「已启用加密」同样不许盖住「有 N 项凭据没能跟着换钥」
      undecryptableCount: (fieldSnapshot.undecryptable?.length ?? 0) + (webdavTicket.undecryptable ? 1 : 0)
    }
  }, argsSchema(newMasterPasswordSchema))

  safeHandle(IPC.ENCRYPTION_SET_CREDENTIAL_PROTECTION, async (_e, value: CredentialProtection) => {
    // U-01：仅在明文 DB（无主密码）下切换字段保护方式；db 模式的字段密钥归主密码派生，
    // 不在向导里偷偷改，避免两套语义混在一起。
    if (value !== 'keychain' && value !== 'unprotected') {
      return { ok: false, error: '不支持的凭据保护方式' }
    }
    if (masterKeyManager.isDbEncrypted()) {
      return { ok: false, error: '当前已启用主密码，无需再切换凭据保护方式' }
    }
    const from: CredentialProtection = masterKeyManager.hasKeychainKey() ? 'keychain' : appConfigRepo.getCredentialProtection()
    if (from === value) return { ok: true, undecryptableCount: 0 }
    if (value === 'keychain' && !isOsKeychainAvailable()) {
      return { ok: false, error: '当前系统不支持钥匙串保护' }
    }

    const inventory = countStoredCredentials()
    const { captureWebDAVForRekey, restoreWebDAVAfterRekey } = await import('../../backup/backup-service')
    const webdavTicket = captureWebDAVForRekey()
    const fieldSnapshot = exportFieldCredentials()

    try {
      if (value === 'keychain') {
        const key = newFieldKey()
        appConfigRepo.setCredentialFieldKeySealed(sealFieldKey(key))
        appConfigRepo.setCredentialProtection('keychain')
        masterKeyManager.setKeychainKey(key)
      } else {
        masterKeyManager.clearKeychainKey()
        appConfigRepo.setCredentialFieldKeySealed(null)
        appConfigRepo.setCredentialProtection('unprotected')
      }
    } catch (e) {
      // 任何一步没走完都退回原方式：字段快照还没在新密钥下落盘，旧字段密钥仍可用。
      masterKeyManager.clearKeychainKey()
      appConfigRepo.setCredentialFieldKeySealed(null)
      appConfigRepo.setCredentialProtection('unprotected')
      return { ok: false, error: `切换凭据保护方式失败: ${errMsg(e)}` }
    }

    // 体检第四批 F3：检查 restoreWebDAVAfterRekey 返回值，失败则标记 undecryptable
    if (webdavTicket.cfg && !restoreWebDAVAfterRekey(webdavTicket)) {
      log.warn('WebDAV 备份口令重加密回写失败，将计入 undecryptable')
      webdavTicket.undecryptable = true
    }
    if (webdavTicket.undecryptable) log.warn('WebDAV 备份口令用旧字段密钥解不开，本次保护方式切换未重写（需用户在设置页重填）')
    restoreFieldCredentials(fieldSnapshot)
    securityEventRepo.append({
      kind: 'credential_protection_changed',
      message: `字段凭据保护方式：${from} → ${value}（${inventory.total} 项已重写）`,
      detail: { ...inventory, from, to: value }
    })
    return {
      ok: true,
      undecryptableCount: (fieldSnapshot.undecryptable?.length ?? 0) + (webdavTicket.undecryptable ? 1 : 0)
    }
  })

  // ---------- 恢复密钥 ----------
  // 这一发回来的是"状态"而不是一个布尔：包在不在 ＋ 它是不是从一份解析不出来的 config.json 里
  // 按字段取回的（§369）。后者必须能让界面说话——"已设置"这三个字不足以说明它刚经历过一次损坏。
  safeHandle(IPC.ENCRYPTION_HAS_RECOVERY, () => recoveryKeyManager.recoveryStatus())

  safeHandle(IPC.ENCRYPTION_GENERATE_RECOVERY, () => {
    // 仅 db 模式且已解锁：需要当前 masterKey 才能包裹
    const masterKey = masterKeyManager.getDbKey()
    if (!masterKeyManager.isDbEncrypted() || !masterKey) {
      return { ok: false as const, error: '请先设置主密码并保持解锁状态' }
    }
    const code = recoveryKeyManager.enableRecovery(masterKey)
    return { ok: true as const, code }
  })

  safeHandle(IPC.ENCRYPTION_DISABLE_RECOVERY, () => {
    recoveryKeyManager.disableRecovery()
    return { ok: true }
  })

  // 忘记密码：恢复码还原 masterKey → 打开 DB → rekey 为新密码。
  // 成功后 DB 保持打开、manager 持有新 key；渲染端随后调用 unlockEncryption(newPassword)
  // 完成 boot 协调器提交或运行时关解锁窗 + lockService.unlock()。
  safeHandle(
    IPC.ENCRYPTION_RECOVER,
    async (_e, payload: { code: string; newPassword: string } | undefined) => {
      // 主进程限流：恢复码同样是秘密，锁定中拒绝尝试
      const gate = authRateLimiter.check(AUTH_BUCKET.RECOVER)
      if (!gate.allowed) {
        return {
          ok: false as const,
          error: '尝试过于频繁，请稍后再试',
          locked: true,
          retryAfterMs: gate.retryAfterMs,
          attempts: gate.attempts
        }
      }
      const code = payload?.code?.trim() ?? ''
      const newPassword = payload?.newPassword ?? ''
      if (!code) return { ok: false, error: '请输入恢复密钥' }
      // 新密码长度不在这里判：recoverPayloadSchema.newPassword 走 newMasterPasswordSchema（下限 10），
      // 此处再写一个数字就会出现「schema 10 位、文案 6 位」这种自相矛盾的漏网检查

      if (masterKeyManager.getMode() !== 'db') {
        return { ok: false, error: '当前未启用主密码，无需恢复' }
      }

      // 1) 恢复码 → 旧 masterKey（GCM 校验失败即报错，不会动 DB）
      let rawKey: Buffer
      try {
        rawKey = recoveryKeyManager.recoverMasterKey(code)
      } catch (e) {
        const v = authRateLimiter.fail(AUTH_BUCKET.RECOVER)
        return {
          ok: false as const,
          error: errMsg(e),
          locked: v.retryAfterMs > 0,
          retryAfterMs: v.retryAfterMs,
          attempts: v.attempts
        }
      }

      // 2) 用旧 key 打开 DB 并验证
      dbService.close()
      masterKeyManager.setRawKey(rawKey)
      try {
        dbService.open(rawKey)
        dbService.getHandle().prepare('SELECT 1').get()
      } catch {
        masterKeyManager.clear()
        dbService.close()
        const v = authRateLimiter.fail(AUTH_BUCKET.RECOVER)
        return {
          ok: false as const,
          error: '恢复密钥与当前数据库不匹配',
          locked: v.retryAfterMs > 0,
          retryAfterMs: v.retryAfterMs,
          attempts: v.attempts
        }
      }

      // 3) 旧 key 下导出全部需重加密的凭据（WebDAV 密码 + 字段级凭据）
      // §385 起五处轮换点共用同一对出口（解不开的那一份不进回写，§381）
      const { captureWebDAVForRekey, restoreWebDAVAfterRekey } = await import('../../backup/backup-service')
      const webdavTicket = captureWebDAVForRekey()
      const fieldSnapshot = exportFieldCredentials()

      // 2.5) 记下旧 config 状态：改密/禁用都有「rekey 后失败就退回旧钥」的补偿，
      // 恢复码这条以前没有——rekey 成功但 close/open 或写盐失败时，库已是新钥、config 还是旧盐，
      // 重启后新旧密码都解不开。这里先把可回退的原材料留好。
      const previousSalt = appConfigRepo.getMasterPasswordSalt()
      const previousKdf = appConfigRepo.getKdfParams()
      const previousRecoveryBlob = appConfigRepo.getRecoveryBlob()
      let rekeyedToNew = false
      let committedNewState = false
      let configCommitAttempted = false
      let newKey: Buffer | null = null

      // 4) rekey 为新密码：内存派生 → 库操作成功后才落盘 salt/档位（理由同改密路径）
      try {
        dbService.getHandle().pragma('journal_mode = DELETE')
        const prepared = prepareNewMasterKey(newPassword)
        newKey = prepared.key
        const hex = newKey.toString('hex')
        dbService.getHandle().pragma(`rekey = "x'${hex}'"`)
        rekeyedToNew = true // ← 越过这里库已是新钥；后续失败必须退回 rawKey
        dbService.close()
        dbService.open(newKey)
        dbService.getHandle().pragma('journal_mode = WAL')
        configCommitAttempted = true
        commitNewMasterKeyState(prepared)
        committedNewState = true

        // 5) 新 key 下重加密凭据
        // 体检第四批 F3：检查 restoreWebDAVAfterRekey 返回值，失败则标记 undecryptable
        if (webdavTicket.cfg && !restoreWebDAVAfterRekey(webdavTicket)) {
          log.warn('WebDAV 备份口令重加密回写失败，将计入 undecryptable')
          webdavTicket.undecryptable = true
        }
        // §381：解不开那一档不进回写＝本次没被重写；留痕＋随这一发的 count 上屏（§385 起三发都带）
        if (webdavTicket.undecryptable) log.warn('WebDAV 备份口令用旧字段密钥解不开，本次轮换未重写（需用户在设置页重填）')
        restoreFieldCredentials(fieldSnapshot)

        // 6) 旧恢复码包裹的是旧 masterKey → 生成新恢复码，要求用户重新保存
        const newRecoveryCode = recoveryKeyManager.enableRecovery(newKey)
        // 密码已变更：解锁/恢复两桶失败计数全部作废
        authRateLimiter.reset(AUTH_BUCKET.RECOVER)
        authRateLimiter.reset(AUTH_BUCKET.UNLOCK)
        log.info('恢复密钥重置密码成功')
        return {
          ok: true as const,
          recoveryCode: newRecoveryCode,
          undecryptableCount: (fieldSnapshot.undecryptable?.length ?? 0) + (webdavTicket.undecryptable ? 1 : 0)
        }
      } catch (e) {
        const reason = errMsg(e)
        log.error('恢复后 rekey 失败:', reason)
        if (rekeyedToNew && !committedNewState) {
          // 库已换成新钥但新 salt/档位还没提交成功：把库退回收复码里的旧钥，
          // 同时把 config 恢复成旧 salt/档位；做不完就明说要用备份，绝不假装成功。
          try {
            if (!dbService.isOpen() && newKey) dbService.open(newKey)
            dbService.getHandle().pragma('journal_mode = DELETE')
            const oldHex = rawKey.toString('hex')
            dbService.getHandle().pragma(`rekey = "x'${oldHex}'"`)
            dbService.close()
            masterKeyManager.setRawKey(rawKey)
            dbService.open(rawKey)
            dbService.getHandle().pragma('journal_mode = WAL')
            // 只有配置提交真的开始过才需要回写旧盐/档位；close/open 那几步失败时配置一个字节没动，
            // 再去写一遍反而会把「本来完好的 config.json 写失败」误报成回滚失败。
            if (configCommitAttempted) {
              if (previousSalt) appConfigRepo.setMasterPasswordSalt(previousSalt)
              appConfigRepo.setKdfParams(previousKdf)
            }
            log.error(`恢复后 rekey 失败，已回滚到旧密码${configCommitAttempted ? '与旧盐' : '（配置未提交）'}:`, reason)
            return { ok: false, error: `重置失败：已回滚到原密码状态，请重试；${reason}` }
          } catch (e2) {
            log.error('恢复后 rekey 的回滚也未成功:', errMsg(e2))
            return { ok: false, error: `重置失败：库可能处于旧密码与新密码之间，请用备份恢复；${reason}` }
          }
        }
        // 已 commit 后尾段（凭据/恢复码）才失败：不能直接退 config，先把凭据按旧钥写回再退库，
        // 否则部分凭据会 fail-closed 成空串。补偿失败就明说要用备份，绝不假装成功。
        if (rekeyedToNew && committedNewState && newKey) {
          if (compensateCommittedKeyRotation(
            rawKey, newKey, previousSalt, previousKdf, previousRecoveryBlob,
            webdavTicket, fieldSnapshot, restoreWebDAVAfterRekey
          )) {
            return { ok: false, error: `重置失败：已回滚到原密码状态，请重试；${reason}` }
          }
          return { ok: false, error: `重置失败：部分凭据/恢复码可能处于新旧密钥之间，请用备份恢复；${reason}` }
        }
        return { ok: false, error: `重置失败：${reason}` }
      }
    },
    argsSchema(recoverPayloadSchema)
  )

  // 恢复码另存为文本文件（设置页与重置成功页共用）
  safeHandle(IPC.ENCRYPTION_SAVE_RECOVERY_FILE, async (e, code: string) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined
    const content =
      '墨匣 恢复密钥\n' +
      '==============================\n' +
      '忘记主密码时，凭此码在解锁页重置密码。\n' +
      '请妥善保管（建议离线保存），任何人拿到它都可以重置你的密码。\n\n' +
      `${code}\n`
    const { canceled, filePath } = await dialog.showSaveDialog(win!, {
      defaultPath: '墨匣-恢复密钥.txt',
      filters: [{ name: '文本文件', extensions: ['txt'] }]
    })
    if (canceled || !filePath) return { ok: true as const, canceled: true }
    // 弹原生对话框期间可能触发自动超时锁屏，锁态下不得继续写明文恢复密钥
    if (lockService.getStatus().state === 'locked') {
      return { ok: false as const, error: '应用已锁定，请解锁后重试' }
    }
    // 恢复密钥是"丢了就完蛋"的文件：原子写 + 0600，失败不许留半份
    writeFileAtomicSync(filePath, content, { mode: 0o600 })
    return { ok: true as const, path: filePath }
  }, argsSchema(recoveryCodeSchema))

  // ---------- 剪贴板守卫 ----------
  // 复制敏感内容（恢复码等）：TTL 到期自动清除；锁屏/应用隐藏时立即清除
  safeHandle(IPC.CLIPBOARD_COPY_SENSITIVE, (_e, text: string, ttlMs?: number) => {
    if (typeof text !== 'string' || !text) return { ok: false, error: '无效内容' }
    clipboardGuard.copySensitive(text, typeof ttlMs === 'number' ? ttlMs : undefined)
    return { ok: true }
  }, argsSchema(z.string(), z.number().optional()))
}

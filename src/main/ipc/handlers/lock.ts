// 隐私锁 IPC：状态 / 锁定 / 解锁（db 模式下走重开探针验密）/ 自动超时 / 活跃标记
import { IPC } from '../../../shared/types'
import { lockService } from '../../lock/lock'
import { masterKeyManager } from '../../crypto/master-key'
import { verifyAndOpenMasterKey } from '../../crypto/master-password'
import { clipboardGuard } from '../../crypto/clipboard-guard'
import { dbService } from '../../db/database'
import { appConfigRepo } from '../../db/repositories/app-config.repo'
import { broadcast } from '../broadcast'
import { safeHandle, argsSchema, z } from '../safe-handle'
import { masterPasswordSchema } from '../../../shared/schemas/encryption'
import { authRateLimiter, AUTH_BUCKET } from '../../crypto/auth-ratelimit'
import { indexQueue } from '../../knowledge/index-queue'
import { closeUnlockWindow } from '../../windows/unlock-window'

export function registerLockHandlers(): void {
  safeHandle(IPC.LOCK_GET_STATUS, () => lockService.getStatus())
  safeHandle(IPC.LOCK_LOCK, () => {
    lockService.lock('manual')
    return { ok: true }
  })
  safeHandle(IPC.LOCK_UNLOCK, (_e, password?: string) => {
    // db 模式锁定时密钥已被清除、库已被关闭（见 index.ts 锁订阅），
    // 内存比对不可用，只能用「重新派生 + 重开探针」验证密码。
    // 该探针就是主密码校验点，必须与 ENCRYPTION_UNLOCK 共用限流桶（SEC-10）：
    // 本通道在锁网关白名单内，没有限流就等于在锁屏界面上提供无限次离线试密码。
    if (masterKeyManager.getMode() === 'db') {
      const bucket = AUTH_BUCKET.UNLOCK
      const gate = authRateLimiter.check(bucket)
      if (!gate.allowed) {
        return {
          ok: false as const,
          error: '尝试过于频繁，请稍后再试',
          locked: true,
          retryAfterMs: gate.retryAfterMs,
          attempts: gate.attempts
        }
      }
      if (!password) {
        const v = authRateLimiter.fail(bucket)
        return {
          ok: false as const,
          error: '密码错误',
          locked: v.retryAfterMs > 0,
          retryAfterMs: v.retryAfterMs,
          attempts: v.attempts
        }
      }
      try {
        // 逐档派生 + 真正开库探测（档位记录缺失时自动回退试档）
        if (!verifyAndOpenMasterKey(password)) throw new Error('密码错误')
      } catch {
        masterKeyManager.clear()
        dbService.close()
        const v = authRateLimiter.fail(bucket)
        return {
          ok: false as const,
          error: '密码错误',
          locked: v.retryAfterMs > 0,
          retryAfterMs: v.retryAfterMs,
          attempts: v.attempts
        }
      }
      authRateLimiter.reset(bucket)
    }
    lockService.unlock()
    // 运行时加密锁经 LOCK_UNLOCK 解锁时也要关掉置顶解锁窗，否则一直遮挡主窗口
    closeUnlockWindow()
    // 锁屏时 indexQueue 已暂停并暂存未执行任务；解锁成功才会恢复，避免在库关闭期间复活后台索引
    indexQueue.resume()
    return { ok: true }
  }, argsSchema(masterPasswordSchema.optional()))
  safeHandle(IPC.LOCK_SET_AUTO_TIMEOUT, (_e, timeoutMs: number) => {
    // §228：这一发过去**只改内存、从不落库**（appConfigRepo.setAutoLockTimeout 一直零调用点），
    // 于是设了 5 分钟、重启后回到「永不」。顺序是先落库再改内存：反过来会造出"内存已改、盘上没改"
    // 的那一半——正是这次要修的 bug 的新版本。写失败（这条通道在锁屏白名单里，db 模式锁屏时库是关着的）
    // 就抛，交给 safeHandle 转成 {ok:false}，由界面说失败并回滚那颗下拉。
    appConfigRepo.setAutoLockTimeout(timeoutMs)
    lockService.setAutoTimeout(timeoutMs)
    return { ok: true }
  }, argsSchema(z.number().int().nonnegative()))
  safeHandle(IPC.LOCK_MARK_ACTIVE, () => {
    lockService.markActive()
    return { ok: true }
  })
  // 锁屏状态变化 → 广播；锁屏/应用隐藏时立即清除剪贴板中的敏感内容
  lockService.onStateChange((evt) => {
    if (evt.state === 'locked') clipboardGuard.purge()
    broadcast(IPC.LOCK_STATE_EVENT, evt)
  })
}

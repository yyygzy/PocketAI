// 定时提醒调度器：30s tick 扫描到期提醒，到点系统通知 + 广播渲染端
// 循环提醒到点先 scheduleNext 重排为下次 pending（不新建记录），一次性提醒才 markFired
// 锁屏期间整轮暂缓（判据见 notify/lock-quiet.ts）：不弹通知也不改状态，解锁后下个 tick 补发
// 不复用 task-scheduler（10 分钟周期 tick）——提醒需要分钟级精度
import { Notification } from 'electron'
import { IPC } from '../../shared/types'
import type { ReminderFiredPayload, ReminderRecord } from '../../shared/types'
import { reminderRepo, computeNextFireAt } from '../db/repositories/reminder.repo'
import { shouldSuppressNotification } from '../notify/lock-quiet'
import { broadcast } from '../ipc/broadcast'
import { createLogger } from '../logger'

const log = createLogger('reminder')

const TICK_MS = 30_000

let timer: NodeJS.Timeout | null = null

/** 触发一条到期提醒：系统通知 + 广播；循环提醒 scheduleNext 重排，一次性提醒 markFired */
function fireOne(r: ReminderRecord): void {
  try {
    // 先认领（带 pending 条件写库）再通知：通知一旦 show 出去不可撤销，
    // 旧写法先弹后写库，写库失败时记录仍 pending ⇒ 下个 30s tick 再弹一条，用户被反复骚扰。
    const claimed = r.repeatRule
      ? (() => {
          const nextFireAt = computeNextFireAt(r.fireAt, r.repeatRule!, Date.now())
          // 传快照旧 fire_at 做 CAS：期间被取消/改期 ⇒ false，跳过通知（不复活、不覆盖新时间）
          const ok = reminderRepo.scheduleNext(r.id, r.fireAt, nextFireAt, r.repeatRule!)
          if (ok) log.info(`循环提醒已重排: ${r.id}，下次 ${new Date(nextFireAt).toLocaleString()}`)
          return ok
        })()
      : (() => {
          const ok = reminderRepo.markFired(r.id)
          if (ok) log.info(`提醒已触发: ${r.id}`)
          return ok
        })()
    if (!claimed) {
      log.debug(`提醒已被别的 tick 认领或状态已变，跳过重复通知: ${r.id}`)
      return
    }
    if (Notification.isSupported()) {
      new Notification({ title: 'PocketAI 提醒', body: r.text }).show()
    }
    const payload: ReminderFiredPayload = { id: r.id, text: r.text, fireAt: r.fireAt }
    broadcast(IPC.REMINDER_FIRED, payload)
  } catch (e) {
    log.warn(`提醒触发失败: ${r.id}`, e)
  }
}

function tick(): void {
  let due
  try {
    // 终态历史 30 天 TTL：应用开着时随 30s tick 真删，不另起一套定时器
    reminderRepo.purgeExpiredHistory(Date.now())
    due = reminderRepo.listDue(Date.now())
  } catch (e) {
    // DB 关闭（隐私锁 db 模式锁屏时关库）：本轮跳过，解锁后下个 tick 会补触发
    log.debug('扫描到期提醒失败（可能已锁屏）', e)
    return
  }
  if (due.length === 0) return
  // 锁屏时整轮暂缓：记录仍是 pending，解锁后的下一个 tick 照常补发（不弹通知、也不标 fired）。
  // db 模式本来就撞在上面的"库关着"，这一条挡的是另外两种模式——库开着、通知却会写在锁屏上。
  if (shouldSuppressNotification()) {
    log.info(`锁屏期间暂缓 ${due.length} 条提醒（解锁后补发）`)
    return
  }
  for (const r of due) fireOne(r)
}

/** 启动恢复：已过期 pending 标 missed 并汇总广播一条（不逐个弹通知防轰炸）；
 *  循环提醒过期不自动重排（让用户从历史 tab「重新安排」手动选择恢复） */
function recoverMissed(): void {
  let expired
  try {
    expired = reminderRepo.listDue(Date.now())
  } catch (e) {
    log.warn('启动恢复扫描失败', e)
    return
  }
  if (expired.length === 0) return
  for (const r of expired) {
    try {
      reminderRepo.markMissed(r.id)
    } catch (e) {
      log.warn(`标记 missed 失败: ${r.id}`, e)
    }
  }
  const payload: ReminderFiredPayload = { missed: expired.length }
  broadcast(IPC.REMINDER_FIRED, payload)
  log.info(`启动恢复：${expired.length} 条过期提醒已标记 missed`)
}

export function initReminderScheduler(): void {
  if (timer) return
  recoverMissed()
  timer = setInterval(tick, TICK_MS)
  log.info('定时提醒调度器已启动（30s tick）')
}

/** 测试与退出清理用 */
export function stopReminderScheduler(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

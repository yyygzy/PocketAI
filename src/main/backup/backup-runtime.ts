// 备份运行时协调：快照互斥 + 在途计数
//
// 两类并发此前会互相踩踏：
//  1. 手动上传/增量上传是独立 IPC，不受 backup-scheduler 的 running 标志保护；
//     两个备份同时 checkpoint/切 journal_mode，A 恢复 WAL 后 B 的副本会漏掉新提交。
//  2. 退出清理链只有 10s，WebDAV PUT 可达 10min，硬退会留下同名半份远端备份。
// 这里用一条进程级 Promise 链串行化「checkpoint → 复制 → 恢复模式」全过程，
// 并维护在途计数，退出前可有限等待在途备份收尾。

let snapshotTail: Promise<void> = Promise.resolve()

async function withSnapshotLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = snapshotTail
  let release!: () => void
  snapshotTail = new Promise<void>((resolve) => { release = resolve })
  await prev
  try {
    return await fn()
  } finally {
    release()
  }
}

let activeBackups = 0
const idleWaiters = new Set<() => void>()

function endBackup(): void {
  activeBackups = Math.max(0, activeBackups - 1)
  if (activeBackups > 0) return
  for (const wake of [...idleWaiters]) wake()
  idleWaiters.clear()
}

export function isBackupActive(): boolean {
  return activeBackups > 0
}

/** Node 定时器延迟上限（32 位有符号毫秒）；超过会被静默改成 1ms */
const MAX_TIMER_MS = 2_147_483_647

/** 等待在途备份结束；超时返回 false，调用方不得据此认为备份已成功落盘。 */
export function waitForBackupIdle(timeoutMs = 5_000): Promise<boolean> {
  if (activeBackups === 0) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      idleWaiters.delete(wake)
      resolve(ok)
    }
    const wake = () => finish(true)
    // 不夹到 32 位上限的话，Infinity / >24.8 天会被 Node 变成 1ms，退出等待立刻误报超时
    const delay = Math.min(Math.max(0, timeoutMs), MAX_TIMER_MS)
    const timer = setTimeout(() => finish(false), delay)
    idleWaiters.add(wake)
  })
}

/** 所有备份公开入口共用：既串行化快照，又登记在途状态。 */
export function withBackupRuntime<T>(fn: () => Promise<T>): Promise<T> {
  activeBackups += 1
  return withSnapshotLock(fn).finally(endBackup)
}

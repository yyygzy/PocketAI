// 退出管理器：集中处理退出流程，避免 tray ↔ index 循环依赖
import { app } from 'electron'
import { mcpManager } from './mcp/manager'
import { ollamaRuntime } from './ollama/ollama-runtime'
import { stopBackupScheduler } from './backup/backup-scheduler'
import { waitForBackupIdle } from './backup/backup-runtime'
import { stopTaskScheduler } from './backup/task-scheduler'
import { updateManager } from './update-manager'
import { stopReminderScheduler } from './reminder/scheduler'
import { killAllTerminals } from './terminal/terminal-service'
import { killInFlightShellJobs } from './tools/shell-tools'
import { channelService } from './channels/channel-service'
import { cleanupDragTempDir } from './export/drag-temp'
import { dbService } from './db/database'
import { indexQueue } from './knowledge/index-queue'
import { createLogger } from './logger'

const log = createLogger('quit')

/** 退出流程中：防止 close 事件重复弹窗，也让 tray 退出菜单跳过弹窗 */
let quitting = false
export function isQuitting(): boolean { return quitting }

/** 托盘/菜单触发退出：设标志跳过弹窗，走 before-quit 清理链 */
export function requestQuit(): void {
  quitting = true
  app.quit()
}

/** 主窗口 close 确认后触发 */
export function beginQuit(): void {
  quitting = true
  app.quit()
}

/**
 * 异步清理链（before-quit 调用）。
 * 按顺序停止所有子进程，确保 app.exit() 之前真正执行完毕。
 * 顺序：abortPull → await mcpManager.stopAll → ollamaRuntime.cleanup → 撤更新器延迟检查
 *      → 三个 scheduler（backup/task/reminder）→ killAllTerminals ＋ 在途 shell 子进程 → db
 */
// V4-Iter-197：`quiting` 表示「别再弹确认框」，它不等于「清理链跑过了」。两个含义共用一个标志
// 的后果是：托盘退出与关窗确认这两条路径在 before-quit 第一行就被挡回，唯一 await
// mcpManager.stopAll() 的那一步根本不跑 ⇒ MCP stdio 子进程成孤儿。下面这对标志把两件事分开。
let chainDone = false
/** 首次调用创建的整条竞速 Promise；并发退出必须 await 同一条，不能合成 timeout 提前放行 */
let chainPromise: Promise<'done' | 'timeout'> | undefined

/** 清理链是否已经结束（跑完或超时放行）——before-quit 只该用这个判断要不要放行真正退出 */
export function isCleanupDone(): boolean {
  return chainDone
}

/**
 * 幂等地跑一次清理链，并给它一个总时限：链里任何一步挂住（最典型是 stopAll 等子进程应答）
 * 都不能把退出流程永久钉住——那比不清理更糟（用户只会看到「点了退出没反应」）。
 */
export function runCleanupOnce(timeoutMs = 10_000): Promise<'done' | 'timeout'> {
  if (chainPromise) return chainPromise
  chainPromise = (async () => {
    const chain = runCleanupChain().then(
      () => 'done' as const,
      (err) => {
        log.warn('清理链异常（按完成处理，不阻塞退出）:', err)
        return 'done' as const
      }
    ).finally(() => {
      chainDone = true
    })
    let timer: NodeJS.Timeout | undefined
    const guard = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
    })
    const raced = await Promise.race([chain, guard])
    if (timer) clearTimeout(timer)
    if (raced === 'timeout') log.warn(`清理链超过 ${timeoutMs}ms 未完成，按超时放行退出`)
    return raced
  })()
  return chainPromise
}

export async function runCleanupChain(): Promise<void> {
  log.info('before-quit → 异步清理链开始')
  try {
    // 1. 中止正在进行的模型下载（HTTP 长连接必须先断）
    ollamaRuntime.abortPull()
  } catch { /* ignore */ }
  try {
    // 2. 停 MCP 服务器（shutdown → SIGTERM → 超时 SIGKILL）
    await mcpManager.stopAll()
  } catch (err) {
    log.warn('mcpManager.stopAll 异常:', err)
  }
  try {
    // 3. 停 Ollama serve（killTree 整树终止）——U-12 必须 await kill 完成再 proceed，
    //    否则 SQLite 关闭时 Ollama runner 进程可能还没被杀掉
    await ollamaRuntime.cleanup()
  } catch (err) {
    log.warn('ollamaRuntime.cleanup 异常:', err)
  }
  // 更新器那发启动延迟检查（V4-Iter-200）：清理链跑到一半时不该再发出网络检查
  try { updateManager.cancelStartupCheck() } catch { /* ignore */ }
  try { stopBackupScheduler() } catch { /* ignore */ }
  // 在途 WebDAV PUT 可能还在写远端：有限等待，别让进程硬退留下同名半份备份。
  try {
    if (!(await waitForBackupIdle(3000))) log.warn('退出链：在途备份超过 3s 未结束，继续硬退（远端可能有半份文件）')
  } catch (err) {
    log.warn('退出链等待备份异常:', err)
  }
  try { stopTaskScheduler() } catch { /* ignore */ }
  // 提醒调度器（V4-Iter-199）：30s tick 会读库，跟另外两个调度器一样停在 close 之前
  try { stopReminderScheduler() } catch { /* ignore */ }
  try { killAllTerminals() } catch { /* ignore */ }
  // 在途 shell_exec 的子进程（V4-Iter-202）：POSIX 那一支是 detached 进程组，主进程退出时 OS 不代收。
  // 计数只在真有事时出声，免得每次正常退出都刷一条
  try {
    const n = killInFlightShellJobs()
    if (n > 0) log.warn(`退出链：杀掉 ${n} 个在途 shell 子进程`)
  } catch { /* ignore */ }
  // 停所有渠道网关（V4-Iter-283）：Telegram/Discord/… 的 socket 与自动重连循环，
  // OS 硬关 socket 兜不住「已排队的 reconnect/重 identify」——停在 close 之前，
  // 也让 handleMessage 不再在库关掉后才回落到这条服务
  try { channelService.stopAll() } catch { /* ignore */ }
  // 导出拖拽的临时文件（V4-Iter-329）：pointerdown 就预写，用户没拖也留在 %TEMP%\pocketai-export，
  // 而惰性清理只挂在下一发 prepare 上 ⇒ 整段会话明文／长图可以活过整次运行。退出时全清一道。
  try {
    const n = cleanupDragTempDir(Date.now(), undefined, 0)
    if (n > 0) log.info(`退出链：清掉 ${n} 个导出拖拽临时文件`)
  } catch { /* ignore */ }
  try {
    await indexQueue.drain()
  } catch (err) {
    log.warn('indexQueue.drain 异常:', err)
  }
  try { dbService.close() } catch { /* ignore */ }
  log.info('清理链完成')
}

/** 兜底同步清理（will-quit 极端情况调用） */
export function runFallbackCleanup(): void {
  try { ollamaRuntime.abortPull() } catch { /* ignore */ }
  // U-12 fire-and-forget：will-quit 窗口短，能等就等几秒，不能就算了
  try { void ollamaRuntime.cleanup().catch(() => { /* ignore */ }) } catch { /* ignore */ }
  // 更新器那发启动延迟检查（V4-Iter-200）：清理链跑到一半时不该再发出网络检查
  try { updateManager.cancelStartupCheck() } catch { /* ignore */ }
  try { stopBackupScheduler() } catch { /* ignore */ }
  try { stopTaskScheduler() } catch { /* ignore */ }
  // 提醒调度器（V4-Iter-199）：30s tick 会读库，跟另外两个调度器一样停在 close 之前
  try { stopReminderScheduler() } catch { /* ignore */ }
  try { killAllTerminals() } catch { /* ignore */ }
  // 在途 shell_exec 的子进程（V4-Iter-202）：POSIX 那一支是 detached 进程组，主进程退出时 OS 不代收。
  // 计数只在真有事时出声，免得每次正常退出都刷一条
  try {
    const n = killInFlightShellJobs()
    if (n > 0) log.warn(`退出链：杀掉 ${n} 个在途 shell 子进程`)
  } catch { /* ignore */ }
  // 197：兜底路径也试一次停 MCP（fire-and-forget，进程可能马上就退了，但比不试好）
  try {
    void mcpManager.stopAll().catch(() => { /* ignore */ })
  } catch { /* ignore */ }
  // 停渠道网关（V4-Iter-283）：兜底路径同样试一次，别让 abort 不掉的自动重连留在退出半程
  try { channelService.stopAll() } catch { /* ignore */ }
  // 导出拖拽临时文件（V4-Iter-329）：兜底路径也要试一次，否则这步只在正常清理链里才有
  try { cleanupDragTempDir(Date.now(), undefined, 0) } catch { /* ignore */ }
  // 兜底路径是同步的，不能 await；至少先 stop 队列拒绝新任务并取消退避计时器
  try { indexQueue.pause() } catch { /* ignore */ }
  try { dbService.close() } catch { /* ignore */ }
}

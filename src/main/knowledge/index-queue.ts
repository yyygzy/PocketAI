// 索引任务队列：将文档入库/重建索引任务放入后台执行
// 避免大文档批量向量化阻塞 IPC 主线程
//
// PERF-09：容量上限 + 同 docId 去重 + 有界并发 + 失败指数退避 + app_config 进度上报。
// 说明：new IndexQueue() 的默认语义（严格 FIFO、失败立即收尾）保持兼容既有单测；
// 生产单例显式传 concurrency=3 / maxAttempts=3 走完整的限流与退避策略。
import { ingestionService, markDocumentFailure } from './ingestion'
import { createLogger } from '../logger'
import { errMsg } from '../error'
import { runInSlotKind } from '../providers/local-slot'

const log = createLogger('index-queue')

/** 与 ingestion.ts 共用的失败标记 Symbol（全局注册表取同一个 key，避免 mock 缺导出） */
const KB_INGEST_FAILED = Symbol.for('pocketai.kb.ingestFailed')

/** app_config 里的进度键（UI 可据此展示"排队/执行中/成功/失败"） */
export const INDEX_PROGRESS_KEY = 'kb.index_queue.progress'

export interface IndexTask {
  id: string
  kbId: string
  docId: string
  kind: 'file' | 'url' | 'text' | 'reindex'
  payload?: { text?: string; title?: string }
}

export interface IndexProgress {
  /** 尚未开始的任务数 */
  pending: number
  /** 正在执行的任务数 */
  active: number
  /** 本实例累计成功数 */
  succeeded: number
  /** 本实例累计最终失败数（重试耗尽） */
  failed: number
  /** 本实例累计重试次数 */
  retries: number
  updatedAt: number
}

export interface IndexQueueOptions {
  /** 同时执行的任务上限，1–4；默认 1（保持旧的严格 FIFO 语义） */
  concurrency?: number
  /** 每任务最大尝试次数（含首次），默认 1（不重试） */
  maxAttempts?: number
  /** 第一次重试的退避毫秒数，之后指数增长 */
  retryBaseDelayMs?: number
  /** 退避上限，默认 10s */
  retryMaxDelayMs?: number
  /** 等待队列容量上限，默认 500 */
  maxQueueSize?: number
  /** 进度上报器；默认无操作。生产单例写 app_config。 */
  progressReporter?: (progress: IndexProgress) => void | Promise<void>
}

/** 生产用进度上报：动态导入避免测试环境把 electron/app_config 整条链拉进来 */
export async function reportIndexProgressToAppConfig(progress: IndexProgress): Promise<void> {
  const { appConfigRepo } = await import('../db/repositories/app-config.repo')
  appConfigRepo.set(INDEX_PROGRESS_KEY, JSON.stringify(progress))
}

/**
 * 读队列进度：优先 app_config 里那份（进程重启后仍能读到上一轮的失败数），
 * 读不到/坏 JSON 时回退到进程内快照。只读，不触发任何队列动作。
 */
export async function readIndexProgress(): Promise<IndexProgress> {
  try {
    const { appConfigRepo } = await import('../db/repositories/app-config.repo')
    const raw = appConfigRepo.get(INDEX_PROGRESS_KEY)
    if (raw) {
      const p = JSON.parse(raw) as Partial<IndexProgress>
      if (
        typeof p.pending === 'number' &&
        typeof p.active === 'number' &&
        typeof p.succeeded === 'number' &&
        typeof p.failed === 'number'
      ) {
        return {
          pending: p.pending,
          active: p.active,
          succeeded: p.succeeded,
          failed: p.failed,
          retries: typeof p.retries === 'number' ? p.retries : 0,
          updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : Date.now()
        }
      }
    }
  } catch {
    // 库没开/配置读不出来：退回进程内快照，别让界面因一次读失败而消失
  }
  return indexQueue.getProgress()
}

interface QueueEntry {
  task: IndexTask
  attempts: number
  timer?: ReturnType<typeof setTimeout>
}

export class IndexQueue {
  private queue: QueueEntry[] = []
  private active = new Set<string>()
  /** docId 从入队到终态全程占位：排队中/执行中/退避中的同文档都只算一个任务 */
  private reservedTasks = new Map<string, IndexTask>()
  /** timer → entry：退避中的任务也要能被锁屏/退出时取消，否则计时器会在库关掉后复活 */
  private retryTimers = new Map<ReturnType<typeof setTimeout>, QueueEntry>()
  private listeners = new Set<(task: IndexTask) => void>()
  private idleWaiters: Array<() => void> = []
  /** 已发出的进度写：drain 必须等它们落地，不能让 app_config 写撞上 dbService.close() */
  private progressWrites = new Set<Promise<unknown>>()
  /** 暂停时摘下来的未执行任务：解锁后原样放回，不把"停队列"伪装成任务失败 */
  private pausedEntries: QueueEntry[] = []
  private stopping = false
  private succeeded = 0
  private failed = 0
  private retries = 0
  private lastReportAt = 0

  private readonly concurrency: number
  private readonly maxAttempts: number
  private readonly retryBaseDelayMs: number
  private readonly retryMaxDelayMs: number
  private readonly maxQueueSize: number
  private readonly progressReporter: IndexQueueOptions['progressReporter']

  constructor(options: IndexQueueOptions = {}) {
    this.concurrency = Math.max(1, Math.min(4, Math.floor(options.concurrency ?? 1)))
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 1))
    this.retryBaseDelayMs = Math.max(1, Math.floor(options.retryBaseDelayMs ?? 250))
    this.retryMaxDelayMs = Math.max(
      this.retryBaseDelayMs,
      Math.floor(options.retryMaxDelayMs ?? 10_000)
    )
    this.maxQueueSize = Math.max(1, Math.floor(options.maxQueueSize ?? 500))
    this.progressReporter = options.progressReporter
  }

  /** 入队一个索引任务，立即返回（不等待执行）。同 docId 重复入队返回原任务，不新增排队项。 */
  enqueue(task: Omit<IndexTask, 'id'>): IndexTask {
    const t0: IndexTask = { ...task, id: `${task.docId}-${Date.now()}` }
    if (this.stopping) {
      // 锁屏/退出已停队列：拒绝入队且不写库（此时库可能已经关了）
      log.warn(`索引队列已停止，拒绝入队: doc=${task.docId}`)
      return t0
    }
    const existing = this.reservedTasks.get(task.docId)
    if (existing) {
      log.info(`索引任务重复入队，合并: kb=${task.kbId} doc=${task.docId}`)
      return existing
    }
    if (this.queue.length >= this.maxQueueSize) {
      // 队列满时不静默扩张内存：显式标失败，让文档状态与"未排上"对齐
      const e = new Error(`索引队列已满（上限 ${this.maxQueueSize}）`)
      log.warn(`索引任务被拒绝: doc=${task.docId} ${e.message}`)
      try { markDocumentFailure(task.docId, e) } catch { /* ignore */ }
      return { ...task, id: `${task.docId}-${Date.now()}` }
    }

    const t: IndexTask = { ...task, id: `${task.docId}-${Date.now()}` }
    this.reservedTasks.set(t.docId, t)
    this.queue.push({ task: t, attempts: 0 })
    log.info(`索引任务入队: kb=${task.kbId} doc=${task.docId} kind=${task.kind}`)
    this.pump()
    this.reportProgress(true)
    return t
  }

  /** 订阅任务完成通知 */
  onTaskDone(fn: (task: IndexTask) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /**
   * 停队列（幂等）：拒绝新任务，暂存排队中与退避中的任务，但不碰库。
   * 在途任务无法硬中断，只能让它们跑完；drain() 负责等它们和进度写收尾。
   */
  pause(): void {
    if (this.stopping) return
    this.stopping = true
    for (const entry of this.queue.splice(0)) {
      this.pausedEntries.push(entry)
      this.reservedTasks.delete(entry.task.docId)
      log.info(`索引队列已停止，暂存排队任务: doc=${entry.task.docId}`)
    }
    for (const [timer, entry] of this.retryTimers) {
      clearTimeout(timer)
      entry.timer = undefined
      this.pausedEntries.push(entry)
      this.reservedTasks.delete(entry.task.docId)
      log.info(`索引队列已停止，取消退避重试: doc=${entry.task.docId}`)
    }
    this.retryTimers.clear()
    this.wakeIdleWaiters()
  }

  /** 解锁后恢复接收任务，并把暂停时暂存的任务放回队列（保留已用尝试次数） */
  resume(): void {
    if (!this.stopping) return
    this.stopping = false
    const restored = this.pausedEntries.splice(0)
    for (const entry of restored) {
      if (this.reservedTasks.has(entry.task.docId)) continue
      this.reservedTasks.set(entry.task.docId, entry.task)
      this.queue.push(entry)
      log.info(`索引队列恢复，重新入队: doc=${entry.task.docId}`)
    }
    this.pump()
    this.reportProgress(true)
    this.wakeIdleWaiters() // 让锁屏期间的 drain() 及时退出：库会重新可用，不必再等旧任务
  }

  /**
   * 停队列并等待在途任务与已发出的进度写全部结束。
   * 锁屏关库、退出清理链必须在 dbService.close() 之前 await 它。
   */
  async drain(): Promise<void> {
    this.pause()
    while (this.stopping && (!this.isIdle() || this.progressWrites.size > 0)) {
      await new Promise<void>((resolve) => this.idleWaiters.push(resolve))
    }
  }

  private wakeIdleWaiters(): void {
    for (const resolve of this.idleWaiters.splice(0)) resolve()
  }

  /** 队列是否还有待处理/正在处理/等待重试的任务 */
  isIdle(): boolean {
    return (
      this.queue.length === 0 &&
      this.active.size === 0 &&
      this.retryTimers.size === 0
    )
  }

  /** 当前等待队列长度（正在执行的任务不计入） */
  size(): number {
    return this.queue.length
  }

  /** 当前进度快照（与写入 app_config 的内容一致） */
  getProgress(): IndexProgress {
    return {
      pending: this.queue.length,
      active: this.active.size,
      succeeded: this.succeeded,
      failed: this.failed,
      retries: this.retries,
      updatedAt: Date.now()
    }
  }

  /** 把执行槽填满；新任务入队/任务结束/重试结束后都调一次 */
  private pump(): void {
    if (this.stopping) return
    while (this.active.size < this.concurrency && this.queue.length > 0) {
      const entry = this.queue.shift()!
      this.active.add(entry.task.id)
      void this.runEntry(entry)
    }
  }

  private async runEntry(entry: QueueEntry): Promise<void> {
    const task = entry.task
    entry.attempts++
    try {
      // 后台作用域一路透传到 provider 出口（V4-Iter-141）：索引的批量向量化/OCR 都算后台任务，
      // 由 local-slot 在前台在场时排队让路。不在这里问 isIdle——让路是槽位的职责。
      const doc = await runInSlotKind('background', async () => {
        if (task.kind === 'text') {
          return ingestionService.ingestText(
            task.kbId,
            task.docId,
            task.payload?.text ?? '',
            task.payload?.title ?? ''
          )
        }
        // file / url / reindex 统一走 ingestDocument
        return ingestionService.ingestDocument(task.kbId, task.docId)
      })
      // ingestion 内部把解析/向量化/存储异常吞掉，改为返回带失败标记的文档（旧索引保留时
      // status 仍是 ready）。这里必须还原成抛错，否则失败会被记成成功、也不会触发重试。
      if (
        doc &&
        ((doc as unknown as Record<symbol, unknown>)[KB_INGEST_FAILED] === true ||
          (doc as { status?: string }).status === 'error')
      ) {
        throw new Error((doc as { error?: string | null }).error || '文档入库失败')
      }
      this.finish(entry, null)
    } catch (e) {
      if (entry.attempts < this.maxAttempts && !this.stopping) {
        this.retries++
        const delay = Math.min(
          this.retryMaxDelayMs,
          this.retryBaseDelayMs * 2 ** (entry.attempts - 1)
        )
        log.warn(`索引任务第 ${entry.attempts} 次失败，${delay}ms 后重试: doc=${task.docId} ${errMsg(e)}`)
        // 退避期间不占执行槽，但 docId 仍被 reservedTasks 占住（同文档不会重复入队）
        this.active.delete(task.id)
        const timer = setTimeout(() => {
          this.retryTimers.delete(timer)
          entry.timer = undefined
          if (this.stopping) return
          this.active.add(task.id)
          void this.runEntry(entry)
        }, delay)
        entry.timer = timer
        this.retryTimers.set(timer, entry)
        this.pump()
        this.reportProgress()
      } else {
        this.finish(entry, e)
      }
    }
  }

  private finish(entry: QueueEntry, error: unknown): void {
    const task = entry.task
    this.active.delete(task.id)
    this.reservedTasks.delete(task.docId)
    if (error) {
      this.failed++
      // ingestion 内部已按真实旧块数收尾；这里兜事务开始前的失败（KB 配置缺失等），
      // 同一收尾口保证「旧索引仍在」不会被写成笼统的 error
      log.warn(`索引任务失败: doc=${task.docId} ${errMsg(error)}`)
      try { markDocumentFailure(task.docId, error) } catch { /* ignore */ }
    } else {
      this.succeeded++
    }
    for (const fn of this.listeners) {
      try { fn(task) } catch { /* ignore listener errors */ }
    }
    this.pump()
    this.reportProgress(true)
    this.wakeIdleWaiters()
  }

  /** 进度上报不阻断队列；高频入队按 250ms 节流，终态强制上报 */
  private reportProgress(force = false): void {
    if (!this.progressReporter || this.stopping) return
    const now = Date.now()
    if (!force && now - this.lastReportAt < 250) return
    this.lastReportAt = now
    try {
      const write = Promise.resolve(this.progressReporter(this.getProgress()))
        .catch(() => {
          /* 进度写入失败不影响索引 */
        })
        .finally(() => {
          this.progressWrites.delete(write)
          this.wakeIdleWaiters()
        })
      this.progressWrites.add(write)
    } catch { /* ignore reporter errors */ }
  }
}

/** 生产单例：有界并发 3、最多 3 次尝试、容量 500、进度落 app_config */
export const indexQueue = new IndexQueue({
  concurrency: 3,
  maxAttempts: 3,
  maxQueueSize: 500,
  progressReporter: reportIndexProgressToAppConfig
})

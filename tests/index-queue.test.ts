// index-queue 知识库索引任务队列测试
//
// 覆盖后台顺序执行队列的状态与分支：
// - enqueue 立即返回生成 id 的任务；process 单飞（running 期间不重复启动）
// - text 任务走 ingestText（payload 缺省补空串），file/url/reindex 统一走 ingestDocument
// - FIFO 顺序执行：上一任务完成前不启动下一任务
// - 失败不阻断：markDocumentFailure(docId, err) 收尾 + 后续任务继续；收尾函数自身抛错被吞
// - onTaskDone 成功/失败都通知、可退订、listener 抛错不影响其他监听者
//
// 策略：vi.hoisted 集中 mocks + vi.mock ingestion/logger；
// 通过导出的 IndexQueue 类创建全新实例隔离测试，单例仅验证导出可用。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  ingestText: vi.fn(),
  ingestDocument: vi.fn(),
  markDocumentFailure: vi.fn(),
  /** 与 ingestion.ts 同一全局 Symbol：标记「返回的文档其实是入库失败」 */
  KB_INGEST_FAILED: Symbol.for('pocketai.kb.ingestFailed')
}))

vi.mock('../src/main/knowledge/ingestion', () => ({
  ingestionService: {
    ingestText: mocks.ingestText,
    ingestDocument: mocks.ingestDocument
  },
  markDocumentFailure: mocks.markDocumentFailure
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

import { IndexQueue, indexQueue } from '../src/main/knowledge/index-queue'
import type { IndexTask } from '../src/main/knowledge/index-queue'

/** 反复让出事件循环直到队列排空（ingestion mock 均为立即 resolve） */
async function drain(q: IndexQueue): Promise<void> {
  for (let i = 0; i < 50 && !q.isIdle(); i++) {
    await new Promise<void>((r) => setImmediate(r))
  }
  expect(q.isIdle()).toBe(true)
}

const flush = (): Promise<void> => new Promise<void>((r) => setImmediate(r))

/** 带退避重试的排空：等真实 setTimeout 推进 */
async function drainWithDelay(q: IndexQueue): Promise<void> {
  for (let i = 0; i < 100 && !q.isIdle(); i++) {
    await new Promise<void>((r) => setTimeout(r, 5))
  }
  expect(q.isIdle()).toBe(true)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.ingestText.mockResolvedValue(undefined)
  mocks.ingestDocument.mockResolvedValue(undefined)
  mocks.markDocumentFailure.mockReturnValue(undefined)
})

describe('IndexQueue — 入队与队列状态', () => {
  it('enqueue 立即返回任务，id 由 docId 与时间戳组成', () => {
    const q = new IndexQueue()
    const t = q.enqueue({ kbId: 'kb-1', docId: 'doc-1', kind: 'file' })
    expect(t.kbId).toBe('kb-1')
    expect(t.docId).toBe('doc-1')
    expect(t.kind).toBe('file')
    expect(t.id).toMatch(/^doc-1-\d+$/)
  })

  it('首个任务被同步取走执行中：isIdle 为 false、size 反映剩余排队数', async () => {
    const q = new IndexQueue()
    let resolveFirst!: () => void
    mocks.ingestDocument.mockImplementationOnce(() => new Promise<void>((r) => { resolveFirst = r }))
    q.enqueue({ kbId: 'kb', docId: 'd1', kind: 'file' })
    q.enqueue({ kbId: 'kb', docId: 'd2', kind: 'file' })
    expect(q.isIdle()).toBe(false)
    expect(q.size()).toBe(1)
    resolveFirst()
    await drain(q)
  })

  it('全部任务完成后回到空闲态、size 归零', async () => {
    const q = new IndexQueue()
    q.enqueue({ kbId: 'kb', docId: 'd1', kind: 'file' })
    q.enqueue({ kbId: 'kb', docId: 'd2', kind: 'url' })
    await drain(q)
    expect(q.size()).toBe(0)
    expect(mocks.ingestDocument).toHaveBeenCalledTimes(2)
  })

  it('空闲时 isIdle 为 true', () => {
    expect(new IndexQueue().isIdle()).toBe(true)
  })
})

describe('IndexQueue — 任务分发', () => {
  it('text 任务走 ingestText，payload 缺省补空串', async () => {
    const q = new IndexQueue()
    q.enqueue({ kbId: 'kb', docId: 'doc-t', kind: 'text' })
    await drain(q)
    expect(mocks.ingestText).toHaveBeenCalledWith('kb', 'doc-t', '', '')
    expect(mocks.ingestDocument).not.toHaveBeenCalled()
  })

  it('text 任务携带 payload.text/title 时原样传入', async () => {
    const q = new IndexQueue()
    q.enqueue({ kbId: 'kb', docId: 'doc-t', kind: 'text', payload: { text: '正文', title: '标题' } })
    await drain(q)
    expect(mocks.ingestText).toHaveBeenCalledWith('kb', 'doc-t', '正文', '标题')
  })

  it('file/url/reindex 三种任务统一走 ingestDocument', async () => {
    const q = new IndexQueue()
    q.enqueue({ kbId: 'kb', docId: 'd-file', kind: 'file' })
    q.enqueue({ kbId: 'kb', docId: 'd-url', kind: 'url' })
    q.enqueue({ kbId: 'kb', docId: 'd-re', kind: 'reindex' })
    await drain(q)
    expect(mocks.ingestDocument).toHaveBeenCalledTimes(3)
    expect(mocks.ingestDocument).toHaveBeenNthCalledWith(1, 'kb', 'd-file')
    expect(mocks.ingestDocument).toHaveBeenNthCalledWith(2, 'kb', 'd-url')
    expect(mocks.ingestDocument).toHaveBeenNthCalledWith(3, 'kb', 'd-re')
    expect(mocks.ingestText).not.toHaveBeenCalled()
  })

  it('FIFO 顺序执行：上一任务完成前不启动下一任务', async () => {
    const q = new IndexQueue()
    const order: string[] = []
    let resolveFirst!: () => void
    mocks.ingestDocument.mockImplementation((_kbId: string, docId: string) => {
      order.push(docId)
      if (docId === 'd1') return new Promise<void>((r) => { resolveFirst = r })
      return Promise.resolve()
    })
    q.enqueue({ kbId: 'kb', docId: 'd1', kind: 'file' })
    q.enqueue({ kbId: 'kb', docId: 'd2', kind: 'file' })
    await flush()
    // d1 未完成前 d2 不得开始
    expect(order).toEqual(['d1'])
    resolveFirst()
    await drain(q)
    expect(order).toEqual(['d1', 'd2'])
  })
})

describe('IndexQueue — 失败不阻断', () => {
  it('任务失败 → markDocumentFailure(docId,消息) 收尾，后续任务继续执行', async () => {
    const q = new IndexQueue()
    mocks.ingestDocument.mockImplementation((_kbId: string, docId: string) =>
      docId === 'd-bad' ? Promise.reject(new Error('向量化超时')) : Promise.resolve()
    )
    q.enqueue({ kbId: 'kb', docId: 'd-bad', kind: 'file' })
    q.enqueue({ kbId: 'kb', docId: 'd-good', kind: 'file' })
    await drain(q)
    expect(mocks.markDocumentFailure).toHaveBeenCalledWith(
      'd-bad',
      expect.objectContaining({ message: '向量化超时' })
    )
    expect(mocks.ingestDocument).toHaveBeenCalledTimes(2)
  })

  it('字符串异常也能透传给 markDocumentFailure（errMsg 收口）', async () => {
    const q = new IndexQueue()
    mocks.ingestText.mockRejectedValueOnce('解析失败')
    q.enqueue({ kbId: 'kb', docId: 'doc-t', kind: 'text' })
    await drain(q)
    expect(mocks.markDocumentFailure).toHaveBeenCalledWith('doc-t', '解析失败')
  })

  it('收尾函数自身抛错被吞掉，不影响队列继续', async () => {
    const q = new IndexQueue()
    mocks.markDocumentFailure.mockImplementation(() => { throw new Error('db closed') })
    mocks.ingestDocument.mockImplementation((_kbId: string, docId: string) =>
      docId === 'd-bad' ? Promise.reject(new Error('boom')) : Promise.resolve()
    )
    q.enqueue({ kbId: 'kb', docId: 'd-bad', kind: 'file' })
    q.enqueue({ kbId: 'kb', docId: 'd-good', kind: 'file' })
    await drain(q)
    expect(mocks.ingestDocument).toHaveBeenCalledTimes(2)
  })
})

describe('IndexQueue — ingestion 返回失败文档（内部吞异常契约）', () => {
  it('ingestDocument 返回 status=error 的文档 ⇒ 记失败而非成功，并调用 markDocumentFailure', async () => {
    const q = new IndexQueue()
    mocks.ingestDocument.mockResolvedValueOnce({ status: 'error', error: '向量化超时' })
    q.enqueue({ kbId: 'kb', docId: 'd-fail', kind: 'file' })
    await drain(q)
    expect(mocks.markDocumentFailure).toHaveBeenCalledWith(
      'd-fail',
      expect.objectContaining({ message: '向量化超时' })
    )
    expect(q.getProgress().failed).toBe(1)
    expect(q.getProgress().succeeded).toBe(0)
  })

  it('重建失败但旧索引保留（status=ready + 失败标记）同样算失败', async () => {
    const q = new IndexQueue()
    mocks.ingestDocument.mockResolvedValueOnce({
      status: 'ready',
      error: '重建失败，旧索引已保留：模型不可用',
      [mocks.KB_INGEST_FAILED]: true
    })
    q.enqueue({ kbId: 'kb', docId: 'd-re', kind: 'reindex' })
    await drain(q)
    expect(mocks.markDocumentFailure).toHaveBeenCalledWith(
      'd-re',
      expect.objectContaining({ message: expect.stringContaining('旧索引已保留') })
    )
    expect(q.getProgress().failed).toBe(1)
    expect(q.getProgress().succeeded).toBe(0)
  })

  it('失败文档会走重试：第二次成功则只记成功、不标记最终失败', async () => {
    const q = new IndexQueue({ maxAttempts: 2, retryBaseDelayMs: 1, retryMaxDelayMs: 5 })
    mocks.ingestDocument
      .mockResolvedValueOnce({ status: 'error', error: '临时失败' })
      .mockResolvedValueOnce(undefined)
    q.enqueue({ kbId: 'kb', docId: 'd-retry', kind: 'file' })
    await drainWithDelay(q)
    expect(mocks.ingestDocument).toHaveBeenCalledTimes(2)
    expect(mocks.markDocumentFailure).not.toHaveBeenCalled()
    expect(q.getProgress().retries).toBe(1)
    expect(q.getProgress().succeeded).toBe(1)
    expect(q.getProgress().failed).toBe(0)
  })

  it('重试耗尽后只标记一次失败', async () => {
    const q = new IndexQueue({ maxAttempts: 2, retryBaseDelayMs: 1, retryMaxDelayMs: 5 })
    mocks.ingestDocument.mockResolvedValue({ status: 'error', error: '一直失败' })
    const done: string[] = []
    q.onTaskDone((t) => done.push(t.docId))
    q.enqueue({ kbId: 'kb', docId: 'd-bad', kind: 'file' })
    await drainWithDelay(q)
    expect(mocks.ingestDocument).toHaveBeenCalledTimes(2)
    expect(mocks.markDocumentFailure).toHaveBeenCalledTimes(1)
    expect(done).toEqual(['d-bad'])
    expect(q.getProgress().failed).toBe(1)
    expect(q.getProgress().succeeded).toBe(0)
  })
})

describe('IndexQueue — onTaskDone 监听', () => {
  it('成功与失败的任务都通知监听者', async () => {
    const q = new IndexQueue()
    const done: IndexTask[] = []
    q.onTaskDone((t) => done.push(t))
    mocks.ingestDocument.mockImplementation((_kbId: string, docId: string) =>
      docId === 'd-bad' ? Promise.reject(new Error('boom')) : Promise.resolve()
    )
    q.enqueue({ kbId: 'kb', docId: 'd-ok', kind: 'file' })
    q.enqueue({ kbId: 'kb', docId: 'd-bad', kind: 'file' })
    await drain(q)
    expect(done.map((t) => t.docId)).toEqual(['d-ok', 'd-bad'])
  })

  it('退订后不再收到通知', async () => {
    const q = new IndexQueue()
    const done: string[] = []
    const unsub = q.onTaskDone((t) => done.push(t.docId))
    q.enqueue({ kbId: 'kb', docId: 'd1', kind: 'file' })
    await drain(q)
    unsub()
    q.enqueue({ kbId: 'kb', docId: 'd2', kind: 'file' })
    await drain(q)
    expect(done).toEqual(['d1'])
  })

  it('listener 抛错被吞掉，不影响其他监听者与队列流程', async () => {
    const q = new IndexQueue()
    const good: string[] = []
    q.onTaskDone(() => { throw new Error('listener broken') })
    q.onTaskDone((t) => good.push(t.docId))
    q.enqueue({ kbId: 'kb', docId: 'd1', kind: 'file' })
    q.enqueue({ kbId: 'kb', docId: 'd2', kind: 'file' })
    await drain(q)
    expect(good).toEqual(['d1', 'd2'])
  })
})

describe('IndexQueue — 锁屏/退出停机', () => {
  it('pause 暂存排队任务而不标失败，resume 后原样执行', async () => {
    const q = new IndexQueue()
    let resolveFirst!: () => void
    mocks.ingestDocument.mockImplementationOnce(() => new Promise<void>((r) => { resolveFirst = r }))
    q.enqueue({ kbId: 'kb', docId: 'd1', kind: 'file' })
    q.enqueue({ kbId: 'kb', docId: 'd2', kind: 'file' })
    expect(q.size()).toBe(1)

    q.pause()
    expect(q.size()).toBe(0)
    expect(mocks.markDocumentFailure).not.toHaveBeenCalled()
    expect(q.enqueue({ kbId: 'kb', docId: 'd3', kind: 'file' }).docId).toBe('d3')
    expect(mocks.ingestDocument).toHaveBeenCalledTimes(1) // 暂停期间只跑已经在途的 d1

    resolveFirst()
    await flush()
    q.resume()
    await drain(q)
    expect(mocks.ingestDocument.mock.calls.map((c) => c[1])).toEqual(['d1', 'd2'])
  })

  it('drain 等在途任务与进度写全部结束，期间不启动新任务', async () => {
    let releaseTask!: () => void
    let releaseProgress!: () => void
    const progressPromise = new Promise<void>((r) => { releaseProgress = r })
    const progress = vi.fn(() => progressPromise)
    const q = new IndexQueue({ progressReporter: progress })
    mocks.ingestDocument.mockImplementationOnce(() => new Promise<void>((r) => { releaseTask = r }))
    q.enqueue({ kbId: 'kb', docId: 'd1', kind: 'file' })
    q.enqueue({ kbId: 'kb', docId: 'd2', kind: 'file' })

    let drained = false
    const waiting = q.drain().then(() => { drained = true })
    await flush()
    expect(drained).toBe(false)
    releaseTask()
    await flush()
    expect(drained).toBe(false) // 进度写还没落地
    expect(mocks.ingestDocument).toHaveBeenCalledTimes(1)
    releaseProgress()
    await waiting
    expect(drained).toBe(true)
  })
})

describe('IndexQueue — 单例导出', () => {
  it('indexQueue 是 IndexQueue 实例', () => {
    expect(indexQueue).toBeInstanceOf(IndexQueue)
  })
})

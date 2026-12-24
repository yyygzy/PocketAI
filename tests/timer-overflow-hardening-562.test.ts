// @vitest-environment node
// V4-Iter-562：超时值超过 setTimeout 32 位上限（或 Infinity）不再被 Node 静默改成 1ms
import { describe, it, expect, afterEach, vi } from 'vitest'
import { withBackupRuntime, waitForBackupIdle } from '../src/main/backup/backup-runtime'
import { withLlmTimeout, RetrievalTimeoutError } from '../src/main/knowledge/llm-timeout'

afterEach(() => {
  vi.useRealTimers()
})

describe('waitForBackupIdle — 超长/无限等待不再立刻误报超时（V4-Iter-562）', () => {
  it('Infinity 在备份未收尾前保持挂起，收尾后返回 true', async () => {
    vi.useFakeTimers()
    let release!: () => void
    const run = withBackupRuntime(() => new Promise<void>((r) => { release = r }))
    let settled: boolean | undefined
    const wait = waitForBackupIdle(Number.POSITIVE_INFINITY).then((v) => {
      settled = v
      return v
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(settled).toBeUndefined()
    release()
    await run
    await expect(wait).resolves.toBe(true)
  })

  it('大于 2^31-1 的有限毫秒值同样不提前触发', async () => {
    vi.useFakeTimers()
    let release!: () => void
    const run = withBackupRuntime(() => new Promise<void>((r) => { release = r }))
    let settled: boolean | undefined
    const wait = waitForBackupIdle(3_000_000_000).then((v) => {
      settled = v
      return v
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(settled).toBeUndefined()
    release()
    await run
    await expect(wait).resolves.toBe(true)
  })
})

describe('withLlmTimeout — Infinity 预算不再 1ms 立即中止（V4-Iter-562）', () => {
  it('Infinity 下正常完成且 signal 未被 abort', async () => {
    vi.useFakeTimers()
    let aborted = false
    const p = withLlmTimeout('rerank', Number.POSITIVE_INFINITY, async (signal) => {
      signal.addEventListener('abort', () => { aborted = true })
      await new Promise((r) => setTimeout(r, 50))
      return 'ok'
    })
    await vi.advanceTimersByTimeAsync(60)
    await expect(p).resolves.toBe('ok')
    expect(aborted).toBe(false)
  })

  it('正常有限预算仍按原口径超时拒绝', async () => {
    vi.useFakeTimers()
    const p = withLlmTimeout('rerank', 20, () => new Promise<string>(() => {}))
    const assertion = expect(p).rejects.toBeInstanceOf(RetrievalTimeoutError)
    await vi.advanceTimersByTimeAsync(25)
    await assertion
  })
})

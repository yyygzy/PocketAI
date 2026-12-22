//
// 第三批：图像生成「用户中止」与「300s 超时」语义分离。
// 旧实现只检查 `signal.aborted`，超时会被谎报成 `{ aborted: true, error: '已停止' }`；
// 现统一走 imageAbortOutcome(controller, signal)，两者给出不同结果/文案。
import { describe, it, expect, vi } from 'vitest'

const { MOCK_DATA_DIR } = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/'
  return { MOCK_DATA_DIR: ['C:', 'pocketai-test-data'].join(sep) }
})
vi.mock('../src/main/portable', () => ({ DATA_DIR: MOCK_DATA_DIR }))

import { imageAbortOutcome } from '../src/main/images/image-service'

describe('imageAbortOutcome — 中止/超时口径', () => {
  it('两个信号都未中止 → null（继续落盘）', () => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    expect(imageAbortOutcome(controller, signal, 300)).toBeNull()
  })

  it('用户主动停止 → aborted:true / 已停止', () => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    controller.abort()
    expect(imageAbortOutcome(controller, signal, 300)).toEqual({ ok: false, aborted: true, error: '已停止' })
  })

  it('仅超时触发 → aborted 不置位，给出超时文案', async () => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15)])
    await new Promise((r) => setTimeout(r, 45))
    expect(signal.aborted).toBe(true)
    expect(imageAbortOutcome(controller, signal, 300)).toEqual({
      ok: false,
      error: '生成超时（0.3s），已中止'
    })
  })

  it('用户先停止时优先归因为「已停止」', async () => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15)])
    controller.abort()
    await new Promise((r) => setTimeout(r, 45))
    expect(imageAbortOutcome(controller, signal, 300)).toEqual({ ok: false, aborted: true, error: '已停止' })
  })

  it('默认超时时长为 300s', async () => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15)])
    await new Promise((r) => setTimeout(r, 45))
    expect(imageAbortOutcome(controller, signal)).toEqual({
      ok: false,
      error: '生成超时（300s），已中止'
    })
  })
})

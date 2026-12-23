// V4-Iter-539：锁网关 await 后的锁态复核（TOCTOU）
import { describe, it, expect, vi, afterEach } from 'vitest'

const M = vi.hoisted(() => ({
  state: 'unlocked' as string,
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => M.handlers.set(ch, fn)
  }
}))
vi.mock('../src/main/lock/lock', () => ({
  lockService: { getStatus: () => ({ state: M.state }) }
}))

import { ipcMain } from 'electron'
import { IPC } from '../src/shared/types'
import { installLockGate } from '../src/main/lock/ipc-gate'

afterEach(() => {
  M.state = 'unlocked'
  M.handlers.clear()
})

describe('锁网关 await 后复核（V4-Iter-539）', () => {
  it('入口未锁但 await 期间锁屏：非白名单通道 reject APP_LOCKED', async () => {
    installLockGate()
    const listener = vi.fn(async () => ({ ok: true, secret: 'plaintext' }))
    ;(ipcMain as any).handle('TEST_DATA_CHANNEL', listener)
    M.state = 'locked'
    const wrapped = M.handlers.get('TEST_DATA_CHANNEL')!
    await expect(wrapped({})).rejects.toThrow('APP_LOCKED')
    expect(listener).not.toHaveBeenCalled()
  })

  it('handler 执行期间锁屏：await 返回后仍 reject APP_LOCKED', async () => {
    installLockGate()
    const listener = vi.fn(async () => {
      M.state = 'locked'
      return { ok: true, secret: 'plaintext' }
    })
    ;(ipcMain as any).handle('TEST_DATA_CHANNEL', listener)
    await expect(M.handlers.get('TEST_DATA_CHANNEL')!({})).rejects.toThrow('APP_LOCKED')
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('白名单通道（LOCK_UNLOCK）在锁态下正常放行', async () => {
    installLockGate()
    const listener = vi.fn(async () => ({ ok: true }))
    ;(ipcMain as any).handle(IPC.LOCK_UNLOCK, listener)
    M.state = 'locked'
    await expect(M.handlers.get(IPC.LOCK_UNLOCK)!({})).resolves.toEqual({ ok: true })
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

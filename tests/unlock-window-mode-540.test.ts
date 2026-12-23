// V4-Iter-540：解锁窗复用时区分 mode / quitOnClose，避免沿用旧页面与关窗退出语义
import { describe, it, expect, vi, beforeEach } from 'vitest'

const M = vi.hoisted(() => ({
  windows: [] as any[],
  quitCalls: 0,
  cancelCalls: 0
}))

vi.mock('electron', () => ({
  app: {
    quit: () => { M.quitCalls++ },
    isPackaged: false,
    getPath: () => '',
    getAppPath: () => process.cwd()
  },
  BrowserWindow: class {
    destroyed = false
    handlers = new Map<string, Array<() => void>>()
    loadCalls: any[] = []
    showCalls = 0
    focusCalls = 0
    setAlwaysOnTop = vi.fn()
    constructor() { M.windows.push(this) }
    isDestroyed() { return this.destroyed }
    show() { this.showCalls++ }
    focus() { this.focusCalls++ }
    loadFile(_file: string, opts?: { query?: unknown }) { this.loadCalls.push(opts?.query) }
    loadURL(url: string) { this.loadCalls.push(url) }
    once(ev: string, fn: () => void) { this.on(ev, fn) }
    on(ev: string, fn: () => void) {
      const arr = this.handlers.get(ev) ?? []
      arr.push(fn)
      this.handlers.set(ev, arr)
    }
    removeAllListeners(ev: string) { this.handlers.delete(ev) }
    emit(ev: string) { for (const fn of this.handlers.get(ev) ?? []) fn() }
    close() { this.destroyed = true; this.emit('closed') }
  }
}))
vi.mock('../src/main/logger', () => ({ createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) }))
vi.mock('../src/main/crypto/unlock-coordinator', () => ({ unlockCoordinator: { cancel: () => { M.cancelCalls++ } } }))
vi.mock('../src/main/net/external-links', () => ({ denyNewWindows: () => {} }))
vi.mock('../src/main/ui-preferences', () => ({ windowBackground: () => '#1e1e1e' }))
vi.mock('../src/main/windows/boot-guards', () => ({
  appIconPath: () => 'icon.png',
  installLoadRetry: () => {},
  installShowFallback: () => {}
}))

import { showUnlockWindow, closeUnlockWindow } from '../src/main/windows/unlock-window'

beforeEach(() => {
  M.windows.length = 0
  M.quitCalls = 0
  M.cancelCalls = 0
  delete process.env['ELECTRON_RENDERER_URL']
  closeUnlockWindow()
})

describe('解锁窗复用语义（V4-Iter-540）', () => {
  it('同 mode 与同 quitOnClose：幂等复用，不重复开窗', () => {
    showUnlockWindow('unlock', { quitOnClose: true })
    showUnlockWindow('unlock', { quitOnClose: true })
    expect(M.windows).toHaveLength(1)
    expect(M.windows[0].showCalls).toBe(1)
    expect(M.windows[0].focusCalls).toBe(1)
    expect(M.windows[0].loadCalls).toEqual([{ mode: 'unlock' }])
  })

  it('启动期 setPassword + quitOnClose 窗存活时来运行时 unlock：重建并摘掉旧退出监听', () => {
    showUnlockWindow('setPassword', { quitOnClose: true })
    const boot = M.windows[0]
    showUnlockWindow('unlock')
    expect(M.windows).toHaveLength(2)
    const runtime = M.windows[1]
    expect(runtime.loadCalls).toEqual([{ mode: 'unlock' }])
    expect(boot.handlers.get('closed')).toBeUndefined()

    runtime.close()
    expect(M.quitCalls).toBe(0)
    expect(M.cancelCalls).toBe(0)
  })

  it('反向：运行时 unlock 窗存活时需要启动期 setPassword + quitOnClose，重建后关窗退出', () => {
    showUnlockWindow('unlock')
    const runtime = M.windows[0]
    showUnlockWindow('setPassword', { quitOnClose: true })
    expect(M.windows).toHaveLength(2)
    const boot = M.windows[1]
    expect(boot.loadCalls).toEqual([{ mode: 'setPassword' }])
    expect(runtime.handlers.get('closed')).toBeUndefined()

    boot.close()
    expect(M.quitCalls).toBe(1)
    expect(M.cancelCalls).toBe(1)
  })

  it('closeUnlockWindow 主动关启动期窗不触发 app.quit', () => {
    showUnlockWindow('unlock', { quitOnClose: true })
    closeUnlockWindow()
    expect(M.quitCalls).toBe(0)
    expect(M.cancelCalls).toBe(0)
  })
})

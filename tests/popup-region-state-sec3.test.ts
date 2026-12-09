// 体检第三批 E8 回归：框选态必须能被 closed / lock / 再次 init 清掉，
// 否则浮窗下次失焦时会被 `regionSelecting` 永久抑制，敏感内容留在屏幕上。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const P = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => unknown>(),
  stateHandlers: [] as Array<(evt: { state: string }) => void>,
  windows: [] as any[],
  lockState: 'unlocked'
}))

vi.mock('electron', () => {
  class FakeWindow {
    handlers = new Map<string, Array<(...args: any[]) => void>>()
    onceHandlers = new Map<string, Array<(...args: any[]) => void>>()
    webContents = {
      send: vi.fn(),
      on: vi.fn(),
      once: vi.fn((ch: string, fn: (...args: any[]) => void) => {
        const list = this.onceHandlers.get(ch) ?? []
        list.push(fn)
        this.onceHandlers.set(ch, list)
        return this
      }),
      openDevTools: vi.fn(),
      closeDevTools: vi.fn(),
      isDevToolsOpened: vi.fn(() => false),
      isLoadingMainFrame: vi.fn(() => false),
      session: { setPermissionRequestHandler: vi.fn() }
    }
    bounds = { x: 0, y: 0, width: 440, height: 600 }
    hidden = true
    destroyed = false
    hide = vi.fn(() => { this.hidden = true })
    show = vi.fn(() => { this.hidden = false })
    focus = vi.fn()
    setBounds = vi.fn((b: typeof this.bounds) => { this.bounds = { ...b } })
    getBounds = vi.fn(() => this.bounds)
    setAlwaysOnTop = vi.fn()
    setSkipTaskbar = vi.fn()
    setResizable = vi.fn()
    setHasShadow = vi.fn()
    setBackgroundColor = vi.fn()
    setOpacity = vi.fn()
    isDestroyed = vi.fn(() => this.destroyed)
    isVisible = vi.fn(() => !this.hidden)
    loadURL = vi.fn(async () => {})
    loadFile = vi.fn(async () => {
      for (const fn of this.onceHandlers.get('did-finish-load') ?? []) fn()
      return undefined
    })
    close = vi.fn(() => { this.emit('closed') })

    constructor(_opts: unknown) { P.windows.push(this) }

    on(ch: string, fn: (...args: any[]) => void) {
      const list = this.handlers.get(ch) ?? []
      list.push(fn)
      this.handlers.set(ch, list)
      return this
    }
    emit(ch: string, ...args: any[]) {
      for (const fn of this.handlers.get(ch) ?? []) fn(...args)
    }
  }
  const display = {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    scaleFactor: 1
  }
  return {
    BrowserWindow: FakeWindow,
    screen: {
      getPrimaryDisplay: () => display,
      getDisplayMatching: () => display,
      getDisplayNearestPoint: () => display,
      getCursorScreenPoint: () => ({ x: 100, y: 100 })
    },
    clipboard: { readText: () => '', writeText: vi.fn() },
    ClipboardItem: class {},
    globalShortcut: {
      register: vi.fn(() => true),
      isRegistered: vi.fn(() => false),
      unregister: vi.fn(() => true),
      unregisterAll: vi.fn()
    },
    app: {
      isReady: () => true,
      whenReady: async () => {},
      on: vi.fn(),
      getPath: () => process.cwd(),
      getAppPath: () => process.cwd(),
      getName: () => 'PocketAI',
      isPackaged: false
    },
    ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }
  }
})

vi.mock('../src/main/ipc/safe-handle', async () => {
  const { z } = await import('zod')
  return {
    safeHandle: (channel: string, fn: (...args: any[]) => unknown) => { P.handlers.set(channel, fn) },
    errorResponse: (e: unknown) => ({ ok: false, error: String(e) }),
    argsSchema: (schema: unknown) => schema,
    z
  }
})
vi.mock('../src/main/error', () => ({ errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)) }))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}))
vi.mock('../src/main/net/external-links', () => ({ denyNewWindows: vi.fn() }))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: { get: () => '0', set: vi.fn() }
}))
vi.mock('../src/main/lock/lock', () => ({
  lockService: {
    onStateChange: (fn: (evt: { state: string }) => void) => { P.stateHandlers.push(fn) },
    getStatus: () => ({ state: P.lockState })
  }
}))
vi.mock('../src/main/screenshot', () => ({
  ensureReady: vi.fn(async () => {}),
  queryForegroundHwnd: vi.fn(async () => 0),
  captureScreenshot: vi.fn(async () => ({ ok: false, code: 'failed' })),
  popupHwndString: () => ''
}))

import { IPC } from '../src/shared/types'
import { initPopup, openPopup } from '../src/main/popup'

function beginRegion() {
  const win = openPopup('quick') as any
  expect(win).toBeTruthy()
  expect([...P.handlers.keys()]).toContain(IPC.POPUP_BEGIN_REGION_SELECT)
  const begin = P.handlers.get(IPC.POPUP_BEGIN_REGION_SELECT) as (...args: any[]) => unknown
  begin()
  return win
}

beforeEach(() => {
  vi.clearAllMocks()
  P.handlers.clear()
  P.stateHandlers.length = 0
  P.windows.length = 0
  P.lockState = 'unlocked'
  initPopup()
})

describe('popup 框选态复位（体检第三批 E8）', () => {
  it('框选期间 blur 不隐藏；closed 复位后 blur 恢复隐藏', () => {
    const win = beginRegion()
    try {
      win.hide.mockClear()
      win.emit('blur')
      expect(win.hide).not.toHaveBeenCalled()

      win.emit('closed')
      win.hide.mockClear()
      win.emit('blur')
      expect(win.hide).toHaveBeenCalled()
    } finally {
      P.handlers.get(IPC.POPUP_END_REGION_SELECT)?.({})
    }
  })

  it('锁屏事件复位框选态，解锁后 blur 不再被抑制', () => {
    const win = beginRegion()
    try {
      for (const fn of P.stateHandlers) fn({ state: 'locked' })
      win.hide.mockClear()
      win.emit('blur')
      expect(win.hide).toHaveBeenCalled()
    } finally {
      P.handlers.get(IPC.POPUP_END_REGION_SELECT)?.({})
    }
  })

  it('重复 init 复位残留框选态', () => {
    const win = beginRegion()
    try {
      initPopup()
      win.hide.mockClear()
      win.emit('blur')
      expect(win.hide).toHaveBeenCalled()
    } finally {
      P.handlers.get(IPC.POPUP_END_REGION_SELECT)?.({})
    }
  })
})

// 清空翻译历史原生确认框四语本地化（P2-4）
// 过去 TRANSLATION_CLEAR 的标题/正文/按钮硬编码中文，英日韩界面用户看到的是中文弹窗；
// 现在渲染端把当前界面语言带下来，主进程按四语出文案，取消也不再回中文错误串。
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, ...args: unknown[]) => unknown>(),
  dialogCalls: [] as Array<{ title?: string; message?: string; detail?: string; buttons?: string[] }>,
  dialogResponse: 0,
  cleared: 0,
  locale: 'zh-CN'
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getLocale: () => mocks.locale, getPath: () => '', getAppPath: () => process.cwd() },
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => mocks.handlers.set(ch, fn)
  },
  BrowserWindow: class {
    static getAllWindows() {
      return []
    }
    static fromWebContents() {
      return undefined
    }
  },
  dialog: {
    showMessageBox: async (...args: unknown[]) => {
      const opts = (args.length > 1 ? args[1] : args[0]) as {
        title?: string
        message?: string
        detail?: string
        buttons?: string[]
      }
      mocks.dialogCalls.push(opts)
      return { response: mocks.dialogResponse }
    }
  }
}))

vi.mock('../src/main/translate/translate-service', () => ({
  runTranslate: vi.fn(),
  abortTranslate: vi.fn()
}))

vi.mock('../src/main/db/repositories/translation.repo', () => ({
  translationRepo: {
    historyList: () => [],
    historyDelete: () => {},
    historyClear: () => {
      mocks.cleared += 1
    },
    glossaryList: () => [],
    glossaryAdd: () => ({}),
    glossaryDelete: () => {}
  }
}))

vi.mock('../src/main/ipc/broadcast', () => ({ broadcast: vi.fn() }))

import { IPC } from '../src/shared/types'
import { registerTranslateHandlers, resolveClearDialogText } from '../src/main/ipc/handlers/translate'

beforeEach(() => {
  mocks.handlers.clear()
  mocks.dialogCalls.length = 0
  mocks.dialogResponse = 0
  mocks.cleared = 0
  mocks.locale = 'zh-CN'
  registerTranslateHandlers()
})

describe('resolveClearDialogText：优先界面语言，缺省按系统语言回落', () => {
  it('四语显式传入各自命中', () => {
    expect(resolveClearDialogText('zh').title).toBe('清空翻译历史')
    expect(resolveClearDialogText('en').title).toBe('Clear translation history')
    expect(resolveClearDialogText('ja').title).toBe('翻訳履歴を消去')
    expect(resolveClearDialogText('ko').title).toBe('번역 기록 지우기')
  })

  it('非法/缺失语言按系统语言推断，推断不出回落中文（与界面默认一致）', () => {
    expect(resolveClearDialogText('fr', 'ja-JP').title).toBe('翻訳履歴を消去')
    expect(resolveClearDialogText(undefined, 'ko-KR').title).toBe('번역 기록 지우기')
    expect(resolveClearDialogText(undefined, 'en-US').title).toBe('清空翻译历史')
  })
})

describe('TRANSLATION_CLEAR：弹窗文案随界面语言，取消不当失败', () => {
  it('英文界面弹英文确认框；取消回 CANCELED 且不删数据', async () => {
    mocks.dialogResponse = 0
    const r = await mocks.handlers.get(IPC.TRANSLATION_CLEAR)!({ sender: null }, 'en')
    expect(mocks.dialogCalls).toHaveLength(1)
    expect(mocks.dialogCalls[0]!.buttons).toEqual(['Cancel', 'Clear'])
    expect(mocks.dialogCalls[0]!.message).toBe('Clear all translation history?')
    expect(mocks.dialogCalls[0]!.detail).toBe('This action cannot be undone.')
    expect(r).toEqual({ ok: false, canceled: true, error: 'CANCELED' })
    expect(mocks.cleared).toBe(0)
  })

  it('日文界面确认后执行清空', async () => {
    mocks.dialogResponse = 1
    const r = await mocks.handlers.get(IPC.TRANSLATION_CLEAR)!({ sender: null }, 'ja')
    expect(mocks.dialogCalls[0]!.buttons).toEqual(['キャンセル', '消去する'])
    expect(r).toEqual({ ok: true })
    expect(mocks.cleared).toBe(1)
  })
})

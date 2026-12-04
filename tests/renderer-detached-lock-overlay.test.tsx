// @vitest-environment jsdom
// A5 验收补齐（docs/verify-checklist.md:29）：浮窗遮罩的 dbEncrypted 从哪来。
//
// 共用组件 LockOverlay 本身已由 tests/renderer-lock-overlay.test.tsx 钉住两态文案；
// 这里真挂 DetachedApp，把 Workspace/SelectionToolbar 桩掉（它们与锁屏无关），
// 只让真实的 createEncryptionFlagSyncer → getEncryptionStatus 给遮罩供数，断言：
// - 挂载读到的 dbEncrypted 决定遮罩是「要口令」还是「只是界面遮挡」；
// - 锁屏事件重读加密态（§342），不得沿用挂载那次的旧值；
// - 读失败时按「可能设过主密码」处理，不把旧值刷成明文。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { screen, waitFor, act } from '@testing-library/react'
import { stubPocketai, mountWithProviders } from './helpers/renderer'
import { DetachedApp } from '../src/renderer/src/detached/DetachedApp'

vi.mock('../src/renderer/src/components/Workspace', () => ({ Workspace: () => null }))
vi.mock('../src/renderer/src/components/SelectionToolbar', () => ({ SelectionToolbar: () => null }))

type LockEvent = { state: 'locked' | 'unlocked' }
const listeners = new Set<(e: LockEvent) => void>()

function stub(enc: unknown, lockState: 'locked' | 'unlocked' = 'locked') {
  stubPocketai({
    getEncryptionStatus: () => enc,
    getLockStatus: () => ({ state: lockState }),
    onLockStateChange: (fn: (e: LockEvent) => void) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    unlock: () => ({ ok: true })
  })
}

function emitLock(e: LockEvent) {
  act(() => { for (const fn of listeners) fn(e) })
}

beforeEach(() => { listeners.clear() })
afterEach(() => { vi.restoreAllMocks() })

describe('A5 — 浮窗遮罩的 dbEncrypted 来源（DetachedApp 真挂载）', () => {
  it('读到「已加密」⇒ 浮窗遮罩要主密码，不说「只是界面遮挡」', async () => {
    stub({ dbEncrypted: true })
    mountWithProviders(<DetachedApp moduleId="chat" />)
    await waitFor(() => expect(screen.getByPlaceholderText('输入主密码解锁')).toBeTruthy())
    expect(screen.getByText('墨匣隐私保护已激活')).toBeTruthy()
    expect(screen.queryByText(/只是界面遮挡/)).toBeNull()
  })

  it('读到「未加密」⇒ 浮窗遮罩明说只是界面遮挡，没有口令框', async () => {
    stub({ dbEncrypted: false })
    mountWithProviders(<DetachedApp moduleId="chat" />)
    await waitFor(() => expect(screen.getByText(/只是界面遮挡/)).toBeTruthy())
    expect(screen.getByText('继续（无需密码）')).toBeTruthy()
    expect(screen.queryByPlaceholderText('输入主密码解锁')).toBeNull()
  })

  it('锁屏事件重读加密态：挂载时未加密、锁屏前改成已加密 ⇒ 遮罩按新值要口令（§342）', async () => {
    let enc = { dbEncrypted: false }
    stubPocketai({
      getEncryptionStatus: () => enc,
      getLockStatus: () => ({ state: 'unlocked' }),
      onLockStateChange: (fn: (e: LockEvent) => void) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
      unlock: () => ({ ok: true })
    })
    mountWithProviders(<DetachedApp moduleId="chat" />)
    await waitFor(() => expect(screen.queryByText(/只是界面遮挡/)).toBeNull())
    enc = { dbEncrypted: true }
    emitLock({ state: 'locked' })
    await waitFor(() => expect(screen.getByPlaceholderText('输入主密码解锁')).toBeTruthy())
    expect(screen.queryByText(/只是界面遮挡/)).toBeNull()
  })

  it('加密态读失败 ⇒ 浮窗按「可能设过主密码」给口令框，不演成「无需密码」', async () => {
    stub({ ok: false, error: 'boom' })
    mountWithProviders(<DetachedApp moduleId="chat" />)
    await waitFor(() => expect(screen.getByText(/加密状态读不到：boom/)).toBeTruthy())
    expect(screen.getByPlaceholderText('输入主密码解锁')).toBeTruthy()
    expect(screen.queryByText('继续（无需密码）')).toBeNull()
  })
})

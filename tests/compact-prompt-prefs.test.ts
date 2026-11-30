// @vitest-environment node
// U-07 第二步：精简提示词偏好——默认关、读失败按关、写后回读一致。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  store: new Map<string, string>(),
  broken: false
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => {
      if (state.broken) throw new Error('db closed')
      return state.store.get(k) ?? null
    },
    set: (k: string, v: string) => {
      if (state.broken) throw new Error('db closed')
      state.store.set(k, v)
    },
    delete: (k: string) => state.store.delete(k)
  }
}))

import {
  isCompactAgentPromptEnabled,
  setCompactAgentPromptEnabled,
  getCompactAgentPromptPrefs
} from '../src/main/agent/compact-prompt-prefs'

beforeEach(() => {
  state.store.clear()
  state.broken = false
})

describe('精简提示词偏好（默认关）', () => {
  it('缺省关；只有显式 1 才开；写后回读一致', () => {
    expect(isCompactAgentPromptEnabled()).toBe(false)
    expect(getCompactAgentPromptPrefs()).toEqual({ enabled: false })
    expect(setCompactAgentPromptEnabled(true)).toBe(true)
    expect(isCompactAgentPromptEnabled()).toBe(true)
    expect(state.store.get('agent.compact_prompt_enabled')).toBe('1')
    expect(setCompactAgentPromptEnabled(false)).toBe(true)
    expect(isCompactAgentPromptEnabled()).toBe(false)
  })

  it('读库失败按关、写失败返回 false（不在用户没选时悄悄改提示词面）', () => {
    state.broken = true
    expect(isCompactAgentPromptEnabled()).toBe(false)
    expect(setCompactAgentPromptEnabled(true)).toBe(false)
    expect(state.store.has('agent.compact_prompt_enabled')).toBe(false)
  })
})

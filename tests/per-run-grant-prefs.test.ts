// @vitest-environment node
// U-04：per-run 工具授权开关的偏好读写（主进程侧）。
// 钉住四条口径：
//   1) 缺省关：库里没这行配置就是关，与引擎默认安全口径一致；
//   2) 库没开：读按关、写失败（fail-closed）——不能在没落库时让主进程以为授权面已放开；
//   3) 写后回读一致（'1'/'0'），关→开→关往返无损；
//   4) 只有显式 '1' 才算开，'0'/其他值一律关。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  store: new Map<string, string>(),
  dbOpen: true
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getAppPath: () => process.cwd() }
}))
vi.mock('../src/main/db/database', () => ({
  dbService: { isOpen: () => state.dbOpen }
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    get: (k: string) => state.store.get(k) ?? null,
    set: (k: string, v: string) => { state.store.set(k, v) },
    delete: (k: string) => { state.store.delete(k) }
  }
}))
// run-tool-scope 顶层还会拉工具注册表；这里只测开关读写，注册表给个空壳
vi.mock('../src/main/tools/registry', () => ({
  isToolAllowedBy: () => true,
  toolRegistry: { listAll: () => [] }
}))

import {
  PER_RUN_TOOL_GRANT_KEY,
  isPerRunToolGrantEnabled,
  setPerRunToolGrantEnabled
} from '../src/main/agent/run-tool-scope'

describe('per-run 工具授权开关', () => {
  beforeEach(() => {
    state.store.clear()
    state.dbOpen = true
  })

  it('缺省关；只有显式 1 才算开，0 与其他值都关', () => {
    expect(isPerRunToolGrantEnabled()).toBe(false)
    state.store.set(PER_RUN_TOOL_GRANT_KEY, '0')
    expect(isPerRunToolGrantEnabled()).toBe(false)
    state.store.set(PER_RUN_TOOL_GRANT_KEY, 'on')
    expect(isPerRunToolGrantEnabled()).toBe(false)
    state.store.set(PER_RUN_TOOL_GRANT_KEY, '1')
    expect(isPerRunToolGrantEnabled()).toBe(true)
  })

  it('库没开时读按关、写失败且不落库（fail-closed）', () => {
    state.dbOpen = false
    expect(isPerRunToolGrantEnabled()).toBe(false)
    expect(setPerRunToolGrantEnabled(true)).toBe(false)
    expect(state.store.has(PER_RUN_TOOL_GRANT_KEY)).toBe(false)
  })

  it('写后回读一致；关→开→关往返无损', () => {
    expect(isPerRunToolGrantEnabled()).toBe(false)
    expect(setPerRunToolGrantEnabled(true)).toBe(true)
    expect(isPerRunToolGrantEnabled()).toBe(true)
    expect(state.store.get(PER_RUN_TOOL_GRANT_KEY)).toBe('1')
    expect(setPerRunToolGrantEnabled(false)).toBe(true)
    expect(isPerRunToolGrantEnabled()).toBe(false)
    expect(state.store.get(PER_RUN_TOOL_GRANT_KEY)).toBe('0')
  })
})

// APP_CONFIG_GET 必须读当前生效值；否则策略路由按 override 走，设置页却显示共享值。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  reads: [] as string[],
  writes: [] as string[]
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      state.handlers.set(channel, fn)
    }
  }
}))
vi.mock('../src/main/db/repositories/app-config.repo', () => ({
  appConfigRepo: {
    getEffective: (key: string) => {
      state.reads.push(`effective:${key}`)
      return 'localOnly'
    },
    // 故意给不同的共享值：一旦误用 get，断言立刻红
    get: (key: string) => {
      state.reads.push(`get:${key}`)
      return 'cloudOnly'
    },
    set: (key: string, value: string) => { state.writes.push(`shared:${key}:${value}`) },
    setOverride: (key: string, value: string) => { state.writes.push(`override:${key}:${value}`) }
  }
}))
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))
vi.mock('../src/main/error', () => ({ errMsg: (e: unknown) => String(e) }))
vi.mock('../src/main/security/audit-redact', () => ({ redactSecretsInText: (s: string) => s }))

import { registerAppConfigHandlers } from '../src/main/ipc/handlers/app-config'
import { IPC } from '../src/shared/types'

registerAppConfigHandlers()

beforeEach(() => {
  state.reads.length = 0
  state.writes.length = 0
})

describe('app-config:get 与策略路由同口径', () => {
  it('model_strategy 走 getEffective，不回落到共享 get', async () => {
    const handler = state.handlers.get(IPC.APP_CONFIG_GET)
    expect(handler).toBeTruthy()
    await expect(handler!({}, 'model_strategy')).resolves.toBe('localOnly')
    expect(state.reads).toEqual(['effective:model_strategy'])
  })

  it('model_strategy 写入 override，写口与读口同层', async () => {
    const setHandler = state.handlers.get(IPC.APP_CONFIG_SET)
    expect(setHandler).toBeTruthy()
    await expect(setHandler!({}, 'model_strategy', 'localPrimary')).resolves.toBe(true)
    expect(state.writes).toEqual(['override:model_strategy:localPrimary'])

    state.reads.length = 0
    const getHandler = state.handlers.get(IPC.APP_CONFIG_GET)
    await getHandler!({}, 'model_strategy')
    expect(state.reads).toEqual(['effective:model_strategy'])
  })
})

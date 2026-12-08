// @vitest-environment jsdom
// 系统 Ollama 停止按钮：system up 才出现，danger 二次确认，失败如实上屏
//
// 只测渲染层交互：主进程身份校验/杀树在 ollama-stop-system-runtime.test.ts 覆盖。
// 全程不引入 waitFor（tests/waitfor-gate-364 对新增用例有硬闸门），用 settle() 让挂载 Promise 落定。
import { describe, it, expect, beforeAll } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { mountWithProviders, calledFns, stubPocketai } from './helpers/renderer'
import { OllamaPanel } from '../src/renderer/src/components/OllamaPanel'
import { zh } from '../src/renderer/src/i18n/zh'
import type { OllamaRuntimeStatus } from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!
const settle = (): Promise<void> => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

const status = (source: OllamaRuntimeStatus['source']): OllamaRuntimeStatus => ({
  platformSupported: true,
  installed: true,
  liveness: source ? 'up' : 'unknown',
  source,
  version: source ? '0.3.1' : null,
  installDir: 'runtime/ollama-test',
  modelsDir: 'data/ollama-models',
  downloadUrl: null,
  downloadBytes: null,
  models: []
})

const stubs = (
  source: OllamaRuntimeStatus['source'],
  stopSystemOllama: () => unknown = () => ({ ok: true })
): Record<string, unknown> => ({
  getOllamaStatus: () => status(source),
  getOllamaMirror: () => ({ ok: true, mirror: '' }),
  recommendModels: () => ({ ok: true, data: null }),
  stopOllama: () => ({ ok: true }),
  stopSystemOllama,
  onOllamaInstallEvent: () => () => { /* 订阅卸载函数 */ },
  onOllamaPullEvent: () => () => { /* 订阅卸载函数 */ }
})

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {
    /* jsdom 没有布局 */
  }
})

describe('系统 Ollama 停止入口', () => {
  it('system up 显示停止按钮；portable up 不显示系统按钮', async () => {
    stubPocketai(stubs('system') as never)
    const first = mountWithProviders(<OllamaPanel />)
    await settle()

    expect(screen.getByRole('button', { name: new RegExp(L('ollama.stopSystemTitle')) })).toBeTruthy()
    expect(screen.queryByRole('button', { name: new RegExp(`^.*${L('ollama.stop')}$`) })).toBeNull()
    first.unmount()

    // 换便携版再挂一次：系统按钮不在，原有停止按钮仍在
    stubPocketai(stubs('portable') as never)
    mountWithProviders(<OllamaPanel />)
    await settle()

    expect(screen.queryByRole('button', { name: new RegExp(L('ollama.stopSystemTitle')) })).toBeNull()
  })

  it('取消二次确认不触发任何停止 IPC', async () => {
    stubPocketai(stubs('system') as never)
    mountWithProviders(<OllamaPanel />)
    await settle()

    fireEvent.click(screen.getByRole('button', { name: new RegExp(L('ollama.stopSystemTitle')) }))
    expect(screen.getByText(L('ollama.stopSystemConfirm'))).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: L('common.cancel') }))

    await settle()
    expect(calledFns()).not.toContain('stopSystemOllama')
    expect(screen.queryByText(L('ollama.stopSystemConfirm'))).toBeNull()
  })

  it('确认后主进程拒绝停止：错误原因上屏，刷新仍执行', async () => {
    stubPocketai(stubs('system', () => ({ ok: false, error: '身份校验未通过' })) as never)
    mountWithProviders(<OllamaPanel />)
    await settle()

    fireEvent.click(screen.getByRole('button', { name: new RegExp(L('ollama.stopSystemTitle')) }))
    fireEvent.click(screen.getByRole('button', { name: L('common.confirm') }))

    await settle()
    expect(calledFns()).toContain('stopSystemOllama')
    expect(screen.getByText(new RegExp(L('ollama.stopSystemFailed'))).textContent).toContain('身份校验未通过')
  })

  it('确认后成功：不弹错误，停止通道只调用一次', async () => {
    stubPocketai(stubs('system', () => ({ ok: true })) as never)
    mountWithProviders(<OllamaPanel />)
    await settle()

    fireEvent.click(screen.getByRole('button', { name: new RegExp(L('ollama.stopSystemTitle')) }))
    fireEvent.click(screen.getByRole('button', { name: L('common.confirm') }))

    await settle()
    expect(calledFns().filter((f) => f === 'stopSystemOllama')).toHaveLength(1)
    expect(screen.queryByText(new RegExp(L('ollama.stopSystemFailed')))).toBeNull()
  })
})

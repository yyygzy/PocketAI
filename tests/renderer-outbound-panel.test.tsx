// @vitest-environment jsdom
// 出网清单面板（2c-2 只读版）渲染契约
//
// 清单由主进程注册表下发；这里钉住四件事：
//  - 四列表头（类别 / 当前地址 / 固定还是可配置 / 用途）
//  - 固定/可配置/运行时输入/环回/子进程五类在屏上的明确标注
//  - 配置型当前地址来自 IPC（不是写死文案），读取失败单独显示
//  - 只读清单 + 本地 CSV 导出按钮（导出走主进程保存，不改清单）
import { describe, it, expect } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { mountWithProviders, pocketaiCalls, stubPocketai } from './helpers/renderer'
import { OutboundPanel } from '../src/renderer/src/modules/settings/OutboundPanel'
import { zh } from '../src/renderer/src/i18n/zh'
import type { OutboundEntryView } from '../src/shared/types'

const entries: OutboundEntryView[] = [
  {
    id: 'model-providers',
    labelKey: 'outbound.entry.modelProviders',
    purposeKey: 'outbound.purpose.modelProviders',
    kind: 'configurable',
    endpoints: [],
    transport: 'fetch',
    configSource: 'providers.base_url',
    addresses: [{ label: '本地网关', value: 'https://gateway.example.com/v1' }]
  },
  {
    id: 'weather',
    labelKey: 'outbound.entry.weather',
    purposeKey: 'outbound.purpose.weather',
    kind: 'fixed',
    endpoints: ['https://api.open-meteo.com'],
    transport: 'safeFetch',
    configSource: '无（固定端点）',
    addresses: [{ label: '', value: 'https://api.open-meteo.com' }]
  },
  {
    id: 'web-fetch',
    labelKey: 'outbound.entry.webFetch',
    purposeKey: 'outbound.purpose.webFetch',
    kind: 'runtime-url',
    endpoints: [],
    transport: 'safeFetch',
    configSource: '运行时 URL（模型/用户输入）',
    addresses: []
  },
  {
    id: 'ollama-local',
    labelKey: 'outbound.entry.ollamaLocal',
    purposeKey: 'outbound.purpose.ollamaLocal',
    kind: 'local-loopback',
    endpoints: ['http://127.0.0.1:11434'],
    transport: 'fetch',
    configSource: '固定环回 127.0.0.1:11434',
    addresses: [{ label: '', value: 'http://127.0.0.1:11434' }]
  },
  {
    id: 'mcp-python-deps',
    labelKey: 'outbound.entry.mcpPythonDeps',
    purposeKey: 'outbound.purpose.mcpPythonDeps',
    kind: 'configurable',
    endpoints: [],
    transport: 'child-process',
    configSource: 'python_pip_index_url',
    addresses: [],
    resolveError: '数据库未就绪'
  }
]

describe('OutboundPanel', () => {
  it('渲染四列表头与五个类别标注', async () => {
    stubPocketai({ getOutboundEntries: () => entries })
    mountWithProviders(<OutboundPanel />)

    expect(await screen.findByText(zh['outbound.entry.modelProviders'])).toBeTruthy()
    expect(screen.getByText(zh['outbound.col.category'])).toBeTruthy()
    expect(screen.getByText(zh['outbound.col.address'])).toBeTruthy()
    expect(screen.getByText(zh['outbound.col.kind'])).toBeTruthy()
    expect(screen.getByText(zh['outbound.col.purpose'])).toBeTruthy()

    expect(screen.getByText(zh['outbound.kind.fixed'])).toBeTruthy()
    expect(screen.getAllByText(zh['outbound.kind.configurable']).length).toBeGreaterThan(0)
    expect(screen.getByText(zh['outbound.kind.local-loopback'])).toBeTruthy()
    expect(screen.getAllByText(zh['outbound.kind.runtime-url']).length).toBeGreaterThan(0)
  })

  it('配置型显示 IPC 传来的真实地址；运行时输入明确标注不可枚举', async () => {
    stubPocketai({ getOutboundEntries: () => entries })
    mountWithProviders(<OutboundPanel />)

    expect(await screen.findByText(/gateway\.example\.com/)).toBeTruthy()
    expect(screen.getAllByText(zh['outbound.runtimeNotice']).length).toBeGreaterThan(0)
  })

  it('环回明确标「不出网」，子进程明确说明由子进程发起', async () => {
    stubPocketai({ getOutboundEntries: () => entries })
    mountWithProviders(<OutboundPanel />)

    expect(await screen.findByText(zh['outbound.localOnly'])).toBeTruthy()
    expect(screen.getByText(zh['outbound.childProcess'])).toBeTruthy()
  })

  it('读取当前地址失败不伪装成未配置', async () => {
    stubPocketai({ getOutboundEntries: () => entries })
    mountWithProviders(<OutboundPanel />)

    expect(await screen.findByText(/数据库未就绪/)).toBeTruthy()
  })

  it('导出 CSV：调用主进程保存，成功后显示行数且不改清单', async () => {
    stubPocketai({
      getOutboundEntries: async () => [entries[0]!],
      exportOutboundEntries: async () => ({ ok: true, canceled: false, path: '/tmp/out.csv', exportedRows: 1 })
    })
    mountWithProviders(<OutboundPanel />)
    await screen.findByText(/gateway\.example\.com/)
    expect(screen.queryByTestId('outbound-export-done')).toBeNull()

    await act(async () => {
      fireEvent.click(screen.getByTestId('outbound-export-csv'))
    })
    const done = await screen.findByTestId('outbound-export-done')
    expect(done.textContent).toContain('1')
    expect(screen.getAllByText(/gateway\.example\.com/).length).toBeGreaterThan(0)
  })

  it('v2：面板提供可关闭的 allowlist 编辑器（默认关闭）', async () => {
    stubPocketai({ getOutboundEntries: () => entries })
    mountWithProviders(<OutboundPanel />)

    await screen.findByText(zh['outbound.entry.modelProviders'])
    const toggle = screen.getByTestId('outbound-policy-enabled') as HTMLInputElement
    expect(toggle.checked).toBe(false)
    expect(screen.getByTestId('outbound-policy-hosts')).toBeTruthy()
    expect(screen.getByTestId('outbound-policy-save')).toBeTruthy()
  })

  it('v2：保存时下发规范化的域名列表，不把空行/空格写进去', async () => {
    stubPocketai({
      getOutboundEntries: () => entries,
      getOutboundPolicy: () => ({ enabled: false, allowedHosts: [] }),
      setOutboundPolicy: (p: unknown) => p
    })
    mountWithProviders(<OutboundPanel />)

    fireEvent.click(await screen.findByTestId('outbound-policy-enabled'))
    fireEvent.change(screen.getByTestId('outbound-policy-hosts'), {
      target: { value: ' a.example.com \n b.example.com,\n' }
    })
    fireEvent.click(screen.getByTestId('outbound-policy-save'))

    expect(await screen.findByTestId('outbound-policy-saved')).toBeTruthy()
    const call = pocketaiCalls().find((c) => c.fn === 'setOutboundPolicy')
    expect(call?.args[0]).toEqual({ enabled: true, allowedHosts: ['a.example.com', 'b.example.com'] })
  })

  // V4-Iter-623：策略那一发读失败时草稿停在默认值（关闭＋空清单）——这时按保存会把默认值
  // 写回、抹掉真实的严格 allowlist。保存必须禁用（宁可重开面板重读，不许盲写；与 621② 同口径）。
  it('策略读失败（信封）：原因照说，保存禁用，一次 setOutboundPolicy 都不发', async () => {
    stubPocketai({
      getOutboundEntries: () => entries,
      getOutboundPolicy: () => ({ ok: false, error: '配置存储不可用' })
    })
    mountWithProviders(<OutboundPanel />)
    await screen.findByText(zh['outbound.entry.modelProviders'])
    expect(await screen.findByText(/配置存储不可用/)).toBeTruthy()
    expect((screen.getByTestId('outbound-policy-save') as HTMLButtonElement).disabled).toBe(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId('outbound-policy-save'))
    })
    expect(pocketaiCalls().some((c) => c.fn === 'setOutboundPolicy')).toBe(false)
  })

  it('策略读失败（reject）：同样点名并禁用保存', async () => {
    stubPocketai({
      getOutboundEntries: () => entries,
      getOutboundPolicy: () => Promise.reject(new Error('桥不通'))
    })
    mountWithProviders(<OutboundPanel />)
    await screen.findByText(zh['outbound.entry.modelProviders'])
    expect(await screen.findByText(/桥不通/)).toBeTruthy()
    expect((screen.getByTestId('outbound-policy-save') as HTMLButtonElement).disabled).toBe(true)
  })

  it('IPC 失败时显示失败原因，不渲染空表', async () => {
    stubPocketai({ getOutboundEntries: () => ({ ok: false, error: '主进程不可用' }) })
    mountWithProviders(<OutboundPanel />)

    expect(await screen.findByText(/主进程不可用/)).toBeTruthy()
    expect(screen.queryByText(zh['outbound.col.category'])).toBeNull()
  })
})

// 挂载初读与「用户编辑并保存」并发：初读回包若晚于保存回包到达，
// 它带的是保存前的老策略；整份写回草稿会把刚落库的 enabled/hosts 抹掉。
describe('OutboundPanel 挂载初读的迟到回包不覆盖已保存草稿', () => {
  it('保存先完成、初读后回包时草稿仍保留刚保存的值', async () => {
    let resolvePolicy!: (v: unknown) => void
    const pendingPolicy = new Promise<unknown>((r) => {
      resolvePolicy = r
    })
    stubPocketai({
      getOutboundEntries: () => entries,
      getOutboundPolicy: () => pendingPolicy,
      setOutboundPolicy: (p: unknown) => p
    })
    mountWithProviders(<OutboundPanel />)

    // 清单到货后面板才能交互；此刻初读策略仍挂起，草稿是默认关闭/空表
    await screen.findByText(zh['outbound.entry.modelProviders'])
    fireEvent.click(screen.getByTestId('outbound-policy-enabled'))
    fireEvent.change(screen.getByTestId('outbound-policy-hosts'), {
      target: { value: 'saved.example.com' }
    })
    fireEvent.click(screen.getByTestId('outbound-policy-save'))

    // 保存回包先落地
    expect(await screen.findByTestId('outbound-policy-saved')).toBeTruthy()
    expect((screen.getByTestId('outbound-policy-hosts') as HTMLTextAreaElement).value).toBe('saved.example.com')
    expect((screen.getByTestId('outbound-policy-enabled') as HTMLInputElement).checked).toBe(true)

    // 初读此时才回包，带的是老策略（关闭/空表）——不许把刚保存的草稿盖回去
    await act(async () => {
      resolvePolicy({ enabled: false, allowedHosts: [] })
      await Promise.resolve()
    })

    expect((screen.getByTestId('outbound-policy-hosts') as HTMLTextAreaElement).value).toBe('saved.example.com')
    expect((screen.getByTestId('outbound-policy-enabled') as HTMLInputElement).checked).toBe(true)
    expect(screen.getByTestId('outbound-policy-saved')).toBeTruthy()
  })
})

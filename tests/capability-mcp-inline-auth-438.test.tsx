// @vitest-environment jsdom
// 能力中心 MCP 授权迁入：详情页对自定义助手就地勾选工具，写回 assistant.toolPermissions。
// 四条判据：
//  ① 运行中且自定义助手 + 工具有效时，每个助手出现逐工具勾选（含选中态）；
//  ② 勾选/取消写 saveAssistant 的 toolPermissions 并集/差集，成功后按钮变选中态；
//  ③ 写失败只写独立 inline 脸，本地勾选不回退、不冒成功提示；
//  ④ 编辑器入口（data-mcp-authorize）保留，内置助手仍只有复制按钮。
// 不用 await waitFor：点击后一次 act(async) 冲掉微任务即同步断言，避免动 §364 的登记账本。
import { it, expect, beforeEach } from 'vitest'
import { fireEvent, screen, act } from '@testing-library/react'
import { mountWithProviders, stubPocketai, pocketaiCalls } from './helpers/renderer'
import { CapabilityCenter } from '../src/renderer/src/modules/skills/CapabilityCenter'
import { zh } from '../src/renderer/src/i18n/zh'
import type {
  AssistantRecord,
  McpServerRecord,
  McpServerRuntime,
  ToolPolicySnapshot
} from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!
const bodyText = (): string => document.body.textContent ?? ''
const MOUNT_BUDGET = { timeout: 8000, interval: 50 }

const SERVER = {
  id: 'm1',
  name: 'PROBE-MCP',
  transport: 'stdio',
  runtime: 'node',
  command: 'node',
  args: ['server.js'],
  env: {},
  url: null,
  headers: {},
  createdAt: 1,
  trustReadOnly: false,
  pythonPackages: []
} as unknown as McpServerRecord

const TOOL = {
  id: 'mcp:m1:probe_tool',
  name: 'probe_tool',
  source: 'mcp',
  mcpServerId: 'm1',
  permission: 'confirm',
  state: 'available',
  dynamic: false,
  reasons: []
}

const A1 = {
  id: 'a1',
  name: 'PROBE-助手',
  skillIds: [],
  isBuiltin: false,
  toolPermissions: []
} as unknown as AssistantRecord

const RUNNING = {
  ...SERVER,
  status: 'running',
  tools: [{ name: 'probe_tool', description: '探针' }],
  lastError: null
} as unknown as McpServerRuntime

const policyAll = (): ToolPolicySnapshot =>
  ({
    tools: [{ ...TOOL, granted: true }],
    shell: { enabled: false, policy: 'confirm', confirmReasons: [], denyReasons: [] },
    mcpStoppedServers: 0,
    assistant: { id: 'a1', name: 'PROBE-助手', icon: '⚡', tools: [{ ...TOOL, granted: true }] }
  }) as unknown as ToolPolicySnapshot

function mount(over: Record<string, (...a: any[]) => unknown> = {}) {
  stubPocketai({
    listSkills: () => [],
    listAssistants: () => [{ ...A1 }],
    listMcpServers: () => [SERVER],
    getMcpRuntimes: () => [RUNNING],
    getToolPolicy: () => policyAll(),
    listProviders: () => [],
    onMcpStatus: () => () => {},
    onMcpLog: () => () => {},
    saveAssistant: (a: AssistantRecord) => a,
    ...over
  })
  mountWithProviders(<CapabilityCenter onClose={() => {}} onChanged={async () => []} />)
}

async function openDetail(): Promise<void> {
  const card = await screen.findByText(SERVER.name, {}, MOUNT_BUDGET)
  fireEvent.click(card.closest('button')!)
}

const chipOf = (aId: string, toolId: string): HTMLButtonElement =>
  screen.getByTestId('capability-mcp-inline-auth').querySelector(
    `[data-mcp-tool-toggle="${aId}:${toolId}"]`
  ) as HTMLButtonElement

const lastSaved = (): AssistantRecord | undefined =>
  pocketaiCalls()
    .filter((c) => c.fn === 'saveAssistant')
    .at(-1)?.args[0] as AssistantRecord | undefined

beforeEach(() => {
  localStorage.clear()
  ;(Element.prototype as unknown as { scrollTo: () => void }).scrollTo = () => {}
})

it('运行中自定义助手出现逐工具勾选，默认未选中', async () => {
  mount()
  await openDetail()
  await screen.findByTestId('capability-mcp-inline-auth', {}, MOUNT_BUDGET)
  expect(chipOf('a1', 'mcp:m1:probe_tool')).not.toBeNull()
  expect(screen.getByTestId('capability-mcp-inline-auth').textContent).toContain('probe_tool')
  expect(chipOf('a1', 'mcp:m1:probe_tool').className).not.toContain('bg-[var(--color-surface-hover)]')
})

it('勾选写 saveAssistant 的 toolPermissions 并集，成功后按钮变选中态', async () => {
  mount()
  await openDetail()
  await screen.findByTestId('capability-mcp-inline-auth', {}, MOUNT_BUDGET)
  await act(async () => {
    fireEvent.click(chipOf('a1', 'mcp:m1:probe_tool'))
  })
  expect(lastSaved()?.toolPermissions).toContain('mcp:m1:probe_tool')
  expect(chipOf('a1', 'mcp:m1:probe_tool').className).toContain('bg-[var(--color-surface-hover)]')
})

it('取消勾选写 toolPermissions 差集', async () => {
  mount({
    listAssistants: () => [{ ...A1, toolPermissions: ['mcp:m1:probe_tool'] }]
  })
  await openDetail()
  await screen.findByTestId('capability-mcp-inline-auth', {}, MOUNT_BUDGET)
  await act(async () => {
    fireEvent.click(chipOf('a1', 'mcp:m1:probe_tool'))
  })
  expect(lastSaved()?.toolPermissions ?? []).not.toContain('mcp:m1:probe_tool')
  expect(chipOf('a1', 'mcp:m1:probe_tool').className).not.toContain('bg-[var(--color-surface-hover)]')
})

it('saveAssistant 失败只写 inline，本地勾选态不回退也不冒成功提示', async () => {
  mount({
    saveAssistant: () => ({ ok: false, error: '磁盘写入被拒' })
  })
  await openDetail()
  await screen.findByTestId('capability-mcp-inline-auth', {}, MOUNT_BUDGET)
  await act(async () => {
    fireEvent.click(chipOf('a1', 'mcp:m1:probe_tool'))
  })
  expect(bodyText()).toContain(L('cap.mcp.authFailed').replace('{msg}', '磁盘写入被拒'))
  // 失败后本地 assistant 没被替换，仍显示未选中
  expect(chipOf('a1', 'mcp:m1:probe_tool').className).not.toContain('bg-[var(--color-surface-hover)]')
})

it('编辑器入口保留，内置助手仍只有复制按钮', async () => {
  const builtin = {
    id: 'b1',
    name: 'PROBE-内置',
    skillIds: [],
    isBuiltin: true,
    toolPermissions: []
  } as unknown as AssistantRecord
  mount({
    listAssistants: () => [{ ...A1 }, builtin],
    listAvailableTools: () => []
  })
  await openDetail()
  await screen.findByTestId('capability-mcp-inline-auth', {}, MOUNT_BUDGET)
  const area = screen.getByTestId('capability-mcp-inline-auth')
  expect(area.querySelector('[data-mcp-authorize="a1"]')).not.toBeNull()
  expect(area.querySelector('[data-mcp-authorize="b1"]')).toBeNull()
  expect(document.querySelector('[data-mcp-copy-builtin="b1"]')).not.toBeNull()
})

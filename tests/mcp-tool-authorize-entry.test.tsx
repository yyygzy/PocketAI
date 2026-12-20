// @vitest-environment jsdom
// §4.3 MCP 工具级启停：McpPanel 每个 Server 的工具行都要有「去授权」入口，
// 点击复用能力中心那份写 assistant.toolPermissions 的逐工具勾选，不另建状态源。
// 不用 await waitFor：findBy* 自己等屏，避免动 §364 的登记账本。
import { it, expect } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { McpPanel } from '../src/renderer/src/modules/agent/mcp/McpPanel'
import { zh } from '../src/renderer/src/i18n/zh'
import type { AssistantRecord, ToolPolicySnapshot } from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!
const MOUNT_BUDGET = { timeout: 8000, interval: 50 }

const SERVER = {
  id: 'srv1',
  name: '探针服务',
  transport: 'stdio',
  runtime: 'binary',
  command: 'node',
  args: [],
  env: {},
  headers: {},
  enabled: true,
  readOnly: false,
  url: ''
}

const TOOL = {
  id: 'mcp:srv1:read_file',
  name: 'read_file',
  description: '读取指定路径的文件内容',
  parameters: { type: 'object', properties: {} },
  source: 'mcp' as const,
  permission: 'confirm' as const,
  mcpServerId: 'srv1',
  mcpAnnotations: { readOnlyHint: true }
}

const RUNTIME = [{ ...SERVER, status: 'running', tools: [TOOL], toolsTotal: 1, toolsHeldBack: 0, lastError: null }]

const A1 = {
  id: 'a1',
  name: 'PROBE-助手',
  skillIds: [],
  isBuiltin: false,
  toolPermissions: []
} as unknown as AssistantRecord

const policy = {
  tools: [{ ...TOOL, granted: false }],
  shell: { enabled: false, policy: 'confirm', confirmReasons: [], denyReasons: [] },
  mcpStoppedServers: 0,
  assistant: { id: 'a1', name: 'PROBE-助手', icon: '⚡', tools: [{ ...TOOL, granted: false }] }
} as unknown as ToolPolicySnapshot

it('工具行出现去授权入口，点击后落到能力中心的逐工具勾选', async () => {
  stubPocketai({
    listMcpServers: () => [SERVER],
    getMcpRuntimes: () => RUNTIME,
    listMcpCallLogs: () => ({ ok: true, logs: [] }),
    getMcpSitePolicy: () => ({ allowedHosts: [], allowOtherHosts: true }),
    onMcpStatus: () => () => {},
    onMcpLog: () => () => {},
    onPythonEnvEvent: () => () => {},
    getPythonPipSource: () => ({ ok: true, source: 'default', url: '' }),
    getAgentToolSurface: () => 'grouped',
    listSkills: () => [],
    listAssistants: () => [A1],
    listProviders: () => [],
    getToolPolicy: () => policy,
    saveAssistant: (a: AssistantRecord) => a
  })
  mountWithProviders(<McpPanel />)

  const entry = await screen.findByTestId('mcp-tool-authorize-entry', {}, MOUNT_BUDGET)
  expect(entry.textContent).toBe(L('cap.mcp.authorize'))
  expect(entry.getAttribute('title')).toBe(L('cap.mcp.authorizeTitle'))
  fireEvent.click(entry)

  const inlineAuth = await screen.findByTestId('capability-mcp-inline-auth', {}, MOUNT_BUDGET)
  expect(inlineAuth.textContent).toContain('read_file')
})

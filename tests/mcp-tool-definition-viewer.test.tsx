// U-02 验收 4：MCP 工具行必须有「完整定义」入口。
// 人话注解摘要之外，用户还能展开看 Server 自报的原始定义；outputSchema 只存指纹，界面注明不展示原文。
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { McpPanel } from '../src/renderer/src/modules/agent/mcp/McpPanel'
import { zh } from '../src/renderer/src/i18n/zh'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!

const RECORD = {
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
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: '绝对路径' } },
    required: ['path']
  },
  source: 'mcp' as const,
  permission: 'confirm' as const,
  mcpServerId: 'srv1',
  mcpAnnotations: { readOnlyHint: true }
}

const RUNTIME = [
  {
    ...RECORD,
    status: 'running',
    tools: [TOOL],
    toolsTotal: 1,
    toolsHeldBack: 0,
    lastError: null
  }
]

const stubs = (): Record<string, (...a: any[]) => unknown> => ({
  listMcpServers: () => [RECORD],
  getMcpRuntimes: () => RUNTIME,
  listMcpCallLogs: () => ({ ok: true, logs: [] }),
  getMcpSitePolicy: () => ({ allowedHosts: [], allowOtherHosts: true }),
  onMcpStatus: () => () => {
    /* 订阅卸载 */
  },
  onMcpLog: () => () => {
    /* 订阅卸载 */
  },
  onPythonEnvEvent: () => () => {
    /* 订阅卸载 */
  },
  getPythonPipSource: () => ({ ok: true, source: 'default', url: '' }),
  getAgentToolSurface: () => 'grouped'
})

describe('U-02 验收 4：工具完整定义入口', () => {
  it('默认收起；展开后展示原始定义，并注明 outputSchema 只参与指纹', async () => {
    stubPocketai(stubs())
    mountWithProviders(<McpPanel />)

    // 先展开服务器下的工具列表（工具行默认折叠在「N 个工具」之后）
    const toolsBtn = await waitFor(() => {
      const hit = screen
        .getAllByText((s) => s.includes(L('agent.nTools').replace('{n}', '1')))
        .find((e) => e.tagName === 'BUTTON')
      if (!hit) throw new Error('找不到工具列表展开按钮')
      return hit
    })
    fireEvent.click(toolsBtn)

    const toggle = await screen.findByTestId('mcp-tool-def-toggle-read_file')
    expect(toggle.textContent).toContain(L('agent.mcpToolDefShow'))
    expect(screen.queryByTestId('mcp-tool-def-read_file')).toBeNull()

    fireEvent.click(toggle)
    const def = screen.getByTestId('mcp-tool-def-read_file')
    // 原始定义四件套：name / description / inputSchema / annotations
    expect(def.textContent).toContain('read_file')
    expect(def.textContent).toContain('读取指定路径的文件内容')
    expect(def.textContent).toContain('"inputSchema"')
    expect(def.textContent).toContain('"readOnlyHint": true')
    // outputSchema 只存指纹的说明必须在（避免用户以为看到了全部）
    expect(document.body.textContent).toContain(L('agent.mcpToolDefNote'))
    expect(toggle.textContent).toContain(L('agent.mcpToolDefHide'))

    // 再点一次收回
    fireEvent.click(toggle)
    expect(screen.queryByTestId('mcp-tool-def-read_file')).toBeNull()
  })
})

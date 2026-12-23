// U-06 拖入即安装（面板级补全）：把 .mcpb 拖到 MCP 面板任意处 → 自动开弹窗并读取预览，
// 复用既有预览确认流与 SEC-6 pathToken（渲染层只传 File 对象，不传路径/字节）。
// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { McpPanel } from '../src/renderer/src/modules/agent/mcp/McpPanel'
import type { McpbManifest } from '../src/shared/mcpb'
import { zh } from '../src/renderer/src/i18n/zh'

function manifest(): McpbManifest {
  return {
    manifestVersion: '0.4.0',
    name: 'probe',
    displayName: '探针插件',
    version: '1.0.0',
    description: '一句话描述',
    longDescription: null,
    author: { name: '测试作者', email: '' },
    server: { type: 'node', entryPoint: 'index.js', mcpConfig: { command: 'node', args: ['index.js'], env: {} } },
    userConfig: {},
    tools: [],
    prompts: [],
    compatibility: { platforms: null, runtimes: null }
  }
}

const inspected = () => ({
  ok: true as const,
  pathToken: 'tok-panel',
  fileBytes: 1024,
  manifest: manifest(),
  platformSupported: true,
  previewLaunch: 'node index.js',
  warnings: [],
  signature: { status: 'unsigned' as const }
})

function baseStubs(inspectDroppedMcpb: (file: File) => unknown) {
  stubPocketai({
    listMcpServers: () => [],
    getMcpRuntimes: () => [],
    listMcpCallLogs: () => ({ ok: true, logs: [] }),
    onMcpStatus: () => () => {},
    onMcpLog: () => () => {},
    onPythonEnvEvent: () => () => {},
    getPythonPipSource: () => ({ ok: true, source: 'default', url: '' }),
    getAgentToolSurface: () => 'grouped',
    getMcpSitePolicy: () => ({ allowedHosts: [], allowOtherHosts: true }),
    inspectDroppedMcpb
  })
}

describe('McpPanel — 拖入 .mcpb 即安装（面板级）', () => {
  it('拖 .mcpb 到面板：出现拖入提示，松手后开弹窗自动读取预览', async () => {
    const inspectDroppedMcpb = vi.fn(async () => inspected())
    baseStubs(inspectDroppedMcpb)
    const dom = mountWithProviders(<McpPanel />)
    const root = dom.container.firstElementChild as HTMLElement

    fireEvent.dragEnter(root, { dataTransfer: { types: ['Files'] } })
    expect(dom.getByTestId('mcp-mcpb-panel-drop').textContent).toContain(zh['agent.mcpbPanelDropHint'])

    const file = new File(['x'], 'panel.mcpb')
    fireEvent.drop(root, { dataTransfer: { types: ['Files'], files: [file] } })
    expect(dom.queryByTestId('mcp-mcpb-panel-drop')).toBeNull()
    await waitFor(() =>
      expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-preview"]')).toBeTruthy()
    )
    expect(inspectDroppedMcpb).toHaveBeenCalledWith(file)
    expect(dom.baseElement.textContent).toContain('探针插件')
  })

  it('拖非 .mcpb 文件到面板：不读文件、不开弹窗，提示仅支持 .mcpb', async () => {
    const inspectDroppedMcpb = vi.fn(async () => inspected())
    baseStubs(inspectDroppedMcpb)
    const dom = mountWithProviders(<McpPanel />)
    const root = dom.container.firstElementChild as HTMLElement

    fireEvent.drop(root, { dataTransfer: { types: ['Files'], files: [new File(['a'], 'notes.txt')] } })
    await waitFor(() => expect(dom.baseElement.textContent).toContain(zh['agent.mcpbDropWrong']))
    expect(inspectDroppedMcpb).not.toHaveBeenCalled()
    expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-preview"]')).toBeNull()
  })

  it('反向对照：拖入提示随 dragLeave 消失，不留残影', () => {
    const inspectDroppedMcpb = vi.fn(async () => inspected())
    baseStubs(inspectDroppedMcpb)
    const dom = mountWithProviders(<McpPanel />)
    const root = dom.container.firstElementChild as HTMLElement
    fireEvent.dragEnter(root, { dataTransfer: { types: ['Files'] } })
    expect(dom.getByTestId('mcp-mcpb-panel-drop')).toBeTruthy()
    fireEvent.dragLeave(root, { dataTransfer: { types: ['Files'] } })
    expect(dom.queryByTestId('mcp-mcpb-panel-drop')).toBeNull()
  })
})

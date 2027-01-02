// @vitest-environment jsdom
// V4-Iter-625：连接器目录「重试连接」的 reject 面收口
//
// 修之前：handleRetry 只有 try/finally 没有 catch（handleInstall 有）——
// installPythonEnv / startMcpServer / loadRecords 任一 reject 都变成 unhandled rejection，
// busyId 静默复位，卡片上既不点名也不 toast，用户只看到按钮闪了一下。
import { describe, it, expect } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { McpCatalogModal } from '../src/renderer/src/modules/agent/mcp/McpCatalogModal'
import type { McpCatalogEntry, McpCatalogView } from '../src/shared/mcp-catalog'
import type { McpServerRecord } from '../src/shared/types'
import { zh } from '../src/renderer/src/i18n/zh'

const ZH = zh as unknown as Record<string, string>
const L = (k: string): string => ZH[k]!

const entry: McpCatalogEntry = {
  id: 'memory',
  title: '记忆图谱',
  name: 'memory',
  category: 'think',
  summary: '跨会话记住人物与事件',
  capabilities: ['记住人物与事件'],
  permissionNote: '只读写本地记忆数据',
  risk: 'low',
  draft: {
    name: 'memory',
    transport: 'stdio',
    runtime: 'node',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    env: {},
    url: null,
    headers: {},
    pythonPackages: []
  },
  source: 'builtin'
}

const catalogView: McpCatalogView = {
  entries: [entry],
  builtinCount: 1,
  remoteCount: 0,
  indexUrl: '',
  updatedAt: 0
}

const rec = (over: Partial<McpServerRecord> = {}): McpServerRecord => ({
  id: 'srv-1',
  name: 'memory',
  transport: 'stdio',
  runtime: 'node',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-memory'],
  env: {},
  url: null,
  headers: {},
  createdAt: 0,
  pythonPackages: [],
  trustReadOnly: false,
  catalogId: 'memory',
  ...over
})

function baseStubs(over: Record<string, (...a: any[]) => unknown> = {}): Record<string, (...a: any[]) => unknown> {
  return {
    listMcpCatalog: () => catalogView,
    listMcpCatalogTrustKeys: () => ({ ok: true, keys: [] }),
    listMcpServers: () => [rec()],
    getMcpRuntimes: () => [],
    onMcpStatus: () => () => {},
    ...over
  }
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10))
  })
}

async function mountAndRetry(stubs: Record<string, (...a: any[]) => unknown>): Promise<void> {
  stubPocketai(stubs)
  mountWithProviders(<McpCatalogModal onClose={() => {}} onChanged={() => {}} />)
  await flush()
  await act(async () => {
    fireEvent.click(screen.getByText(L('agent.catalogRetry')))
  })
  await flush()
}

describe('重试连接 reject（桥层抛出）：卡片点名原因，不静默', () => {
  it('startMcpServer reject ⇒ 显示连接失败原因，按钮复位可再点', async () => {
    await mountAndRetry(baseStubs({ startMcpServer: () => Promise.reject(new Error('桥断了')) }))
    const expected = L('agent.catalogStartFailed').replace('{msg}', '桥断了')
    expect(screen.getAllByText(expected).length).toBeGreaterThanOrEqual(1)
    // busy 复位：重试键仍在（不是永远转圈）
    expect(screen.getByText(L('agent.catalogRetry'))).toBeTruthy()
  })

  it('python 依赖安装 reject ⇒ 同样点名，不吞成 unhandled rejection', async () => {
    await mountAndRetry(
      baseStubs({
        listMcpServers: () => [rec({ runtime: 'python', pythonPackages: ['mcp-server-fetch==0.1.0'] })],
        installPythonEnv: () => Promise.reject(new Error('pip 桥断了'))
      })
    )
    const expected = L('agent.catalogStartFailed').replace('{msg}', 'pip 桥断了')
    expect(screen.getAllByText(expected).length).toBeGreaterThanOrEqual(1)
  })
})

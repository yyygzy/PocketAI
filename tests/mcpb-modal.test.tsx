// U-06 渲染层补缺口：McpMcpbModal 此前只有一处源码字符串断言，预览页 DOM 零挂载测试。
// 这里覆盖批次①预览（自申报 tools + user_config 表单 + SEC-2 命令行摊开）与批次③信任三态，
// 以及选文件 → 安装 → 结果页的真实组件流程（IPC 走 window.pocketai 桩）。
// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { McpMcpbModal } from '../src/renderer/src/modules/agent/mcp/McpMcpbModal'
import type { McpbManifest } from '../src/shared/mcpb'
import type { McpbSignatureResult } from '../src/main/mcp/mcpb-signature'
import { zh } from '../src/renderer/src/i18n/zh'

function manifest(over: Partial<McpbManifest> = {}): McpbManifest {
  return {
    manifestVersion: '0.4.0',
    name: 'probe',
    displayName: '探针插件',
    version: '1.0.0',
    description: '一句话描述',
    longDescription: null,
    author: { name: '测试作者', email: 'a@b.c' },
    server: { type: 'node', entryPoint: 'index.js', mcpConfig: { command: 'node', args: ['index.js'], env: {} } },
    userConfig: {},
    tools: [{ name: 'probe_alpha', description: '返回暗号' }],
    prompts: [],
    compatibility: { platforms: null, runtimes: null },
    ...over
  }
}

type Inspect = {
  ok: true
  pathToken: string
  fileBytes: number
  manifest: McpbManifest
  platformSupported: boolean
  previewLaunch: string
  warnings: string[]
  signature: McpbSignatureResult
}

function inspected(over: Partial<Inspect> = {}): Inspect {
  return {
    ok: true,
    pathToken: 'tok-1',
    fileBytes: 1024,
    manifest: manifest(),
    platformSupported: true,
    previewLaunch: 'node index.js',
    warnings: [],
    signature: { status: 'unsigned' },
    ...over
  }
}

/** 先 stub 一次 inspect 预览结果，再点“选择文件”把 Modal 推到预览页 */
async function openPreview(r: Inspect): Promise<ReturnType<typeof mountWithProviders>> {
  stubPocketai({ inspectMcpb: () => r })
  const dom = mountWithProviders(<McpMcpbModal onClose={() => {}} onInstalled={async () => {}} />)
  fireEvent.click(dom.getByTestId('mcp-mcpb-pick'))
  await waitFor(() => expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-preview"]')).toBeTruthy())
  return dom
}

describe('McpMcpbModal — 信任等级三态 DOM', () => {
  it('unsigned：无签名信封 → 显示未知来源警告，无 verified/untrusted 徽标', async () => {
    const dom = await openPreview(inspected({ signature: { status: 'unsigned' } }))
    expect(dom.baseElement.textContent).toContain(zh['agent.mcpbUntrustedWarning'])
    expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-sig-verified"]')).toBeNull()
    expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-sig-untrusted"]')).toBeNull()
  })

  it('verified：绿条展示 keyId + 指纹前 16 位', async () => {
    const dom = await openPreview(inspected({
      signature: { status: 'verified', keyId: 'pub-1', fingerprint: 'a'.repeat(64) }
    }))
    const badge = dom.baseElement.querySelector('[data-testid="mcp-mcpb-sig-verified"]')
    expect(badge).toBeTruthy()
    expect(badge!.textContent).toContain('pub-1')
    expect(badge!.textContent).toContain('a'.repeat(16))
    expect(badge!.textContent).not.toContain('a'.repeat(17))
  })

  it('untrusted：黄条明示未验证来源 + keyId', async () => {
    const dom = await openPreview(inspected({
      signature: { status: 'untrusted', keyId: 'unknown-key' }
    }))
    const badge = dom.baseElement.querySelector('[data-testid="mcp-mcpb-sig-untrusted"]')
    expect(badge).toBeTruthy()
    expect(badge!.textContent).toContain('unknown-key')
  })
})

describe('McpMcpbModal — 预览页自申报口径与表单', () => {
  it('自申报 tools 摊开并明确标注“自报”（不能说成该包只有这些工具）', async () => {
    const dom = await openPreview(inspected())
    expect(dom.baseElement.textContent).toContain('probe_alpha')
    expect(dom.baseElement.textContent).toContain('返回暗号')
    expect(dom.baseElement.textContent).toContain(zh['agent.mcpbToolsDisclaimer'])
  })

  it('SEC-2：启动命令原样摊开在预览页', async () => {
    const dom = await openPreview(inspected({ previewLaunch: 'node /abs/path/index.js --flag' }))
    expect(dom.baseElement.textContent).toContain('node /abs/path/index.js --flag')
  })

  it('user_config：默认值预填、sensitive 不预填且输入框为 password', async () => {
    const dom = await openPreview(inspected({
      manifest: manifest({
        userConfig: {
          token: { type: 'string', title: '令牌', description: 'API 令牌', default: 'should-not-fill', sensitive: true },
          title: { type: 'string', title: '标题', description: '显示名', default: '默认标题' }
        }
      })
    }))
    const inputs = dom.baseElement.querySelectorAll('input')
    const pwd = Array.from(inputs).find((el) => el.getAttribute('type') === 'password')
    expect(pwd).toBeTruthy()
    expect((pwd as HTMLInputElement).value).toBe('')
    const text = Array.from(inputs).find((el) => el.getAttribute('type') === 'text')
    expect((text as HTMLInputElement).value).toBe('默认标题')
  })

  it('平台不匹配：安装按钮禁用，不会误装', async () => {
    const dom = await openPreview(inspected({ platformSupported: false }))
    expect(dom.baseElement.textContent).toContain(zh['agent.mcpbPlatformMismatch'])
    const install = dom.getByTestId('mcp-mcpb-install') as HTMLButtonElement
    expect(install.disabled).toBe(true)
  })
})

describe('McpMcpbModal — 拖入即安装（U-06）', () => {
  function dropFile(dom: ReturnType<typeof mountWithProviders>, name = 'probe.mcpb') {
    const file = new File(['x'], name, { type: 'application/octet-stream' })
    const zone = dom.getByTestId('mcp-mcpb-dropzone')
    fireEvent.dragEnter(zone)
    fireEvent.drop(zone, { dataTransfer: { files: [file] } })
    return file
  }

  it('拖入 .mcpb：只把 File 交给 inspectDroppedMcpb，复用预览页，之后安装走同一 token', async () => {
    const inspectDroppedMcpb = vi.fn(() => inspected())
    const installMcpb = vi.fn(() => ({
      ok: true as const,
      serverName: 'dropped-1',
      bundleDir: '/bundles/dropped-1',
      launch: { command: 'node', args: ['index.js'], env: {} },
      warnings: []
    }))
    stubPocketai({ inspectDroppedMcpb, installMcpb })
    const dom = mountWithProviders(<McpMcpbModal onClose={() => {}} onInstalled={async () => {}} />)
    expect(dom.baseElement.textContent).toContain(zh['agent.mcpbDropHint'])

    const file = dropFile(dom)
    await waitFor(() => expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-preview"]')).toBeTruthy())
    // SEC-6：渲染层只传 File 对象，绝不读路径/字节
    expect(inspectDroppedMcpb).toHaveBeenCalledWith(file)

    fireEvent.click(dom.getByTestId('mcp-mcpb-install'))
    await waitFor(() => expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-install-result"]')).toBeTruthy())
    expect(installMcpb).toHaveBeenCalledWith('tok-1', {})
  })

  it('拖入的文件主进程拒绝（ok:false）：不进预览页，错误交给 toast', async () => {
    stubPocketai({ inspectDroppedMcpb: () => ({ ok: false, error: '仅支持拖入 .mcpb 插件包文件' }) })
    const dom = mountWithProviders(<McpMcpbModal onClose={() => {}} onInstalled={async () => {}} />)
    dropFile(dom, 'wrong.txt')
    await waitFor(() => expect(dom.getByTestId('mcp-mcpb-pick').hasAttribute('disabled')).toBe(false))
    expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-preview"]')).toBeNull()
  })

  it('拖入读取中不重复触发 inspect', async () => {
    let resolveFirst!: (v: Inspect) => void
    const first = new Promise<Inspect>((r) => { resolveFirst = r })
    const inspectDroppedMcpb = vi.fn(() => first)
    stubPocketai({ inspectDroppedMcpb })
    const dom = mountWithProviders(<McpMcpbModal onClose={() => {}} onInstalled={async () => {}} />)
    dropFile(dom)
    fireEvent.drop(dom.getByTestId('mcp-mcpb-modal'), { dataTransfer: { files: [new File(['y'], 'second.mcpb')] } })
    expect(inspectDroppedMcpb).toHaveBeenCalledTimes(1)
    resolveFirst(inspected())
    await waitFor(() => expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-preview"]')).toBeTruthy())
  })

  it('多文件拖入时优先取 .mcpb（杂文件排前面不浪费一次拖入）', async () => {
    const inspectDroppedMcpb = vi.fn(() => inspected())
    stubPocketai({ inspectDroppedMcpb })
    const dom = mountWithProviders(<McpMcpbModal onClose={() => {}} onInstalled={async () => {}} />)
    const zone = dom.getByTestId('mcp-mcpb-dropzone')
    const wrong = new File(['a'], 'readme.txt')
    const good = new File(['b'], 'PROBE.MCPB')
    fireEvent.drop(zone, { dataTransfer: { files: [wrong, good] } })
    await waitFor(() => expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-preview"]')).toBeTruthy())
    expect(inspectDroppedMcpb).toHaveBeenCalledWith(good)
  })

  it('面板级传入 droppedFile：挂载即自动 inspect，并通知父级清空一次', async () => {
    const inspectDroppedMcpb = vi.fn(() => inspected())
    const onDropConsumed = vi.fn()
    stubPocketai({ inspectDroppedMcpb })
    const file = new File(['x'], 'panel.mcpb')
    const dom = mountWithProviders(
      <McpMcpbModal
        droppedFile={file}
        onDropConsumed={onDropConsumed}
        onClose={() => {}}
        onInstalled={async () => {}}
      />
    )
    await waitFor(() => expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-preview"]')).toBeTruthy())
    expect(inspectDroppedMcpb).toHaveBeenCalledWith(file)
    expect(onDropConsumed).toHaveBeenCalledTimes(1)
  })

  it('拖动文本（types 只有 text/plain）不被当成文件拖入，不触发 inspect', () => {
    const inspectDroppedMcpb = vi.fn(() => inspected())
    stubPocketai({ inspectDroppedMcpb })
    const dom = mountWithProviders(<McpMcpbModal onClose={() => {}} onInstalled={async () => {}} />)
    const zone = dom.getByTestId('mcp-mcpb-dropzone')
    fireEvent.dragEnter(zone, { dataTransfer: { types: ['text/plain'] } })
    fireEvent.drop(zone, { dataTransfer: { types: ['text/plain'], files: [new File(['t'], 'x.txt')] } })
    expect(inspectDroppedMcpb).not.toHaveBeenCalled()
  })
})

describe('McpMcpbModal — 选文件 → 安装 → 结果页', () => {
  it('点确认把 pathToken 与表单值原样交给 installMcpb，成功回调与结果页都到位', async () => {
    const installMcpb = vi.fn(() => ({
      ok: true as const,
      serverName: 'probe-1',
      bundleDir: '/bundles/probe-1',
      launch: { command: 'node', args: ['index.js'], env: {} },
      warnings: []
    }))
    const onInstalled = vi.fn(async () => {})
    stubPocketai({
      inspectMcpb: () => inspected({
        manifest: manifest({ userConfig: { token: { type: 'string', title: '令牌', description: '令牌' } } })
      }),
      installMcpb
    })
    const dom = mountWithProviders(<McpMcpbModal onClose={() => {}} onInstalled={onInstalled} />)
    fireEvent.click(dom.getByTestId('mcp-mcpb-pick'))
    await waitFor(() => expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-preview"]')).toBeTruthy())

    const input = dom.baseElement.querySelector('input[type="text"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'secret-xyz' } })
    fireEvent.click(dom.getByTestId('mcp-mcpb-install'))

    await waitFor(() => expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-install-result"]')).toBeTruthy())
    // SEC-6：只传一次性令牌，绝不把绝对路径回传渲染层
    expect(installMcpb).toHaveBeenCalledWith('tok-1', { token: 'secret-xyz' })
    expect(onInstalled).toHaveBeenCalledTimes(1)
    expect(dom.baseElement.textContent).toContain('probe-1')
  })

  it('inspect 失败（ok:false）不进预览页，错误交给 toast', async () => {
    stubPocketai({ inspectMcpb: () => ({ ok: false, error: '包已损坏' }) })
    const dom = mountWithProviders(<McpMcpbModal onClose={() => {}} onInstalled={async () => {}} />)
    fireEvent.click(dom.getByTestId('mcp-mcpb-pick'))
    await waitFor(() => expect(dom.getByTestId('mcp-mcpb-pick').hasAttribute('disabled')).toBe(false))
    expect(dom.baseElement.querySelector('[data-testid="mcp-mcpb-preview"]')).toBeNull()
  })
})

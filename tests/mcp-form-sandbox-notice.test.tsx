// @vitest-environment jsdom
// U-01 第一步：stdio 表单的「沙箱边界」可见提示。
// cwd 隔离与 env 危险键拦截是软边界，没有 OS 级隔离——这条边界必须让用户在
// 配置 Server 时看到，而不是只躺在审计文档里。钉住三点：
//   1) stdio 表单显示沙箱边界说明；
//   2) http 表单没有这块（http 无子进程沙箱概念，URL 另有出网策略）；
//   3) 文案如实声明"无 OS 级文件/网络隔离"，不许写成"已隔离"。
// v91 遗留：迁移后的 portable 记录 command 可能还是旧绝对路径；下拉回显必须由
// interpreterRef 派生，而不是拿这条 stale command 去匹配 option。
import { describe, it, expect, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { McpForm } from '../src/renderer/src/modules/agent/mcp/McpForm'
import { zh as ZH } from '../src/renderer/src/i18n/zh'

const TITLE = ZH['agent.f.sandboxTitle']
const HINT = ZH['agent.f.sandboxHint']

beforeEach(() => {
  stubPocketai({})
})

describe('McpForm 沙箱边界提示', () => {
  it('stdio 表单显示沙箱边界说明，且文案如实声明无 OS 级隔离', () => {
    mountWithProviders(<McpForm initial={{ name: 'demo', transport: 'stdio', command: 'node' }} onCancel={() => {}} onSaved={() => {}} />)
    expect(screen.getByTestId('mcp-sandbox-notice')).toBeTruthy()
    expect(screen.getByText(TITLE)).toBeTruthy()
    expect(screen.getByText(HINT).textContent).toContain('没有操作系统级文件/网络隔离')
    expect(HINT).toContain('危险环境变量键会被拒收')
    expect(HINT).not.toContain('白名单')
  })

  it('http 表单不显示沙箱边界块', () => {
    mountWithProviders(<McpForm initial={{ name: 'demo', transport: 'http' }} onCancel={() => {}} onSaved={() => {}} />)
    expect(screen.queryByTestId('mcp-sandbox-notice')).toBeNull()
  })
})

describe('McpForm 便携解释器回显', () => {
  it('portable + 旧绝对路径 command：下拉仍回显便携项，而不是空白或旧路径', async () => {
    stubPocketai({
      listPythonRuntimes: () => [],
      getPythonAutoProvision: () => false
    })
    mountWithProviders(
      <McpForm
        initial={{
          name: 'migrated',
          transport: 'stdio',
          runtime: 'python',
          interpreterRef: 'portable',
          command: '/old/mount/runtime/python-win32-x64/python/python.exe'
        }}
        onCancel={() => {}}
        onSaved={() => {}}
      />
    )
    // 自绘下拉：当前值就是触发器上的文字，'portable' 对应「便携 Python…」那条文案
    const select = (await screen.findByTestId('mcp-python-interpreter')) as HTMLButtonElement
    expect(select.textContent).toContain(ZH['agent.f.pythonPortable'])
  })
})

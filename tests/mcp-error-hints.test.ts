// U-09 剩余档：humanizeMcpStartError 新增分支——旧 HTTP+SSE 拒绝路径、协议定案文案放行
import { describe, it, expect } from 'vitest'
import { humanizeMcpStartError } from '../src/main/mcp/error-hints'

describe('humanizeMcpStartError — U-09 剩余档分支', () => {
  it('http 形态 + HTTP 405/404 → 提示旧 HTTP+SSE 已废弃（含迁移窗口），不被 npm E404 判据吞掉', () => {
    const out = humanizeMcpStartError('POST https://x/mcp 405 (Method Not Allowed)', {
      transport: 'http',
      command: ''
    })
    expect(out).toContain('HTTP+SSE')
    expect(out).toContain('12 个月')
    expect(out).toContain('可能')

    const out404 = humanizeMcpStartError('request failed with status code 404', {
      transport: 'http',
      command: ''
    })
    expect(out404).toContain('Streamable HTTP')
  })

  it('stdio 形态的 404 保持既有包不存在判据，不受新分支影响', () => {
    const out = humanizeMcpStartError('npm error 404 not found: @some/pkg', {
      transport: 'stdio',
      command: 'npx'
    })
    expect(out).toContain('软件包')
    expect(out).not.toContain('HTTP+SSE')
  })

  it('协议定案文案原样放行：版本不匹配 / 无状态 / MRTR', () => {
    const mismatch = '连接器协议版本不匹配：它宣告 v9，本端支持 2026-07-28 / 2024-11-05。请更新该连接器服务端。'
    expect(humanizeMcpStartError(mismatch)).toBe(mismatch)
    const stateless =
      '该连接器只支持无状态 MCP（2026-07-28：不再提供 initialize 握手，改用 server/discover），当前版本客户端暂不支持这种形态。'
    expect(humanizeMcpStartError(stateless)).toBe(stateless)
    const mrtr = '该连接器在工具调用中请求补充信息（MCP MRTR input_required：elicitation），当前版本暂不支持自动应答。'
    expect(humanizeMcpStartError(mrtr)).toBe(mrtr)
  })
})

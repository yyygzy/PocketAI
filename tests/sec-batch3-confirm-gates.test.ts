// 体检第三批 E1/E2/E3 主进程闸门契约测试。
// 这几处改动都发生在 IPC/Agent 主链路，运行期要完整拉起 Electron/MCP 成本很高；
// 这里锁定"确认/拒绝闸门必须存在且位于危险动作之前"的源码契约，配套真实链路测试见
// agent-delegation-real-chain.test.ts。
// @vitest-environment node
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

function src(rel: string): string {
  return fs.readFileSync(path.join(__dirname, '..', 'src', 'main', rel), 'utf8')
}

describe('体检第三批：主进程高危动作闸门', () => {
  it('E1 委派拦截前必须同时过 asChild 与 classification deny 两道闸门', () => {
    const engine = src('agent/engine.ts')
    expect(engine).toMatch(/if \(!ctx\.asChild && classification\.decision !== 'deny'\)/)
    expect(engine).toMatch(/DELEGATION_CHILD_FORBIDDEN/)
  })

  it('E2 forceConfirm 工具必须由主进程按 MCP 缓存定义独立复核并弹原生确认', () => {
    const mcp = src('ipc/handlers/mcp.ts')
    expect(mcp).toMatch(/manualRunNeedsConfirm\(mcpManager\.listRuntimes\(\), args\.serverId, args\.toolName\)/)
    expect(mcp).toMatch(/forceConfirm === true/)
    expect(mcp).toMatch(/dialog\.showMessageBox/)
    expect(mcp).toMatch(/response !== 1.*canceled/s)
    // 闸门必须出现在真正执行之前
    expect(mcp.indexOf('dialog.showMessageBox')).toBeLessThan(mcp.indexOf('mcpManager.callTool'))
  })

  it('E3 清空翻译历史必须由主进程确认后才调用 historyClear', () => {
    const translate = src('ipc/handlers/translate.ts')
    // 第二个参数是渲染端传入的界面语言（清空确认框四语本地化），闸门本身不变
    expect(translate).toMatch(/IPC\.TRANSLATION_CLEAR, async \(e(?:,[^)]*)?\)/)
    expect(translate).toMatch(/dialog\.showMessageBox/)
    expect(translate).toMatch(/response !== 1/)
    expect(translate.indexOf('dialog.showMessageBox')).toBeLessThan(translate.indexOf('translationRepo.historyClear()'))
  })
})

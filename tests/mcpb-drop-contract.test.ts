// U-06 拖入即安装：路径传递的安全契约（体检-2026 SEC-6）。
// 运行期要拉起 Electron + 真实 File 拖拽成本高，这里锁定源码级不变量：
// ① 渲染层只把 OS 拖入的 File 交给 preload，绝不传路径字符串；
// ② 路径还原只在 preload 用 webUtils.getPathForFile 完成（electron 权限内）；
// ③ 主进程受理入口补 dialog filter 缺失的扩展名/realpath 校验；
// ④ inspect 结果里的原始 path 被显式剥掉，渲染端只拿预览数据 + 一次性 pathToken；
// ⑤ install 仍复用同一个 mcpb.install pathToken，两段式不被绕过。
// @vitest-environment node
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { readPreloadSource } from './helpers/preload-source'

function src(rel: string): string {
  return fs.readFileSync(path.join(__dirname, '..', 'src', rel), 'utf8')
}

describe('U-06 拖入即安装：SEC-6 路径传递契约', () => {
  const preload = readPreloadSource()
  const handler = src('main/ipc/handlers/mcp.ts')
  const modal = src('renderer/src/modules/agent/mcp/McpMcpbModal.tsx')

  it('preload 用 webUtils.getPathForFile 还原拖入 File 的路径，入口只接 File 不接字符串路径', () => {
    expect(preload).toMatch(/webUtils\.getPathForFile\(file\)/)
    expect(preload).toMatch(/inspectDroppedMcpb:\s*\(file:\s*File\)/)
    // 空串（JS 构造的伪 File）fail-closed
    expect(preload).toMatch(/if \(!filePath\).*ok:\s*false.*error/s)
  })

  it('主进程受理入口扩展名 + realpath 校验都在 inspectMcpbFile 之前', () => {
    expect(handler).toMatch(/MCP_MCPB_INSPECT_DROPPED/)
    const ext = handler.indexOf(".extname(filePath).toLowerCase() !== '.mcpb'")
    const rp = handler.indexOf('fs.realpathSync(filePath)')
    const inspect = handler.indexOf('inspectMcpbFile(real)')
    expect(ext).toBeGreaterThanOrEqual(0)
    expect(rp).toBeGreaterThanOrEqual(0)
    expect(inspect).toBeGreaterThanOrEqual(0)
    expect(ext).toBeLessThan(rp)
    expect(rp).toBeLessThan(inspect)
  })

  it('inspect 结果的原始 path 被显式剥掉，只回预览数据 + 一次性 pathToken', () => {
    expect(handler).toMatch(/const \{ path: _rawPath, \.\.\.preview \} = inspected/)
    expect(handler).toMatch(/\{ \.\.\.preview, pathToken: issuePathToken\(real, 'mcpb\.install'\) \}/)
  })

  it('选文件入口（MCP_MCPB_INSPECT）同样剥 path，不把本机路径回给渲染端', () => {
    const dialogInspect = handler.slice(handler.indexOf('IPC.MCP_MCPB_INSPECT,'), handler.indexOf('IPC.MCP_MCPB_INSPECT_DROPPED'))
    expect(dialogInspect).toMatch(/const \{ path: _rawPath, \.\.\.preview \} = inspected/)
    expect(dialogInspect).toMatch(/\{ \.\.\.preview, pathToken: issuePathToken\(filePaths\[0\]!, 'mcpb\.install'\) \}/)
    expect(dialogInspect).not.toMatch(/return inspected\.ok \? \{ \.\.\.inspected/)
  })

  it('渲染层拖入只传 File 对象，不读路径 / 不读字节', () => {
    expect(modal).toMatch(/onDrop=\{\(e\) => void handleDrop\(e\)\}/)
    expect(modal).toMatch(/inspectDroppedMcpb\(file\)/)
    //  forbid 拖拽事件里读路径或读字节（SEC-6）
    const handleDrop = modal.slice(modal.indexOf('const handleDrop'), modal.indexOf('const handleInstall'))
    expect(handleDrop).not.toMatch(/getPathForFile/)
    expect(handleDrop).not.toMatch(/readAsDataURL|readAsArrayBuffer|FileReader/)
  })

  it('拖入与选文件两条入口都落到同一个 installMcpb(pathToken, values) 收口', () => {
    expect(modal).toMatch(/installMcpb\(inspected\.pathToken, values\)/)
  })

  it('面板级拖入补全：McpPanel 接管 .mcpb 拖入 → 开弹窗传 droppedFile，同样不碰路径/字节', () => {
    const panel = src('renderer/src/modules/agent/mcp/McpPanel.tsx')
    expect(panel).toMatch(/onDrop=\{handlePanelDrop\}/)
    expect(panel).toMatch(/endsWith\('\.mcpb'\)/)
    expect(panel).toMatch(/setMcpbDropFile\(mcpb\)/)
    expect(panel).toMatch(/droppedFile=\{mcpbDropFile\}/)
    const dropSlice = panel.slice(panel.indexOf('const handlePanelDrop'), panel.indexOf('return ('))
    expect(dropSlice).not.toMatch(/getPathForFile|readAsDataURL|readAsArrayBuffer|FileReader/)
  })

  it('弹窗接受 droppedFile 初始文件并回调 onDropConsumed，文本拖拽不拦截', () => {
    expect(modal).toMatch(/droppedFile\?: File \| null/)
    expect(modal).toMatch(/onDropConsumed\?\.\(\)/)
    expect(modal).toMatch(/runDroppedInspect\(droppedFile\)/)
    expect(modal).toMatch(/if \(!isFileDrag\(e\)\) return/)
  })
})

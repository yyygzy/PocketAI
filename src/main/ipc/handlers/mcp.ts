// MCP Server IPC + Python 依赖环境（venv/pip）+ 便携 Python 运行时
import fs from 'node:fs'
import path from 'node:path'
import { dialog, BrowserWindow } from 'electron'
import { IPC } from '../../../shared/types'
import type { McpServerRecord, PythonPipSource } from '../../../shared/types'
import { mcpServerRepo } from '../../db/repositories/mcp-server.repo'
import { mcpCallLogRepo } from '../../db/repositories/mcp-call-log.repo'
import { securityEventRepo } from '../../db/repositories/security-event.repo'
import { createLogger } from '../../logger'
import { mcpManager } from '../../mcp/manager'
import { getMcpSitePolicy, saveMcpSitePolicy } from '../../mcp/outbound-policy'
import { pythonEnvService, getPipSource, setPipSource } from '../../mcp/python-env'
import { listPythonRuntimes, downloadPortablePython } from '../../python-runtime'
import { listNodeRuntimes, downloadPortableNode } from '../../node-runtime'
import { isBuiltinNodeEnabled, setBuiltinNodeEnabled } from '../../mcp/builtin-node-switch'
import {
  isAutoProvisionEnabled,
  setAutoProvisionEnabled
} from '../../mcp/python-auto-provision'
import { broadcast } from '../broadcast'
import { safeHandle, errMsg, argsSchema, z } from '../safe-handle'
import { mcpOauthManualConfigSchema, type McpOauthManualConfig } from '../../../shared/mcp-oauth'
import {
  mcpCatalogTrustKeyInputSchema,
  type McpCatalogTrustKeyInput
} from '../../../shared/mcp-catalog-trust'
import { writeFileAtomicSync } from '../../files/atomic-write'
import {
  mcpServerSaveSchema,
  pythonPipSourceSchema,
  mcpCallToolSchema,
  mcpCallLogServerIdSchema,
  mcpCallLogLimitSchema,
  mcpSitePolicySchema
} from '../../../shared/schemas/mcp'
import { idSchema } from '../../../shared/schemas/providers'
import { stringifyMcpResult, mcpResultIsError, toolRegistry } from '../../tools/registry'
import { buildMcpExportPayload } from '../../../shared/mcp-export'
import { buildMcpPackageFile, MCP_MAX_IMPORT_BYTES } from '../../mcp/mcp-package'
import { importMcpPackageText } from '../../mcp/mcp-import-service'
import { inspectMcpbFile, installMcpbFile } from '../../mcp/mcpb-install'
import { issuePathToken, peekPathToken, dropPathToken } from '../dialog-path-token'
import { safeFileName } from '../../../shared/export-markdown'
import { maskSecretMap } from '../../../shared/secret-mask'
import {
  issueRevealToken,
  consumeRevealToken,
  revealCooldownOk,
  markRevealDone,
  CREDENTIAL_REVEAL_KIND
} from '../credential-reveal'
import type { McpServerRuntime } from '../../../shared/types'

const log = createLogger('mcp')

/**
 * PERF-10：工具面失效是**性能优化的可选副作用**，不能改变 IPC 的业务结果。
 * 真机上 toolRegistry 一定在；只验桥接形状的测试会把 registry 桩成仅含两个纯函数，
 * 那时访问 toolRegistry 会抛 TypeError——fail-open，让「删库成功」的语义原样返回。
 * 真机若失效本身抛错也同理吞掉：最坏情况是当前帧沿用旧工具面，帧结束即清，
 * 而 mcpManager 的状态事件还会再兜一次失效。
 */
/**
 * 体检第三批 E2：手动试运行的确认不能只信渲染端。
 * 渲染端那道 askConfirm 是体验层，被注入的渲染进程可以直接调 IPC 绕过它。
 * 这里按主进程自己缓存的工具定义（entry.tools 里烤好的 forceConfirm，含 U-02 定义变更
 * 临时抬升的那一种）独立判一次；查不到就 fail-open=false——那是 callTool 自己会报的
 * 「未运行/无此工具」，不该由确认层替它挡一个假的确认框。
 */
export function manualRunNeedsConfirm(
  runtimes: Array<{ id: string; tools: Array<{ name: string; forceConfirm?: boolean }> }>,
  serverId: string,
  toolName: string
): boolean {
  const server = runtimes.find((r) => r.id === serverId)
  if (!server) return false
  return server.tools.some((t) => t.name === toolName && t.forceConfirm === true)
}

function invalidateToolSurface(): void {
  try {
    toolRegistry.invalidate()
  } catch {
    // 故意静默：失效失败既不回滚写库，也不把 {ok:true} 改成 {ok:false}
  }
}

// 凭据收口：env/headers 出 IPC 一律掩码（列表/表单/运行时状态都带完整 record）。
// 需要查看或编辑真实值时由用户显式走 MCP_SERVER_REVEAL_SECRETS；
// 保存时掩码占位按原值回填，见 mcp-server.repo.save。
function maskMcpRecord(r: McpServerRecord): McpServerRecord {
  return { ...r, env: maskSecretMap(r.env), headers: maskSecretMap(r.headers) }
}

function maskRuntime(rt: McpServerRuntime): McpServerRuntime {
  return { ...rt, env: maskSecretMap(rt.env), headers: maskSecretMap(rt.headers) }
}

type McpOauthService = typeof import('../../mcp/oauth/service').mcpOauthService

let oauthStatusWired = false

/** 懒加载 OAuth 服务，并只在第一次接上状态广播（token 永不出主进程，只广播脱敏视图） */
async function getOAuthService(): Promise<McpOauthService> {
  const { mcpOauthService } = await import('../../mcp/oauth/service')
  if (!oauthStatusWired) {
    oauthStatusWired = true
    mcpOauthService.setOnStatus((view) => broadcast(IPC.MCP_OAUTH_STATUS_EVENT, view))
  }
  return mcpOauthService
}

export function registerMcpHandlers(): void {
  safeHandle(IPC.MCP_SERVER_LIST, () => mcpServerRepo.list().map(maskMcpRecord))

  // 站点级出网约束（全局一条，存 app_config）：只管 MCP HTTP 传输能不能连某个 host。
  // 不参与工具授权（那是逐工具 confirm / trustReadOnly 的事），也不另造域名清单。
  safeHandle(IPC.MCP_SITE_POLICY_GET, () => getMcpSitePolicy())
  safeHandle(
    IPC.MCP_SITE_POLICY_SET,
    (_e, policy: unknown) => saveMcpSitePolicy(policy),
    argsSchema(mcpSitePolicySchema)
  )

  // 导出全部配置为标准 mcpServers JSON：默认脱敏 env/headers 中的密钥（U 盘易丢场景）
  safeHandle(IPC.MCP_SERVER_EXPORT, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false as const, error: '窗口不可用' }
    const records = mcpServerRepo.list()
    if (records.length === 0) return { ok: false as const, error: '没有可导出的 MCP 配置' }
    const payload = buildMcpExportPayload(records)
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `${safeFileName('pocketai-mcp-servers')}.json`,
      filters: [
        { name: 'JSON', extensions: ['json'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || !filePath) return { ok: true as const, canceled: true as const }
    // 标准 mcpServers + 包级 sha256 + 脱敏清单扩展键（统计量不入文件）
    const file = buildMcpPackageFile(payload.mcpServers, payload.redactedEntries)
    writeFileAtomicSync(filePath, JSON.stringify(file, null, 2))
    return {
      ok: true as const,
      path: filePath,
      count: records.length,
      redactedCount: payload.redactedCount
    }
  })

  // 导入 MCP 配置包：校验和一致才落库；同名并存；凭据一律清空（口径见 mcp-import-service）
  safeHandle(IPC.MCP_SERVER_IMPORT, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false as const, error: '窗口不可用' }
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [
        { name: 'MCP 配置（JSON）', extensions: ['json'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || filePaths.length === 0) return { ok: true as const, canceled: true as const }

    const file = filePaths[0]!
    if (fs.statSync(file).size > MCP_MAX_IMPORT_BYTES) {
      return { ok: false as const, error: 'FILE_TOO_LARGE' }
    }
    const result = importMcpPackageText(fs.readFileSync(file, 'utf8'))
    invalidateToolSurface() // PERF-10：整批导入直接写库，不经过 MCP_SERVER_SAVE
    return result
  })

  // 粘贴导入：没有文件包 ⇒ 校验和按 absent；解析、同名并存、凭据清空与文件通道走同一条路径
  safeHandle(IPC.MCP_SERVER_IMPORT_TEXT, async (_e, text: string) => {
    if (typeof text !== 'string' || !text.trim()) return { ok: false as const, error: 'IMPORT_EMPTY' }
    const result = importMcpPackageText(text, { verifyChecksum: false })
    invalidateToolSurface() // PERF-10：同文件导入通道
    return result
  })

  // U-06 批次①：.mcpb 插件包——inspect 读 manifest 给预览页（showOpenDialog 过滤 .mcpb）。
  // 任何校验失败都只回 {ok:false,error}，不落任何东西；install 会重新开包全量校验。
  safeHandle(IPC.MCP_MCPB_INSPECT, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false as const, error: '窗口不可用' }
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [
        { name: 'MCP 插件包（.mcpb）', extensions: ['mcpb'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || filePaths.length === 0) return { ok: true as const, canceled: true as const }
    const inspected = await inspectMcpbFile(filePaths[0]!)
    // SEC-6：路径只留在主进程内存，渲染端拿一次性令牌走后续 install（体检-2026-12）
    if (!inspected.ok) return inspected
    const { path: _rawPath, ...preview } = inspected
    return { ...preview, pathToken: issuePathToken(filePaths[0]!, 'mcpb.install') }
  })

  // U-06 拖入即安装：渲染层把 OS 拖入的 File 交给 preload，preload 用 webUtils.getPathForFile
  // 还原出真实路径后只经本通道进主进程。这里补 dialog 场景由 filter 保证、拖入场景缺失的校验：
  // 扩展名必须是 .mcpb、realpath 解析后必须是普通文件（挡符号链接/伪 File/非文件），再走同一套
  // inspectMcpbFile（含大小/zip-slip/manifest/验签全量校验）与同一个 mcpb.install pathToken 流程。
  // SEC-6：路径本体只留主进程内存，渲染端拿到的仍只是预览数据 + 一次性令牌。
  safeHandle(
    IPC.MCP_MCPB_INSPECT_DROPPED,
    async (_e, filePath: string) => {
      if (path.extname(filePath).toLowerCase() !== '.mcpb') {
        return { ok: false as const, error: '仅支持拖入 .mcpb 插件包文件' }
      }
      let real: string
      try {
        real = fs.realpathSync(filePath)
        if (!fs.statSync(real).isFile()) throw new Error('not a file')
      } catch {
        return { ok: false as const, error: '找不到拖入的文件（可能已被移动或删除）' }
      }
      const inspected = await inspectMcpbFile(real)
      if (!inspected.ok) return inspected
      // SEC-6：inspectMcpbFile 结果带 path，这里显式剥掉，只回预览数据 + 一次性令牌。
      const { path: _rawPath, ...preview } = inspected
      return { ...preview, pathToken: issuePathToken(real, 'mcpb.install') }
    },
    argsSchema(z.string().min(1))
  )

  // U-06 批次①：.mcpb 安装落库。install 不信任 inspect 的结论——重新开包重新校验
  //（两段之间文件可以被换掉）；user_config 值校验、command 白名单、zip-slip/资源闸
  // 都收口在 mcpb-install / shared/mcpb，这里只补落库后的工具面失效（PERF-10）。
  // SEC-6（体检-2026-12）：只认 inspect 签发的一次性路径令牌，渲染端无法指定任意本机路径
  // 绕过预览确认页。失败不焚令牌（允许改 user_config 重试），成功即焚；TTL 10 分钟兜底。
  safeHandle(
    IPC.MCP_MCPB_INSTALL,
    async (_e, payload: { pathToken: string; values: Record<string, unknown> }) => {
      const path = peekPathToken(payload.pathToken, 'mcpb.install')
      if (!path) return { ok: false as const, error: '插件包选择已失效，请重新选择文件' }
      const result = await installMcpbFile(path, payload.values ?? {})
      if (result.ok) {
        invalidateToolSurface()
        dropPathToken(payload.pathToken)
      }
      return result
    },
    argsSchema(
      z.object({ pathToken: z.string().uuid(), values: z.record(z.string(), z.unknown()).default({}) })
    )
  )

  safeHandle(IPC.MCP_SERVER_GET, (_e, id: string) => {
    const rec = mcpServerRepo.get(id)
    return rec ? maskMcpRecord(rec) : null
  }, argsSchema(idSchema))
  // SEC-16-11：签发一次性 reveal 令牌（无业务副作用；锁屏期间被网关 fail-closed 拦截）
  safeHandle(IPC.MCP_SERVER_REQUEST_REVEAL_TOKEN, () => ({
    ok: true as const,
    token: issueRevealToken('mcp')
  }))
  // 显式揭示真实 env/headers（编辑/复制场景按需调用，单条查询）
  // SEC-16-11：冷却闸 → 令牌消费（先焚后验）→ 审计留痕 → 取值；message/detail 不含密钥值
  safeHandle(IPC.MCP_SERVER_REVEAL_SECRETS, (_e, id: string, token: string) => {
    if (!revealCooldownOk('mcp', id)) {
      return { ok: false as const, error: '操作过于频繁：同一连接器的密钥揭示有 60 秒冷却，请稍后再试' }
    }
    if (!consumeRevealToken('mcp', token)) {
      return { ok: false as const, error: '查看密钥需重新确认' }
    }
    securityEventRepo.append({
      kind: CREDENTIAL_REVEAL_KIND,
      message: `揭示 MCP Server 凭据: ${id}`,
      detail: { serverId: id }
    })
    markRevealDone('mcp', id)
    const rec = mcpServerRepo.get(id)
    if (!rec) return { ok: false as const, error: 'MCP Server 不存在' }
    return { ok: true as const, env: rec.env, headers: rec.headers }
  }, argsSchema(idSchema, z.string()))
  // PERF-10 失效路径②：增删改会改变 MCP 工具面（名称/描述/参数/权限），落库后立即作废帧缓存
  safeHandle(IPC.MCP_SERVER_SAVE, (_e, record: Partial<McpServerRecord> & { name: string }) => {
    const saved = mcpServerRepo.save(record)
    invalidateToolSurface()
    return maskMcpRecord(saved)
  }, argsSchema(mcpServerSaveSchema))
  safeHandle(IPC.MCP_SERVER_DELETE, async (_e, id: string) =>
    // 与安装整段（含前置 stop）共用 per-server 操作锁：安装/重装进行中删除一律拒绝，
    // 避免 pip 进程树占用 venv 造成孤儿目录或静默重建
    pythonEnvService.withServerOp(id, async () => {
      // §314：删除要的是 forget（停＋把运行时 entry 摘掉），不是只 stop——
      // 只 stop 的话那条 entry 会带着已解密的 env/headers 与输出缓冲活到进程退出，
      // 而垂死子进程后到的日志还会推给一个界面上已经不存在的 serverId
      await mcpManager.forget(id)
      // 清理该 Server 的独立 venv 与工作目录；清理失败不阻断 DB 删除（条目没了环境即为孤儿，
      // 下次启动不会再引用），但把警告带回 UI 提示用户可手动删除目录
      let warning: string | undefined
      try {
        await pythonEnvService.removeServerEnv(id)
      } catch (e) {
        warning = `配置已删除，但虚拟环境目录清理失败：${errMsg(e)}`
      }
      // U-13：先清 OAuth（service.clear 会广播状态并 best-effort revoke 远端），
      // 本地清库失败就保留连接器记录并返回失败，让用户能重试，绝不报成功还留 token。
      try {
        const oauth = await getOAuthService()
        await oauth.clear(id)
      } catch (e) {
        invalidateToolSurface()
        return { ok: false as const, error: `OAuth 凭据清除失败，连接器记录已保留以便重试：${errMsg(e)}` }
      }
      mcpServerRepo.delete(id)
      // PERF-10：Server 删除后其工具必须从工具面消失（forget 的状态事件也会作废，这里显式兜底）
      invalidateToolSurface()
      return { ok: true as const, warning }
    }),
  argsSchema(idSchema))
  // 显式启动成功 ⇒ 记住「这个连接器是启用过的」，应用重启时据此自动恢复（v77）。
  // 自动重启/内部 restart 不经过这里，不会把用户已停用的连接器重新标成启用。
  safeHandle(IPC.MCP_SERVER_START, async (_e, id: string) => {
    const runtime = await mcpManager.start(id)
    mcpServerRepo.setAutoConnect(id, true)
    invalidateToolSurface() // PERF-10：新工具进入工具面
    return { ok: true as const, runtime: maskRuntime(runtime) }
  }, argsSchema(idSchema))
  // 显式停止 ⇒ 取消自动恢复（用户看到的是「关掉了」，重启后不应该又自己连上）
  safeHandle(IPC.MCP_SERVER_STOP, async (_e, id: string) => {
    await mcpManager.stop(id)
    mcpServerRepo.setAutoConnect(id, false)
    invalidateToolSurface() // PERF-10：工具面少一批工具
    return { ok: true }
  }, argsSchema(idSchema))
  safeHandle(IPC.MCP_SERVER_RESTART, async (_e, id: string) => {
    const runtime = await mcpManager.restart(id)
    mcpServerRepo.setAutoConnect(id, true)
    invalidateToolSurface() // PERF-10：tools/list 可能换了一批工具
    return { ok: true as const, runtime: maskRuntime(runtime) }
  }, argsSchema(idSchema))
  safeHandle(IPC.MCP_SERVER_LIST_TOOLS, async (_e, id: string) => ({
    ok: true as const,
    tools: await mcpManager.listTools(id)
  }), argsSchema(idSchema))
  // U-02：用户显式确认当前工具定义。确认前变更中的工具已经被降成逐次确认；
  // 确认后才把这份定义固化为新基线，并让普通工具恢复原有权限分级。
  safeHandle(IPC.MCP_TOOL_DEFINITIONS_ACK, async (_e, id: string) => {
    const runtime = await mcpManager.acknowledgeToolDefinitions(id)
    invalidateToolSurface() // 权限分级可能从 confirm 回到 auto，工具面缓存要作废
    return { ok: true as const, runtime: maskRuntime(runtime) }
  }, argsSchema(idSchema))
  // 面板手动试运行：用户显式点击的调试动作，不走 assistant 权限链路。
  // argsJson 解析失败/非对象视为用户输入问题，返回结构化错误供行内展示；
  // callTool 抛错（未运行/传输失败）由 safeHandle 兜底转 { ok:false,error }。
  safeHandle(IPC.MCP_SERVER_CALL_TOOL, async (e, args: { serverId: string; toolName: string; argsJson: string }) => {
    // 体检第三批 E2：确认不能只靠渲染端那道 askConfirm——被注入的渲染进程可以直接发这条 IPC。
    // 按主进程缓存的工具定义独立判定，forceConfirm 工具经这里一律再弹一次原生确认。
    if (manualRunNeedsConfirm(mcpManager.listRuntimes(), args.serverId, args.toolName)) {
      const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
      const options: Electron.MessageBoxOptions = {
        type: 'warning',
        buttons: ['取消', '确认执行'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: '确认运行高风险 MCP 工具',
        message: `即将手动运行 ${args.serverId} 的 ${args.toolName}`,
        detail: '该工具被标记为一经调用就可能产生外部副作用（破坏性/开放世界操作）。确认后立即执行。'
      }
      const { response } = win
        ? await dialog.showMessageBox(win, options)
        : await dialog.showMessageBox(options)
      if (response !== 1) return { ok: false as const, canceled: true as const, error: '已取消' }
    }
    let parsed: unknown = {}
    const text = args.argsJson.trim()
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch (e) {
        return { ok: false as const, error: `参数 JSON 解析失败：${errMsg(e)}` }
      }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false as const, error: '参数必须是 JSON 对象' }
    }
    const raw = await mcpManager.callTool(
      args.serverId,
      args.toolName,
      parsed as Record<string, unknown>,
      'manual'
    )
    // 复用 agent 链路同一套扁平化（含 256KB 截断），避免超大结果撑爆 IPC
    return { ok: true as const, content: stringifyMcpResult(raw), isError: mcpResultIsError(raw) }
  }, argsSchema(mcpCallToolSchema))
  safeHandle(IPC.MCP_SERVER_GET_RUNTIMES, () => mcpManager.listRuntimes().map(maskRuntime))

  // ---------- Python MCP 依赖环境（venv / pip） ----------
  // 安装：仅显式按钮触发；过程经 PYTHON_ENV_EVENT 广播推送，最终状态在 invoke 返回
  safeHandle(IPC.PYTHON_ENV_INSTALL, async (_e, serverId: string) =>
    // 整段（含前置 stop）持 per-server 操作锁，与删除互斥；并发操作立即失败而非排队
    pythonEnvService.withServerOp(serverId, async () => {
      const record = mcpServerRepo.get(serverId)
      if (!record) return { ok: false as const, error: 'MCP Server 不存在或已被删除' }
      // 重装会重写/删除 venv，运行中的进程会锁住其中的文件（Windows EBUSY）：先停再装，
      // 安装完成后用户需自行重新启动（UI 状态会反映 stopped）。
      await mcpManager.stop(serverId)
      const state = await pythonEnvService.installForServer(record)
      return { ok: true as const, state }
    }),
  argsSchema(idSchema))
  safeHandle(IPC.PYTHON_ENV_STATUS, async (_e, serverId: string) => {
    // 整体包 try/catch：存量脏数据（如历史保存的非法包行）不应炸成未处理 rejection，
    // 向 UI 返回结构化错误，由表单行内展示
    try {
      const record = mcpServerRepo.get(serverId)
      if (!record) return { ok: false as const, error: 'MCP Server 不存在或已被删除' }
      // 必须 await：getEnvState 是 async（要探测解释器版本），嵌套 Promise 无法被 IPC 结构化克隆
      const state = await pythonEnvService.getEnvState(record)
      return {
        ok: true as const,
        state,
        recentEvents: pythonEnvService.recentEvents(serverId)
      }
    } catch (e) {
      return { ok: false as const, error: `环境状态读取失败：${errMsg(e)}` }
    }
  }, argsSchema(idSchema))
  safeHandle(IPC.PYTHON_PIP_SOURCE_GET, () => ({ ok: true, source: getPipSource() }))
  safeHandle(IPC.PYTHON_PIP_SOURCE_SET, (_e, source: PythonPipSource) => {
    setPipSource(source)
    return { ok: true as const, source: getPipSource() }
  }, argsSchema(pythonPipSourceSchema))
  // v91 P2：便携 Python 自动配置开关（与内置 Node 开关同口径：结构化失败由 UI 展示）
  safeHandle(IPC.PYTHON_AUTO_PROVISION_GET, () => isAutoProvisionEnabled())
  safeHandle(
    IPC.PYTHON_AUTO_PROVISION_SET,
    (_e, on: boolean) => {
      setAutoProvisionEnabled(on)
      return { ok: true as const, enabled: on }
    },
    argsSchema(z.boolean())
  )

  // 调用记录查询/清空（跨重启可查；serverId 省略或 null = 全部）
  safeHandle(
    IPC.MCP_CALL_LOG_LIST,
    (_e, serverId?: string | null, limit?: number | null) => ({
      ok: true as const,
      logs: mcpCallLogRepo.list(serverId ?? null, limit ?? undefined)
    }),
    argsSchema(mcpCallLogServerIdSchema, mcpCallLogLimitSchema)
  )
  safeHandle(
    IPC.MCP_CALL_LOG_CLEAR,
    (_e, serverId?: string | null) => ({ ok: true as const, removed: mcpCallLogRepo.clear(serverId ?? null) }),
    argsSchema(mcpCallLogServerIdSchema)
  )

  // ---------- 连接器目录 ----------
  // 默认只返回本地内置清单；远程索引仅在用户显式刷新时拉取，且逐条过安全闸门。
  // 目录服务按需加载：它依赖 app_config，不应让只测删除/启动桥接的单测被迫起整条 DB 链
  safeHandle(IPC.MCP_CATALOG_LIST, async () => {
    const { listMcpCatalog } = await import('../../mcp/catalog')
    return listMcpCatalog()
  })
  safeHandle(
    IPC.MCP_CATALOG_REFRESH,
    async (_e, url?: string | null) => {
      const { refreshMcpCatalog } = await import('../../mcp/catalog')
      return { ok: true as const, catalog: await refreshMcpCatalog(url) }
    },
    argsSchema(z.string().max(2048).nullish())
  )
  safeHandle(IPC.MCP_CATALOG_RESET, async () => {
    const { resetMcpCatalog } = await import('../../mcp/catalog')
    return { ok: true as const, catalog: resetMcpCatalog() }
  })
  // 签名信任库：默认空；导入/移除都会回传最新全量视图（含指纹），界面无需二次读
  safeHandle(IPC.MCP_CATALOG_TRUST_LIST, async () => {
    const { listTrustKeys } = await import('../../mcp/catalog-trust')
    return { ok: true as const, keys: listTrustKeys() }
  })
  safeHandle(
    IPC.MCP_CATALOG_TRUST_IMPORT,
    async (_e, input: McpCatalogTrustKeyInput) => {
      const { importTrustKey } = await import('../../mcp/catalog-trust')
      return { ok: true as const, keys: importTrustKey(input) }
    },
    argsSchema(mcpCatalogTrustKeyInputSchema)
  )
  safeHandle(
    IPC.MCP_CATALOG_TRUST_REMOVE,
    async (_e, keyId: string) => {
      const { removeTrustKey } = await import('../../mcp/catalog-trust')
      return { ok: true as const, keys: removeTrustKey(keyId) }
    },
    argsSchema(z.string().min(1).max(64))
  )

  // ---------- 远程 MCP OAuth ----------
  // 状态事件只广播脱敏视图（状态/过期/scope/人话错误），token 永不出主进程。
  // 懒接线：OAuth 服务会拉起 DB/加密仓储，模块加载期就去拉会让只测删除/启动桥接的用例
  // 被迫起整条 DB 链（还会在测试的 electron 桩上抛未处理 rejection）。首次用到 OAuth 通道时再接。
  safeHandle(IPC.MCP_OAUTH_LIST, async () => {
    const oauth = await getOAuthService()
    return { ok: true as const, views: oauth.listViews() }
  })
  safeHandle(
    IPC.MCP_OAUTH_BEGIN,
    async (_e, id: string, manual?: McpOauthManualConfig) => {
      const oauth = await getOAuthService()
      await oauth.beginAuth(id, manual ?? undefined)
      return { ok: true as const }
    },
    argsSchema(idSchema, mcpOauthManualConfigSchema.optional())
  )
  safeHandle(IPC.MCP_OAUTH_CANCEL, async (_e, id: string) => {
    const oauth = await getOAuthService()
    oauth.cancelAuth(id)
    return { ok: true as const }
  }, argsSchema(idSchema))
  safeHandle(IPC.MCP_OAUTH_CLEAR, async (_e, id: string) => {
    const oauth = await getOAuthService()
    await oauth.clear(id)
    return { ok: true as const }
  }, argsSchema(idSchema))

  // Python 运行时
  safeHandle(IPC.PYTHON_RUNTIME_LIST, () => listPythonRuntimes())
  safeHandle(IPC.PYTHON_RUNTIME_DOWNLOAD, async () => downloadPortablePython())

  // Node 运行时（U-06 批次②）：列表/下载便携版 + 内置解析全局开关（app_config，默认关）
  safeHandle(IPC.NODE_RUNTIME_LIST, () => listNodeRuntimes())
  safeHandle(IPC.NODE_RUNTIME_DOWNLOAD, async () => downloadPortableNode())
  safeHandle(IPC.NODE_BUILTIN_SWITCH_GET, () => isBuiltinNodeEnabled())
  safeHandle(
    IPC.NODE_BUILTIN_SWITCH_SET,
    (_e, on: boolean) => {
      setBuiltinNodeEnabled(on)
      return { ok: true as const, enabled: on }
    },
    argsSchema(z.boolean())
  )

  // 工具调用记录落库：写失败（锁屏关库等）只 warn，绝不影响调用本身
  mcpManager.onCall((evt) => {
    try {
      mcpCallLogRepo.append(evt)
    } catch (e) {
      log.warn(`MCP 调用记录写入失败: ${errMsg(e)}`)
    }
  })

  // MCP 状态变化 / 日志事件 → 广播给所有窗口
  mcpManager.onStatus((evt) => broadcast(IPC.MCP_SERVER_STATUS_EVENT, evt))
  mcpManager.onLog((evt) => broadcast(IPC.MCP_SERVER_LOG_EVENT, evt))
  // U-08 第三步：工具定义变化告警 → 广播；事件体只含本地 id 与哈希摘要
  mcpManager.onDefinitionAlert((evt) => broadcast(IPC.MCP_DEFINITION_ALERT_EVENT, evt))
  // U-08 收尾：调用频率异常告警 → 广播（只提示不阻断）
  mcpManager.onCallRateAlert((evt) => broadcast(IPC.MCP_CALL_RATE_ALERT_EVENT, evt))
  // Python 依赖安装（venv/pip 实时输出）→ 广播；渲染端按 serverId 自行过滤
  pythonEnvService.onInstall((evt) => broadcast(IPC.PYTHON_ENV_EVENT, evt))
}

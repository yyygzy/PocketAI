// preload IPC bridge：MCP 与工具
import { ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { McpCatalogView } from '../../shared/mcp-catalog'
import type { McpCatalogTrustKeyInput, McpCatalogTrustKeyView } from '../../shared/mcp-catalog-trust'
import type { McpOauthManualConfig, McpOauthView } from '../../shared/mcp-oauth'
import type { McpCallLogRecord, McpServerRecord, McpServerRuntime, McpSitePolicy, McpServerStatusEvent, McpServerLogEvent, PythonEnvState, PythonEnvInstallEvent, PythonPipSource, ToolSchema, ToolPolicySnapshot } from '../../shared/types'

export function createMcpApi(IPC: typeof import('../../shared/types').IPC) {
  return {
    // ---------- MCP Server ----------
    listMcpServers: (): Promise<McpServerRecord[]> => ipcRenderer.invoke(IPC.MCP_SERVER_LIST),
    /** 远程 MCP OAuth 视图（只含状态/过期/scope，绝无 token） */
    listMcpOauthViews: (): Promise<{ ok: true; views: McpOauthView[] } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.MCP_OAUTH_LIST),
    beginMcpOauth: (
      id: string,
      manual?: McpOauthManualConfig
    ): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.MCP_OAUTH_BEGIN, id, manual),
    cancelMcpOauth: (id: string): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.MCP_OAUTH_CANCEL, id),
    clearMcpOauth: (id: string): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.MCP_OAUTH_CLEAR, id),
    /** 连接器目录：默认只用本地内置精选清单；远程索引需显式刷新 */
    listMcpCatalog: (): Promise<McpCatalogView | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.MCP_CATALOG_LIST),
    /** 拉取远程目录（url 为空则复用上次保存的地址；默认不联网） */
    refreshMcpCatalog: (
      url?: string | null
    ): Promise<{ ok: true; catalog: McpCatalogView } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.MCP_CATALOG_REFRESH, url ?? null),
    /** 清空远程目录缓存，回到纯内置清单 */
    resetMcpCatalog: (): Promise<{ ok: true; catalog: McpCatalogView } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.MCP_CATALOG_RESET),
    /** 签名信任库：默认空，用户自行导入发布者 Ed25519 公钥 */
    listMcpCatalogTrustKeys: (): Promise<
      { ok: true; keys: McpCatalogTrustKeyView[] } | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.MCP_CATALOG_TRUST_LIST),
    importMcpCatalogTrustKey: (
      input: McpCatalogTrustKeyInput
    ): Promise<{ ok: true; keys: McpCatalogTrustKeyView[] } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.MCP_CATALOG_TRUST_IMPORT, input),
    removeMcpCatalogTrustKey: (
      keyId: string
    ): Promise<{ ok: true; keys: McpCatalogTrustKeyView[] } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.MCP_CATALOG_TRUST_REMOVE, keyId),
    /** 站点级出网约束（只作用于 MCP HTTP 传输；stdio 子进程拦不到） */
    getMcpSitePolicy: (): Promise<McpSitePolicy | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.MCP_SITE_POLICY_GET),
    /** 保存站点策略；非法 host 由主进程拒绝并返回 { ok:false, error } */
    setMcpSitePolicy: (
      policy: McpSitePolicy
    ): Promise<McpSitePolicy | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.MCP_SITE_POLICY_SET, policy),
    /** 导出全部 MCP 配置（showSaveDialog；敏感值已脱敏；canceled 表示用户取消） */
    exportMcpServers: (): Promise<
      { ok: true; canceled: true } | { ok: true; path: string; count: number; redactedCount: number } | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.MCP_SERVER_EXPORT),
    /**
     * 导入 MCP 配置包（showOpenDialog）。校验和不一致/算法不认识整包拒绝；
     * 同名自动加序号并存；包内凭据一律清空并在 clearedKeys 里逐项回报。
     */
    importMcpServers: (): Promise<
      | { ok: true; canceled: true }
      | {
          ok: true
          checksum: 'verified' | 'absent'
          imported: Array<{ key: string; name: string }>
          failed: Array<{ key: string; error: string }>
          clearedKeys: string[]
          warnings: string[]
        }
      | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.MCP_SERVER_IMPORT),
    /**
     * 粘贴导入 MCP 配置：与文件通道共用同一条解析/落库路径；没有文件包，校验和恒为 absent，
     * 界面据此照实提示「未校验完整性」。
     */
    importMcpServersFromText: (text: string): Promise<
      | {
          ok: true
          checksum: 'absent'
          imported: Array<{ key: string; name: string }>
          failed: Array<{ key: string; error: string }>
          clearedKeys: string[]
          warnings: string[]
        }
      | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.MCP_SERVER_IMPORT_TEXT, text),
    /**
     * U-06 批次①：.mcpb 插件包——inspect（showOpenDialog 选包）读 manifest 给预览页。
     * 校验失败只回 {ok:false,error}，不落任何东西；SEC-6：返回的 pathToken（一次性句柄）
     * 需原样传给 installMcpb，路径本体只留在主进程内存。
     */
    inspectMcpb: (): Promise<
      | { ok: true; canceled: true }
      | {
          ok: true
          pathToken: string
          fileBytes: number
          manifest: import('../../shared/mcpb').McpbManifest
          platformSupported: boolean
          previewLaunch: string
          warnings: string[]
          /** U-06 批次③：包级签名验签结论（invalid 在主进程 inspect 阶段就 fail-closed 拒绝） */
          signature: import('../../main/mcp/mcpb-signature').McpbSignatureResult
        }
      | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.MCP_MCPB_INSPECT),
    /**
     * U-06 拖入即安装：渲染层只把 OS 拖入得到的 File 交给 preload，绝不传路径字符串。
     * SEC-6：在 preload（有 electron 权限）内用 webUtils.getPathForFile 还原真实路径，
     * 路径本体只通过 IPC 进主进程（校验扩展名/realpath 后签发一次性 pathToken），
     * 渲染层拿到的仍只有预览数据 + token，与 inspectMcpb 走同一段预览/安装链。
     * JS 构造的伪 File 会被 getPathForFile 还原成空串，主进程据此 fail-closed 拒绝。
     */
    inspectDroppedMcpb: (file: File): Promise<
      | {
          ok: true
          pathToken: string
          fileBytes: number
          manifest: import('../../shared/mcpb').McpbManifest
          platformSupported: boolean
          previewLaunch: string
          warnings: string[]
          signature: import('../../main/mcp/mcpb-signature').McpbSignatureResult
        }
      | { ok: false; error: string }
    > => {
      const filePath = webUtils.getPathForFile(file)
      if (!filePath) return Promise.resolve({ ok: false as const, error: '无法读取拖入文件的路径' })
      return ipcRenderer.invoke(IPC.MCP_MCPB_INSPECT_DROPPED, filePath)
    },
    /**
     * U-06 批次①：.mcpb 安装落库。install 重新开包全量校验（两段之间文件可换）；
     * 同名自动加序号并存；trustReadOnly 强制 false；落库后工具面自动刷新。
     */
    installMcpb: (
      pathToken: string,
      values: Record<string, unknown>
    ): Promise<
      | {
          ok: true
          serverName: string
          bundleDir: string
          launch: { command: string; args: string[]; env: Record<string, string> }
          warnings: string[]
        }
      | { ok: false; error: string }
    > => ipcRenderer.invoke(IPC.MCP_MCPB_INSTALL, { pathToken, values }),
    getMcpServer: (id: string): Promise<McpServerRecord | null> =>
      ipcRenderer.invoke(IPC.MCP_SERVER_GET, id),
    /** 按需揭示单个 Server 的 env/headers 真实值（列表与表单默认为掩码视图） */
    /** SEC-16-11：先 requestMcpRevealToken 取一次性令牌，再带令牌揭示 */
    requestMcpRevealToken: (): Promise<{ ok: boolean; token?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.MCP_SERVER_REQUEST_REVEAL_TOKEN),
    revealMcpSecrets: (
      id: string,
      token: string
    ): Promise<{ ok: boolean; env?: Record<string, string>; headers?: Record<string, string>; error?: string }> =>
      ipcRenderer.invoke(IPC.MCP_SERVER_REVEAL_SECRETS, id, token),
    saveMcpServer: (
      record: Partial<McpServerRecord> & { name: string }
    ): Promise<McpServerRecord | { ok: false; error: string }> => ipcRenderer.invoke(IPC.MCP_SERVER_SAVE, record),
    deleteMcpServer: (
      id: string
    ): Promise<{ ok: boolean; warning?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.MCP_SERVER_DELETE, id),
    startMcpServer: (
      id: string
    ): Promise<{ ok: boolean; runtime?: McpServerRuntime; error?: string }> =>
      ipcRenderer.invoke(IPC.MCP_SERVER_START, id),
    stopMcpServer: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.MCP_SERVER_STOP, id),
    restartMcpServer: (
      id: string
    ): Promise<{ ok: boolean; runtime?: McpServerRuntime; error?: string }> =>
      ipcRenderer.invoke(IPC.MCP_SERVER_RESTART, id),
    listMcpServerTools: (
      id: string
    ): Promise<{ ok: boolean; tools?: ToolSchema[]; error?: string }> =>
      ipcRenderer.invoke(IPC.MCP_SERVER_LIST_TOOLS, id),
    /** U-02：确认当前工具定义，把它固化为新基线；成功后返回最新运行时状态 */
    acknowledgeMcpToolDefinitions: (
      id: string
    ): Promise<{ ok: boolean; runtime?: McpServerRuntime; error?: string }> =>
      ipcRenderer.invoke(IPC.MCP_TOOL_DEFINITIONS_ACK, id),
    // 面板手动试运行：argsJson 为未解析 JSON 字符串，解析在主进程做
    callMcpServerTool: (
      id: string,
      name: string,
      argsJson: string
    ): Promise<{ ok: boolean; content?: string; isError?: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.MCP_SERVER_CALL_TOOL, { serverId: id, toolName: name, argsJson }),
    getMcpRuntimes: (): Promise<McpServerRuntime[]> =>
      ipcRenderer.invoke(IPC.MCP_SERVER_GET_RUNTIMES),
    /** 工具调用记录（跨重启可查）；serverId 省略/null = 全部 */
    listMcpCallLogs: (
      serverId?: string | null,
      limit?: number | null
    ): Promise<{ ok: boolean; logs?: McpCallLogRecord[]; error?: string }> =>
      ipcRenderer.invoke(IPC.MCP_CALL_LOG_LIST, serverId ?? null, limit ?? null),
    clearMcpCallLogs: (
      serverId?: string | null
    ): Promise<{ ok: boolean; removed?: number; error?: string }> =>
      ipcRenderer.invoke(IPC.MCP_CALL_LOG_CLEAR, serverId ?? null),

    onMcpStatus: (handler: (e: McpServerStatusEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: McpServerStatusEvent) => handler(data)
      ipcRenderer.on(IPC.MCP_SERVER_STATUS_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.MCP_SERVER_STATUS_EVENT, listener)
    },
    /** OAuth 状态广播：登录/过期/撤销后界面即时更新，不轮询 */
    onMcpOauthStatus: (handler: (e: McpOauthView | null) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: McpOauthView | null) => handler(data)
      ipcRenderer.on(IPC.MCP_OAUTH_STATUS_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.MCP_OAUTH_STATUS_EVENT, listener)
    },
    onMcpLog: (handler: (e: McpServerLogEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: McpServerLogEvent) => handler(data)
      ipcRenderer.on(IPC.MCP_SERVER_LOG_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.MCP_SERVER_LOG_EVENT, listener)
    },

    // ---------- Python MCP 依赖环境 ----------
    installPythonEnv: (
      serverId: string
    ): Promise<{ ok: boolean; state?: PythonEnvState; error?: string }> =>
      ipcRenderer.invoke(IPC.PYTHON_ENV_INSTALL, serverId),
    getPythonEnvStatus: (
      serverId: string
    ): Promise<{
      ok: boolean
      state?: PythonEnvState
      recentEvents?: PythonEnvInstallEvent[]
      error?: string
    }> => ipcRenderer.invoke(IPC.PYTHON_ENV_STATUS, serverId),
    getPythonPipSource: (): Promise<{ ok: boolean; source?: PythonPipSource; error?: string }> =>
      ipcRenderer.invoke(IPC.PYTHON_PIP_SOURCE_GET),
    setPythonPipSource: (
      source: PythonPipSource
    ): Promise<{ ok: boolean; source?: PythonPipSource; error?: string }> =>
      ipcRenderer.invoke(IPC.PYTHON_PIP_SOURCE_SET, source),
    onPythonEnvEvent: (handler: (e: PythonEnvInstallEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: PythonEnvInstallEvent) => handler(data)
      ipcRenderer.on(IPC.PYTHON_ENV_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.PYTHON_ENV_EVENT, listener)
    },

    // ---------- 工具 ----------
    listAvailableTools: (): Promise<ToolSchema[]> => ipcRenderer.invoke(IPC.TOOL_LIST_AVAILABLE),
    // 只读策略总览（判定值只在主进程 registry 生成，渲染端只渲染）
    getToolPolicy: (assistantId?: string): Promise<ToolPolicySnapshot | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.TOOL_POLICY_SNAPSHOT, assistantId),
  }
}

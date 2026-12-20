// preload IPC bridge：窗口、渠道与界面偏好
import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { UiTheme } from '../../shared/themes'
import type { UiPreferences, ToolApprovalRequestEvent, ChannelConfig, ChannelStatusEvent, ChannelType, SandboxFileMeta } from '../../shared/types'

export function createUiWindowApi(IPC: typeof import('../../shared/types').IPC) {
  return {
    // ---------- 窗口行为（开机自启/关窗到托盘） ----------
    getWindowBehavior: (): Promise<import('../../shared/types').WindowBehaviorSettings> =>
      ipcRenderer.invoke(IPC.WINDOW_BEHAVIOR_GET),
    setLaunchAtLogin: (enabled: boolean): Promise<import('../../shared/types').WindowBehaviorSettings> =>
      ipcRenderer.invoke(IPC.WINDOW_BEHAVIOR_SET_LAUNCH, enabled),
    setCloseToTray: (enabled: boolean): Promise<import('../../shared/types').WindowBehaviorSettings> =>
      ipcRenderer.invoke(IPC.WINDOW_BEHAVIOR_SET_CLOSE_TO_TRAY, enabled),

    // ---------- 独立窗口 ----------
    openDetachedWindow: (moduleId: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.APP_OPEN_DETACHED, moduleId),

    /** 订阅工具审批请求（全局弹窗）；返回退订函数 */
    onToolApprovalRequest: (
      handler: (e: ToolApprovalRequestEvent) => void
    ): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: ToolApprovalRequestEvent) => handler(data)
      ipcRenderer.on(IPC.AGENT_TOOL_APPROVAL_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.AGENT_TOOL_APPROVAL_EVENT, listener)
    },
    /** 应答工具审批弹窗 */
    respondToolApproval: (
      approvalId: string,
      approved: boolean,
      alwaysAllow = false
    ): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.AGENT_TOOL_APPROVE_RESPONSE, { approvalId, approved, alwaysAllow }),

    // ---------- Channels（IM Bot 网关；Token 明文不出主进程） ----------
    getChannelConfig: (type: ChannelType): Promise<ChannelConfig> =>
      ipcRenderer.invoke(IPC.CHANNEL_GET_CONFIG, type),
    setChannelConfig: (
      type: ChannelType,
      patch: Partial<
        Pick<
          ChannelConfig,
          | 'enabled'
          | 'whitelist'
          | 'appId'
          | 'assistantId'
          | 'providerId'
          | 'model'
          | 'agentMode'
        >
      > & { primarySecret?: string; secondarySecret?: string }
    ): Promise<ChannelConfig> => ipcRenderer.invoke(IPC.CHANNEL_SET_CONFIG, type, patch),
    startChannel: (type: ChannelType): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.CHANNEL_START, type),
    stopChannel: (type: ChannelType): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CHANNEL_STOP, type),
    /** 一次性读取所有网关状态快照（启动后初始化 UI） */
    listChannelStatus: (): Promise<Record<string, { status: string; lastError: string | null }>> =>
      ipcRenderer.invoke(IPC.CHANNEL_LIST_STATUS),
    /** 订阅网关状态变化；返回退订函数 */
    onChannelStatus: (handler: (e: ChannelStatusEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: ChannelStatusEvent) => handler(data)
      ipcRenderer.on(IPC.CHANNEL_STATUS_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.CHANNEL_STATUS_EVENT, listener)
    },

    // ---------- 沙箱（v2 批次八：沙箱基础层） ----------
    // §326：这四条的失败形状写进类型（safeHandle 把抛错／入参拒绝转成 resolve 的 `{ok:false}`，
    // 只挂 .catch 接不住；类型撒谎时 §250／§263 那几面闸门全瞎，tsc 才是那道判据）
    listSandboxFiles: (): Promise<SandboxFileMeta[] | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.SANDBOX_LIST),
    createSandboxFile: (
      name: string,
      html: string,
      opts?: { icon?: string; description?: string; isApp?: boolean }
    ): Promise<SandboxFileMeta | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
      ipcRenderer.invoke(IPC.SANDBOX_CREATE, { name, html, opts }),
    getSandboxFile: (
      id: string
    ): Promise<{ meta: SandboxFileMeta; html: string } | null | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.SANDBOX_GET, id),
    deleteSandboxFile: (id: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.SANDBOX_DELETE, id),
    updateSandboxMeta: (
      id: string,
      patch: { name?: string; icon?: string; description?: string; isApp?: boolean }
    ): Promise<
      SandboxFileMeta | null | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }
    > => ipcRenderer.invoke(IPC.SANDBOX_UPDATE_META, { id, patch }),

    // ---------- 快捷浮窗（快捷问答 / 选区助手） ----------
    hidePopup: (): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.POPUP_HIDE),
    openSelectionPopup: (
      text: string,
      action: import('../../shared/types').SelectionAction
    ): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.POPUP_OPEN_SELECTION, { text, action }),
    getPopupPayload: (): Promise<import('../../shared/types').PopupPayload | null> =>
      ipcRenderer.invoke(IPC.POPUP_GET_PAYLOAD),
    getPopupConfig: (): Promise<import('../../shared/types').PopupConfig> =>
      ipcRenderer.invoke(IPC.POPUP_GET_CONFIG),
    setPopupConfig: (
      patch: Partial<import('../../shared/types').PopupConfig>
    ): Promise<import('../../shared/types').PopupSetConfigResult> =>
      ipcRenderer.invoke(IPC.POPUP_SET_CONFIG, patch),
    /** P1-4：浮窗内 📷 入口（窗口 / 整屏 / 区域）；结果含待发附件或可读失败码 */
    captureScreenshot: (
      target: import('../../shared/types').ScreenshotTarget,
      rect?: import('../../shared/types').ScreenshotRect
    ): Promise<import('../../shared/types').ScreenshotCaptureResult> =>
      ipcRenderer.invoke(IPC.SCREENSHOT_CAPTURE, target, rect),
    /** 区域框选：把同一个浮窗临时铺满当前显示器，回传逻辑坐标基准 */
    beginRegionSelect: (): Promise<import('../../shared/types').BeginRegionSelectResult> =>
      ipcRenderer.invoke(IPC.POPUP_BEGIN_REGION_SELECT),
    endRegionSelect: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke(IPC.POPUP_END_REGION_SELECT),

    // ---------- 界面偏好 ----------
    getUiPrefs: (): Promise<{ ok: boolean; data?: UiPreferences; error?: string }> =>
      ipcRenderer.invoke(IPC.UI_GET_PREFS),
    setUiPrefs: (
      patch: Partial<UiPreferences>
    ): Promise<{ ok: boolean; data?: UiPreferences; error?: string }> =>
      ipcRenderer.invoke(IPC.UI_SET_PREFS, patch),
    /** A-3：把当前主题同步给主进程（窗口底色 + 下次启动读回）；id 白名单由主进程 IPC 校验 */
    setUiTheme: (theme: UiTheme): Promise<{ ok: boolean; data?: UiTheme; error?: string }> =>
      ipcRenderer.invoke(IPC.UI_SET_THEME, theme),
    /** A-3 回填：KV 有没有主题值（theme=null 表示没有，渲染端会写一次） */
    getUiTheme: (): Promise<{ ok: boolean; data?: { theme: UiTheme | null }; error?: string }> =>
      ipcRenderer.invoke(IPC.UI_GET_THEME),
    /** 首帧主题上报：theme-init.js 在绘制前调用，主进程据此先改窗口底色再显示（首启不闪深色） */
    reportWindowTheme: (theme: UiTheme): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.UI_REPORT_THEME, theme),
    /** 代码块展开态记忆：读取用户手动展开/收起过的块（内容指纹 → 是否展开） */
    getCodeBlockStates: (): Promise<{ ok: boolean; data?: import('../../shared/types').CodeBlockStateMap; error?: string }> =>
      ipcRenderer.invoke(IPC.CODE_BLOCK_STATE_GET),
    /** 代码块展开态记忆：记住单块的手动展开/收起选择 */
    setCodeBlockState: (key: string, expanded: boolean): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.CODE_BLOCK_STATE_SET, { key, expanded }),

    // ---------- 回复完成系统通知 ----------
    getReplyNotifyEnabled: (): Promise<boolean> =>
      ipcRenderer.invoke(IPC.NOTIFY_REPLY_GET),
    setReplyNotifyEnabled: (enabled: boolean): Promise<boolean> =>
      ipcRenderer.invoke(IPC.NOTIFY_REPLY_SET, enabled),
    showReplyNotification: (payload: { title: string; body: string }): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.NOTIFY_REPLY_SHOW, payload),
  }
}

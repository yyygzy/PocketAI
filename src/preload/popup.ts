// preload/popup.ts：快捷浮窗（#/popup）的最小能力暴露
//
// 浮窗是主窗口之外的快捷问答 / 选区助手 overlay，只需 chat + providers +
// assistants + popup 相关能力。与主 preload 分离，避免浮窗渲染进程被攻陷时
// 拿到加密密钥、备份、文件系统等全部能力。
//
// 约束：浮窗与主窗口共享 index.html bundle（仅渲染 <PopupApp />），
// 因此本 preload 必须覆盖 PopupApp 及其依赖实际调用的全部方法，否则运行时 undefined。
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC } from '../shared/types'
import type {
  AssistantRecord,
  ChatChunkEvent,
  ChatDoneEvent,
  ChatErrorEvent,
  ConversationRecord,
  PopupPayload,
  ProviderRecord,
  ScreenshotCaptureResult,
  ScreenshotTarget,
  SendMessagePayload,
  UiPreferences
} from '../shared/types'
import type { PocketAPI } from './index'

type PopupApiShape = Pick<
  PocketAPI,
  | 'getUiPrefs'
  | 'getCodeBlockStates'
  | 'setCodeBlockState'
  | 'listProviders'
  | 'listAssistants'
  | 'getPopupPayload'
  | 'onPopupPayload'
  | 'onChatChunk'
  | 'onChatDone'
  | 'onChatError'
  | 'fetchModels'
  | 'createConversation'
  | 'sendMessage'
  | 'abortChat'
  | 'hidePopup'
  | 'captureScreenshot'
  | 'beginRegionSelect'
  | 'endRegionSelect'
>

const api: PopupApiShape = {
  // ── UI 偏好（字号档位等） ──
  getUiPrefs: (): Promise<{ ok: boolean; data?: UiPreferences; error?: string }> =>
    ipcRenderer.invoke(IPC.UI_GET_PREFS),
  // 浮窗里的 Markdown 也走 CodeBlock：与主窗口共用同一份展开态记忆
  getCodeBlockStates: (): Promise<{ ok: boolean; data?: Record<string, boolean>; error?: string }> =>
    ipcRenderer.invoke(IPC.CODE_BLOCK_STATE_GET),
  setCodeBlockState: (key: string, expanded: boolean): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.CODE_BLOCK_STATE_SET, { key, expanded }),

  // ── Providers / Assistants ──
  listProviders: (): Promise<ProviderRecord[]> =>
    ipcRenderer.invoke(IPC.PROVIDER_LIST),
  listAssistants: (): Promise<AssistantRecord[]> =>
    ipcRenderer.invoke(IPC.ASSISTANT_LIST),
  fetchModels: (id: string): Promise<string[]> =>
    ipcRenderer.invoke(IPC.PROVIDER_FETCH_MODELS, id),

  // ── Conversation / Chat ──
  createConversation: (
    assistantId?: string | null,
    title?: string
  ): Promise<ConversationRecord> =>
    ipcRenderer.invoke(IPC.CONVERSATION_CREATE, assistantId, title),
  sendMessage: (payload: SendMessagePayload): Promise<void> =>
    ipcRenderer.invoke(IPC.CHAT_SEND, payload),
  // §265：与 index.ts 同步——失败是以已 resolve 的 `{ok:false,error}` 回来的，类型不许说"不会失败"
  abortChat: (requestId: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.CHAT_ABORT, requestId),

  onChatChunk: (handler: (e: ChatChunkEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: ChatChunkEvent) => handler(data)
    ipcRenderer.on(IPC.CHAT_CHUNK_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.CHAT_CHUNK_EVENT, listener)
  },
  onChatDone: (handler: (e: ChatDoneEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: ChatDoneEvent) => handler(data)
    ipcRenderer.on(IPC.CHAT_DONE_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.CHAT_DONE_EVENT, listener)
  },
  onChatError: (handler: (e: ChatErrorEvent) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: ChatErrorEvent) => handler(data)
    ipcRenderer.on(IPC.CHAT_ERROR_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.CHAT_ERROR_EVENT, listener)
  },

  // ── Popup 自身 ──
  hidePopup: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.POPUP_HIDE),
  getPopupPayload: (): Promise<PopupPayload | null> =>
    ipcRenderer.invoke(IPC.POPUP_GET_PAYLOAD),
  onPopupPayload: (handler: (e: PopupPayload) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: PopupPayload) => handler(data)
    ipcRenderer.on(IPC.POPUP_PAYLOAD_EVENT, listener)
    return () => ipcRenderer.removeListener(IPC.POPUP_PAYLOAD_EVENT, listener)
  },
  // P1-4：截图由主进程捕获（先隐藏浮窗再抓），这里只发起与拿结果
  captureScreenshot: (
    target: ScreenshotTarget,
    rect?: import('../shared/types').ScreenshotRect
  ): Promise<ScreenshotCaptureResult> =>
    ipcRenderer.invoke(IPC.SCREENSHOT_CAPTURE, target, rect),
  beginRegionSelect: (): Promise<import('../shared/types').BeginRegionSelectResult> =>
    ipcRenderer.invoke(IPC.POPUP_BEGIN_REGION_SELECT),
  endRegionSelect: (): Promise<{ ok: true }> =>
    ipcRenderer.invoke(IPC.POPUP_END_REGION_SELECT)
}

contextBridge.exposeInMainWorld('pocketai', api)

export type PopupAPI = typeof api

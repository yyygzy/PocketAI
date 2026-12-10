// preload IPC bridge：会话与导出
import { ipcRenderer } from 'electron'
import type { ConversationRecord, ConversationExportPayload, ConversationExternalImportResult } from '../../shared/types'

export function createConversationApi(IPC: typeof import('../../shared/types').IPC) {
  return {
    // ---------- 会话 ----------
    listConversations: (assistantId?: string, isAgent?: boolean, archivedOnly?: boolean): Promise<ConversationRecord[]> =>
      ipcRenderer.invoke(IPC.CONVERSATION_LIST, assistantId, isAgent, archivedOnly),
    getConversation: (id: string): Promise<ConversationRecord | null | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_GET, id),
    listChildConversations: (id: string): Promise<ConversationRecord[] | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_LIST_CHILDREN, id),
    setConversationPinned: (id: string, pinned: boolean): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_SET_PINNED, id, pinned),
    setConversationArchived: (id: string, archived: boolean): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_SET_ARCHIVED, id, archived),
    createConversation: (assistantId?: string | null, title?: string): Promise<ConversationRecord> =>
      ipcRenderer.invoke(IPC.CONVERSATION_CREATE, assistantId, title),
    deleteConversation: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_DELETE, id),
    deleteConversations: (ids: string[]): Promise<{ ok: boolean; deleted: number }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_BATCH_DELETE, ids),
    renameConversation: (id: string, title: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_RENAME, id, title),
    exportConversationMd: (id: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_MD, id),
    exportConversationHtml: (id: string, html: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_HTML, id, html),
    exportConversationsBatch: (files: Array<{ name: string; content: string }>): Promise<{ ok: boolean; canceled?: boolean; count?: number; dir?: string; failed?: string[]; error?: string }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_BATCH, files),
    exportMessages: (payload: { defaultName: string; content: string }): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_MESSAGES, payload),
    // 导出拖拽：prepare 预写临时文件（pointerdown 异步调），startDrag 在 dragstart 里同步 send
    prepareExportDrag: (payload: { defaultName: string; ext: 'md' | 'png'; content: string }): Promise<{ ok: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.EXPORT_PREPARE_DRAG, payload),
    startExportDrag: (path: string): void =>
      ipcRenderer.send(IPC.EXPORT_START_DRAG, { path }),
    exportConversationPdf: (id: string, html: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_PDF, id, html),
    exportConversationsPdfBatch: (files: Array<{ name: string; content: string }>): Promise<{ ok: boolean; canceled?: boolean; count?: number; dir?: string; failed?: string[]; error?: string }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_PDF_BATCH, files),
    exportConversationEncrypted: (id: string, password: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_EXPORT_ENCRYPTED, id, password),
    importConversationEncrypted: (password: string): Promise<{ ok: boolean; canceled?: boolean; conversationId?: string; messageCount?: number; error?: string }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_IMPORT_ENCRYPTED, password),
    importConversation: (payload: ConversationExportPayload): Promise<{ ok: boolean; conversationId?: string; messageCount?: number; error?: string }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_IMPORT, payload),
    /** 外部平台记录导入（ChatGPT/Claude；渲染端读好文件文本传入，≤10 个文件）；assistantId 指定归属助手，null=自由会话 */
    importExternalConversations: (
      files: Array<{ name: string; text: string }>,
      assistantId?: string | null
    ): Promise<ConversationExternalImportResult> =>
      ipcRenderer.invoke(IPC.CONVERSATION_IMPORT_EXTERNAL, { files, assistantId: assistantId ?? null }),
    getSmartTitleEnabled: (): Promise<boolean> =>
      ipcRenderer.invoke(IPC.CONVERSATION_SMART_TITLE_GET),
    setSmartTitleEnabled: (enabled: boolean): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_SMART_TITLE_SET, enabled),
    getConversationDraft: (id: string): Promise<string> =>
      ipcRenderer.invoke(IPC.CONVERSATION_DRAFT_GET, id),
    setConversationDraft: (id: string, draft: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_DRAFT_SET, id, draft),
    deleteConversationIfEmpty: (id: string): Promise<{ deleted: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_DELETE_IF_EMPTY, id),
    cleanupEmptyConversations: (): Promise<{ deleted: number }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_CLEANUP_EMPTY),
    listConversationGroups: (assistantId?: string | null): Promise<import('../../shared/types').ConversationGroupRecord[]> =>
      ipcRenderer.invoke(IPC.CONVERSATION_GROUP_LIST, assistantId ?? null),
    createConversationGroup: (assistantId: string | null, name: string): Promise<import('../../shared/types').ConversationGroupRecord> =>
      ipcRenderer.invoke(IPC.CONVERSATION_GROUP_CREATE, assistantId, name),
    renameConversationGroup: (id: string, name: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_GROUP_RENAME, id, name),
    deleteConversationGroup: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_GROUP_DELETE, id),
    /** 改归属助手（assistantId=null=自由会话）；分组按助手过滤，移动会清组 */
    setConversationAssistant: (
      payload: import('../../shared/types').ConversationSetAssistantPayload
    ): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke(IPC.CONVERSATION_SET_ASSISTANT, payload),
      setConversationGroup: (convId: string, groupId: string | null): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_SET_GROUP, convId, groupId),
    setConversationNote: (convId: string, note: string | null): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_SET_NOTE, convId, note),
    setConversationSystemPromptOverride: (convId: string, text: string | null): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_SET_SYSTEM_PROMPT_OVERRIDE, convId, text),
    /** v57：记住本会话的 Agent 模式开关（按会话各自记住，重启/切会话都从这里恢复） */
    setConversationAgentMode: (convId: string, on: boolean): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_SET_AGENT_MODE, convId, on),
    /** v93：顶部手选目标选了即存；null=清空（回退到实际使用的 modelLabel） */
    setConversationSelectedModel: (convId: string, label: string | null): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.CONVERSATION_SET_SELECTED_MODEL, convId, label),
  }
}

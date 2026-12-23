// preload IPC bridge：笔记与文件
import { ipcRenderer } from 'electron'
import type { ArtifactMeta, ArtifactPdfExportResult, ArtifactPreview, ArtifactTextResult, AttachmentDocumentParseResult, ProjectPreview, ProjectOpenDirResult, ProjectZipAbsResult, FileEntry, FileReadResult, FileOpResult, Note, PromptSnippetRecord } from '../../shared/types'

export function createNotesFilesApi(IPC: typeof import('../../shared/types').IPC) {
  return {
    // ---------- 笔记 ----------
    // §332：这七条改前的返回类型只写成功形状（`Note[]`／`Note`／`Note | null`／`{ ok: boolean }`）⇒
    // safeHandle 把抛错与 zod 拒绝折成 resolve 的 `{ok:false}` 时，tsc 不会逼调用点判，
    // 失败对象就被当记录用（本批崩屏两条的温床）。口径同 §318／§330／§331。
    listNotes: (): Promise<Note[] | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
      ipcRenderer.invoke(IPC.NOTES_LIST),
    getNote: (
      id: string
    ): Promise<Note | null | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
      ipcRenderer.invoke(IPC.NOTES_GET, id),
    createNote: (input: {
      title?: string
      content?: string
      tags?: string[]
    }): Promise<Note | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
      ipcRenderer.invoke(IPC.NOTES_CREATE, input),
    updateNote: (
      id: string,
      patch: Partial<Pick<Note, 'title' | 'content' | 'pinned'>> & {
        tags?: string[]
        expectedUpdatedAt?: number
      }
    ): Promise<Note | null | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
      ipcRenderer.invoke(IPC.NOTES_UPDATE, id, patch),
    deleteNote: (
      id: string
    ): Promise<{ ok: true } | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
      ipcRenderer.invoke(IPC.NOTES_DELETE, id),
    searchNotes: (
      keyword: string
    ): Promise<Note[] | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
      ipcRenderer.invoke(IPC.NOTES_SEARCH, keyword),
    exportNote: (
      id: string
    ): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.NOTES_EXPORT, id),

    // ---------- 提示词片段 ----------
    listPromptSnippets: (): Promise<PromptSnippetRecord[]> => ipcRenderer.invoke(IPC.SNIPPETS_LIST),
    createPromptSnippet: (input: {
      title: string
      content: string
    }): Promise<PromptSnippetRecord> => ipcRenderer.invoke(IPC.SNIPPETS_CREATE, input),
    updatePromptSnippet: (
      id: string,
      patch: Partial<Pick<PromptSnippetRecord, 'title' | 'content'>>
    ): Promise<PromptSnippetRecord | null> => ipcRenderer.invoke(IPC.SNIPPETS_UPDATE, id, patch),
    deletePromptSnippet: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.SNIPPETS_DELETE, id),
    exportPromptSnippets: (): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.SNIPPETS_EXPORT),
    importPromptSnippets: (): Promise<{ ok: boolean; canceled?: boolean; imported?: number; overwritten?: number; skipped?: number; error?: string }> =>
      ipcRenderer.invoke(IPC.SNIPPETS_IMPORT),

    // ---------- 聊天附件 ----------
    parseAttachmentDocument: (
      name: string,
      base64: string
    ): Promise<AttachmentDocumentParseResult | { ok: false; error: string; ipcCode?: string; ipcArgs?: string }> =>
      ipcRenderer.invoke(IPC.ATTACHMENT_PARSE_DOC, name, base64),

    // ---------- 文件模块 ----------
    listFiles: (relDir: string): Promise<FileEntry[]> =>
      ipcRenderer.invoke(IPC.FILE_LIST, relDir),
    readFile: (relPath: string): Promise<FileReadResult> =>
      ipcRenderer.invoke(IPC.FILE_READ, relPath),
    uploadFile: (relDir: string, name: string, base64: string): Promise<FileOpResult> =>
      ipcRenderer.invoke(IPC.FILE_UPLOAD, relDir, name, base64),
    mkdir: (relDir: string, name: string): Promise<FileOpResult> =>
      ipcRenderer.invoke(IPC.FILE_MKDIR, relDir, name),
    deleteFile: (relPath: string): Promise<FileOpResult> =>
      ipcRenderer.invoke(IPC.FILE_DELETE, relPath),
    saveFileAs: (relPath: string): Promise<FileOpResult> =>
      ipcRenderer.invoke(IPC.FILE_SAVE_AS, relPath),
    openFileLocation: (relPath: string): Promise<FileOpResult> =>
      ipcRenderer.invoke(IPC.FILE_OPEN_LOCATION, relPath),
    openFileExternal: (relPath: string): Promise<FileOpResult> =>
      ipcRenderer.invoke(IPC.FILE_OPEN_EXTERNAL, relPath),

    // ---------- 成品文件（v67）：另存/打开/定位复用上面的文件模块通道 ----------
    listArtifacts: (conversationId?: string | null): Promise<ArtifactMeta[]> =>
      ipcRenderer.invoke(IPC.ARTIFACT_LIST, conversationId ?? null),
    previewArtifact: (id: string): Promise<ArtifactPreview | null> =>
      ipcRenderer.invoke(IPC.ARTIFACT_PREVIEW, id),
    deleteArtifact: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.ARTIFACT_DELETE, id),
    // 导出 PDF：读全文单独一条（file:read 只给 256KB，会静默截断）；导出的 PDF 不入库
    readArtifactText: (id: string): Promise<ArtifactTextResult> =>
      ipcRenderer.invoke(IPC.ARTIFACT_READ_TEXT, id),
    exportArtifactPdf: (id: string, html: string): Promise<ArtifactPdfExportResult> =>
      ipcRenderer.invoke(IPC.ARTIFACT_EXPORT_PDF, id, html),

    // ---------- 多文件项目（v70）：目录形态产物 ----------
    previewProject: (id: string): Promise<ProjectPreview | null> =>
      ipcRenderer.invoke(IPC.PROJECT_PREVIEW, id),
    deleteProject: (id: string): Promise<{ ok: boolean; code?: string; path?: string; message?: string }> =>
      ipcRenderer.invoke(IPC.PROJECT_DELETE, id),
    exportProjectZip: (
      id: string
    ): Promise<{ ok: boolean; fileName?: string; relPath?: string; bytes?: number; code?: string; path?: string; message?: string }> =>
      ipcRenderer.invoke(IPC.PROJECT_EXPORT_ZIP, id),
    // 工作目录项目：只认绝对路径；主进程会重新校验落在 Agent 工作目录内
    openProjectDir: (absPath: string): Promise<ProjectOpenDirResult> =>
      ipcRenderer.invoke(IPC.PROJECT_OPEN_DIR, absPath),
    exportProjectZipAbs: (absPath: string): Promise<ProjectZipAbsResult> =>
      ipcRenderer.invoke(IPC.PROJECT_EXPORT_ZIP_ABS, absPath),
  }
}

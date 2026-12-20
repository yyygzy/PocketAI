// preload IPC bridge：知识库
import { ipcRenderer } from 'electron'
import type { KbEvalPreflight, KbEvalRunResult } from '../../shared/kb-eval'
import type {
  KbSaveResult,
  KnowledgeBase,
  KbDocument,
  KbChunk,
  KbIngestStatus,
  KbSource,
  KbSourceRefreshResult,
  RetrievalLogRecord,
  RetrievalResult
} from '../../shared/types'

export function createKnowledgeApi(IPC: typeof import('../../shared/types').IPC) {
  return {
    // ---------- 知识库 ----------
    listKnowledgeBases: (): Promise<KnowledgeBase[]> => ipcRenderer.invoke(IPC.KB_LIST),
    getKnowledgeBase: (id: string): Promise<KnowledgeBase | null> =>
      ipcRenderer.invoke(IPC.KB_GET, id),
    saveKnowledgeBase: (
      record: Partial<KnowledgeBase> & { name: string }
    ): Promise<KbSaveResult> =>
      ipcRenderer.invoke(IPC.KB_SAVE, record),
    deleteKnowledgeBase: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.KB_DELETE, id),

    listKbDocuments: (kbId: string): Promise<KbDocument[]> =>
      ipcRenderer.invoke(IPC.KB_DOC_LIST, kbId),
    addKbFiles: (
      kbId: string
    ): Promise<{ docs: KbDocument[]; skippedSameSource: number; skippedSameContent: number }> =>
      ipcRenderer.invoke(IPC.KB_DOC_ADD_FILE, kbId),
    addKbFolder: (kbId: string): Promise<{
      docs: KbDocument[]
      skippedCount: number
      truncated: boolean
      skippedSameSource: number
      skippedSameContent: number
    }> => ipcRenderer.invoke(IPC.KB_DOC_ADD_FOLDER, kbId),
    addKbUrl: (kbId: string, url: string, title?: string): Promise<{ doc: KbDocument | null; duplicated: boolean }> =>
      ipcRenderer.invoke(IPC.KB_DOC_ADD_URL, kbId, url, title),
    addKbText: (kbId: string, text: string, title: string): Promise<KbDocument | null> =>
      ipcRenderer.invoke(IPC.KB_DOC_ADD_TEXT, kbId, text, title),
    deleteKbDocument: (docId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.KB_DOC_DELETE, docId),
    reindexKbDocument: (kbId: string, docId: string): Promise<KbDocument> =>
      ipcRenderer.invoke(IPC.KB_DOC_REINDEX, kbId, docId),
    /** 读取 txt 文档原文供编辑（非 txt/旧版无原文返回 null） */
    getKbDocText: (docId: string): Promise<{ title: string; text: string } | null> =>
      ipcRenderer.invoke(IPC.KB_DOC_GET_TEXT, docId),
    /** 编辑 txt 文档标题+原文（保存后后台自动重建索引） */
    updateKbDocText: (
      docId: string,
      title: string,
      text: string
    ): Promise<KbDocument | { ok: false; error: string; ipcCode?: string; ipcArgs?: unknown[] }> =>
      ipcRenderer.invoke(IPC.KB_DOC_UPDATE_TEXT, docId, title, text),
    /** 重命名文档标题（全部类型，不重建索引） */
    renameKbDocument: (
      docId: string,
      title: string
    ): Promise<KbDocument | { ok: false; error: string; ipcCode?: string; ipcArgs?: unknown[] }> =>
      ipcRenderer.invoke(IPC.KB_DOC_RENAME, docId, title),
    checkKbUpdates: (kbId: string): Promise<{
      checked: number
      unchanged: number
      issues: { docId: string; title: string; source: string; kind: 'changed' | 'missing' }[]
    }> => ipcRenderer.invoke(IPC.KB_SYNC_CHECK, kbId),
    /** 导入进度快照：队列（排队/进行中/失败）+ 单篇阶段（解析/分块/向量化 x/y） */
    getKbIngestStatus: (): Promise<KbIngestStatus> => ipcRenderer.invoke(IPC.KB_INGEST_STATUS),
    /** 重新按条件请求抓取网页文档（内容未变化时只更新抓取时间） */
    refreshKbUrl: (docId: string): Promise<KbDocument> =>
      ipcRenderer.invoke(IPC.KB_DOC_REFRESH_URL, docId),
    /** 文件夹来源（v97）：路径 + 上次扫描时间 */
    listKbSources: (kbId: string): Promise<KbSource[]> =>
      ipcRenderer.invoke(IPC.KB_SOURCE_LIST, kbId),
    /** 增量刷新一个文件夹来源：只处理上次扫描后更新过的文件 */
    refreshKbSource: (kbId: string, sourceId: string): Promise<KbSourceRefreshResult> =>
      ipcRenderer.invoke(IPC.KB_SOURCE_REFRESH, kbId, sourceId),
    removeKbSource: (sourceId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.KB_SOURCE_REMOVE, sourceId),
    setKbDocEnabled: (kbId: string, docId: string, enabled: boolean): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.KB_DOC_SET_ENABLED, kbId, docId, enabled),
    /** 选一份评测集 JSON；返回主进程签发的路径令牌（SEC-6），渲染层拿不到绝对路径 */
    pickKbEvalSet: (): Promise<{ token: string; fileName: string } | null> =>
      ipcRenderer.invoke(IPC.KB_EVAL_PICK),
    /** 运行前预检：对照库内文档列出不存在/停用/无分块的期望目标（不消耗令牌） */
    checkKbEvalSet: (kbId: string, token: string): Promise<KbEvalPreflight> =>
      ipcRenderer.invoke(IPC.KB_EVAL_CHECK, kbId, token),
    /** 按卷子逐条跑真检索打分；k 不传 = 用该库自己的 topN */
    runKbEval: (kbId: string, token: string, k?: number): Promise<KbEvalRunResult> =>
      ipcRenderer.invoke(IPC.KB_EVAL_RUN, kbId, token, k),

    listKbChunks: (docId: string): Promise<KbChunk[]> =>
      ipcRenderer.invoke(IPC.KB_CHUNK_LIST, docId),
    retrieveKb: (kbIds: string[], query: string): Promise<RetrievalResult> =>
      ipcRenderer.invoke(IPC.KB_RETRIEVE, kbIds, query),
    retrieveKbDebug: (kbIds: string[], query: string): Promise<{ result: RetrievalResult; diagnostics: import('../../shared/types').RetrievalDiagnostics }> =>
      ipcRenderer.invoke(IPC.KB_RETRIEVE_DEBUG, kbIds, query),
    /** 最近检索日志（跨重启可查）；kbId 为空=全部库，limit 为空=默认条数 */
    listRetrievalLogs: (
      kbId?: string | null,
      limit?: number | null
    ): Promise<{ ok: true; logs: RetrievalLogRecord[] } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.KB_RETRIEVAL_LOG_LIST, kbId ?? null, limit ?? null),
    /** 清空检索日志；kbId 为空=全部清空 */
    clearRetrievalLogs: (
      kbId?: string | null
    ): Promise<{ ok: true; removed: number } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.KB_RETRIEVAL_LOG_CLEAR, kbId ?? null),
  }
}

// preload IPC bridge：运行时与内容生成
import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { OllamaRuntimeStatus, OllamaInstallEvent, DataMigrationProgress, OllamaPullEvent, SystemOneRequest, SystemOneResponse, PythonRuntime, NodeRuntime, TranslateRequestPayload, TranslateChunkEvent, TranslateLang, TranslatePrivacyDivert, TranslateMemoryInfo, TranslationRecord, GlossaryTerm, ImageGeneratePayload, ImageResult, ImageListItem } from '../../shared/types'

export function createRuntimeApi(IPC: typeof import('../../shared/types').IPC) {
  return {
    // ---------- Python 运行时 ----------
    listPythonRuntimes: (): Promise<PythonRuntime[]> => ipcRenderer.invoke(IPC.PYTHON_RUNTIME_LIST),
    downloadPortablePython: (): Promise<PythonRuntime> => ipcRenderer.invoke(IPC.PYTHON_RUNTIME_DOWNLOAD),
    // v91 P2：便携 Python 自动配置开关（全局）
    getPythonAutoProvision: (): Promise<boolean | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.PYTHON_AUTO_PROVISION_GET),
    setPythonAutoProvision: (on: boolean): Promise<{ ok: true; enabled: boolean } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.PYTHON_AUTO_PROVISION_SET, on),

    // ---------- Node 运行时（U-06 批次②） ----------
    listNodeRuntimes: (): Promise<NodeRuntime[]> => ipcRenderer.invoke(IPC.NODE_RUNTIME_LIST),
    downloadPortableNode: (): Promise<NodeRuntime> => ipcRenderer.invoke(IPC.NODE_RUNTIME_DOWNLOAD),
    getBuiltinNodeSwitch: (): Promise<boolean | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.NODE_BUILTIN_SWITCH_GET),
    setBuiltinNodeSwitch: (on: boolean): Promise<{ ok: true; enabled: boolean } | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.NODE_BUILTIN_SWITCH_SET, on),

    // ---------- 翻译 ----------
    translate: (
      payload: TranslateRequestPayload
    ): Promise<
      | { ok: true; content: string; privacyDivert?: TranslatePrivacyDivert; fromMemory?: TranslateMemoryInfo }
      | { ok: false; aborted: boolean; error: string }
    > =>
      ipcRenderer.invoke(IPC.TRANSLATE_RUN, payload),
    abortTranslate: (requestId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.TRANSLATE_ABORT, requestId),
    onTranslateChunk: (handler: (e: TranslateChunkEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: TranslateChunkEvent) => handler(data)
      ipcRenderer.on(IPC.TRANSLATE_CHUNK_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.TRANSLATE_CHUNK_EVENT, listener)
    },
    listTranslations: (): Promise<TranslationRecord[]> => ipcRenderer.invoke(IPC.TRANSLATION_LIST),
    deleteTranslation: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.TRANSLATION_DELETE, id),
    clearTranslations: (
      lang?: string
    ): Promise<{ ok: boolean; canceled?: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.TRANSLATION_CLEAR, lang),
    listGlossary: (): Promise<GlossaryTerm[]> => ipcRenderer.invoke(IPC.GLOSSARY_LIST),
    saveGlossaryTerm: (input: {
      sourceTerm: string
      targetTerm: string
      sourceLang: Exclude<TranslateLang, 'auto'>
      targetLang: Exclude<TranslateLang, 'auto'>
    }): Promise<GlossaryTerm | { ok: false; error: string }> => ipcRenderer.invoke(IPC.GLOSSARY_SAVE, input),
    updateGlossaryTerm: (
      id: string,
      input: {
        sourceTerm: string
        targetTerm: string
        sourceLang: Exclude<TranslateLang, 'auto'>
        targetLang: Exclude<TranslateLang, 'auto'>
      }
    ): Promise<GlossaryTerm | { ok: false; error: string }> =>
      ipcRenderer.invoke(IPC.GLOSSARY_UPDATE, id, input),
    deleteGlossaryTerm: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.GLOSSARY_DELETE, id),
    exportGlossary: (): Promise<{
      ok: boolean
      canceled?: boolean
      path?: string
      count?: number
      error?: string
    }> => ipcRenderer.invoke(IPC.GLOSSARY_EXPORT),
    importGlossary: (): Promise<{
      ok: boolean
      canceled?: boolean
      imported?: number
      skipped?: number
      error?: string
    }> => ipcRenderer.invoke(IPC.GLOSSARY_IMPORT),
    importDocument: (): Promise<{
      ok: boolean
      canceled?: boolean
      text?: string
      truncated?: boolean
      count?: number
      error?: string
    }> => ipcRenderer.invoke(IPC.TRANSLATE_IMPORT_DOCUMENT),
    exportBilingual: (payload: {
      sourceText: string
      targetText: string
      sourceLang: TranslateLang
      targetLang: Exclude<TranslateLang, 'auto'>
      style: 'standard' | 'fluent' | 'literal' | 'formal'
      lang?: string
    }): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.TRANSLATE_EXPORT_BILINGUAL, payload),

    // ---------- 绘图（图像生成） ----------
    generateImage: (payload: ImageGeneratePayload): Promise<ImageResult> =>
      ipcRenderer.invoke(IPC.IMAGES_GENERATE, payload),
    abortImage: (requestId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.IMAGES_ABORT, requestId),
    listImages: (): Promise<ImageListItem[]> => ipcRenderer.invoke(IPC.IMAGES_LIST),
    getImageFile: (id: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.IMAGES_GET_FILE, id),
    deleteImage: (id: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.IMAGES_DELETE, id),
    saveImageAs: (id: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.IMAGES_SAVE_AS, id),
    /** 灯箱：复制图片 data URL 到系统剪贴板 */
    writeImageClipboard: (dataUrl: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke(IPC.CLIPBOARD_WRITE_IMAGE, { dataUrl }),
    /** 灯箱：图片 data URL 另存为（用户取消返回 { canceled: true }） */
    saveDataUrlImage: (
      dataUrl: string,
      defaultName?: string
    ): Promise<{ canceled: true } | { path: string }> =>
      ipcRenderer.invoke(IPC.IMAGE_SAVE_DATAURL, { dataUrl, defaultName }),

    // ---------- Ollama 便携运行时 ----------
    getOllamaStatus: (): Promise<OllamaRuntimeStatus> =>
      ipcRenderer.invoke(IPC.OLLAMA_GET_STATUS),
    installOllama: (): Promise<OllamaRuntimeStatus> =>
      ipcRenderer.invoke(IPC.OLLAMA_INSTALL),
    startOllama: (): Promise<{ ok: boolean; status?: OllamaRuntimeStatus; error?: string }> =>
      ipcRenderer.invoke(IPC.OLLAMA_START),
    stopOllama: (): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.OLLAMA_STOP),
    stopSystemOllama: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.OLLAMA_STOP_SYSTEM),
    listOllamaModels: (): Promise<string[]> =>
      ipcRenderer.invoke(IPC.OLLAMA_LIST_MODELS),
    pullOllamaModel: (model: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.OLLAMA_PULL, model),
    abortOllamaPull: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.OLLAMA_PULL_ABORT),
    onOllamaInstallEvent: (handler: (e: OllamaInstallEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: OllamaInstallEvent) => handler(data)
      ipcRenderer.on(IPC.OLLAMA_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.OLLAMA_EVENT, listener)
    },
    // U-12③：数据目录迁移进度（迁移进度窗消费；主窗口订阅无害）
    onMigrationProgress: (handler: (e: DataMigrationProgress) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: DataMigrationProgress) => handler(data)
      ipcRenderer.on(IPC.MIGRATION_PROGRESS, listener)
      return () => ipcRenderer.removeListener(IPC.MIGRATION_PROGRESS, listener)
    },
    onOllamaPullEvent: (handler: (e: OllamaPullEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, data: OllamaPullEvent) => handler(data)
      ipcRenderer.on(IPC.OLLAMA_PULL_EVENT, listener)
      return () => ipcRenderer.removeListener(IPC.OLLAMA_PULL_EVENT, listener)
    },
    getOllamaMirror: (): Promise<{ ok: boolean; mirror?: string }> =>
      ipcRenderer.invoke(IPC.OLLAMA_MIRROR_GET),
    setOllamaMirror: (prefix: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.OLLAMA_MIRROR_SET, prefix),
    /** Ollama keep_alive：模型驻留时长（prefix cache 命中前提）；空串＝用默认 5 分钟 */
    getOllamaKeepAlive: (): Promise<{ ok: boolean; keepAlive?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.OLLAMA_KEEPALIVE_GET),
    setOllamaKeepAlive: (value: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.OLLAMA_KEEPALIVE_SET, value),
    /** Ollama Jev 决策模型（/v1/systemone，Ollama ≥0.35；模型需先 pull） */
    runOllamaSystemOne: (req: SystemOneRequest): Promise<{ ok: boolean; data?: SystemOneResponse; error?: string }> =>
      ipcRenderer.invoke(IPC.OLLAMA_SYSTEMONE, req),
    /** 从本地基础模型派生一个带大 num_ctx 的版本（native /api/create） */
    createOllamaContextModel: (req: { from: string; model: string; numCtx: number }): Promise<{
      ok: boolean; error?: string; providerId?: string; model?: string; numCtx?: number;
      windows?: Record<string, number>; windowRejected?: string | null
    }> => ipcRenderer.invoke(IPC.OLLAMA_CREATE_CONTEXT_MODEL, req)
  }
}

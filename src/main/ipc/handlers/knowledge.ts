// 知识库 IPC：库管理 / 文档摄取 / 分块预览 / 检索测试（含免费版数量门控）
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { BrowserWindow, dialog } from 'electron'
import { IPC, KB_ASK_MAX_HISTORY } from '../../../shared/types'
import type { KbSourceType, KnowledgeBase } from '../../../shared/types'
import { dbService } from '../../db/database'
import { kbRepo } from '../../db/repositories/kb.repo'
import { kbDocRepo } from '../../db/repositories/kb-doc.repo'
import { kbChunkRepo } from '../../db/repositories/kb-chunk.repo'
import { kbAskSessionRepo } from '../../db/repositories/kb-ask-session.repo'
import { kbSourceRepo } from '../../db/repositories/kb-source.repo'
import { kbRetrievalLogRepo } from '../../db/repositories/kb-retrieval-log.repo'
import { setRetrievalLogSink } from '../../knowledge/retrieval-log'
import { ingestionService } from '../../knowledge/ingestion'
import { indexQueue } from '../../knowledge/index-queue'
import { ragService } from '../../knowledge/rag'
import { kbAskService } from '../../knowledge/ask-service'
import { getKbAskRetention, setKbAskRetention } from '../../knowledge/ask-retention-config'
import { checkKbFileUpdates } from '../../knowledge/sync-check'
import { countDocsNeedingReindex, detectKbConfigChanges } from '../../knowledge/reindex-detection'
import { scanFolderFiles, KB_MAX_FILE_BYTES } from '../../knowledge/folder-scan'
import { planFileIngest } from '../../knowledge/dedupe'
import { estimateImport } from '../../knowledge/import-estimate'
import { refreshKbFolderSources } from '../../knowledge/folder-source'
import { kbEvalFileName, runKbEvalSet, checkKbEvalSet, KB_EVAL_MAX_K } from '../../knowledge/kb-eval-runner'
import { issuePathToken, peekPathToken, dropPathToken } from '../dialog-path-token'
import { detectSourceType, parseDocumentBytes } from '../../knowledge/parsers'
import { assertCanCreateKb } from '../../license/license'
import { safeHandle, argsSchema } from '../safe-handle'
import { writeFileAtomicSync } from '../../files/atomic-write'
import {
  kbSaveSchema,
  kbDocAddUrlArgsSchema,
  kbDocAddTextArgsSchema,
  kbDocGetTextArgsSchema,
  kbDocUpdateTextArgsSchema,
  kbDocRenameArgsSchema,
  kbRetrieveArgsSchema,
  kbRetrievalLogListArgsSchema,
  kbRetrievalLogClearArgsSchema
} from '../../../shared/schemas/knowledge'
import { idSchema } from '../../../shared/schemas/providers'
import { buildKbAskSessionMarkdown, safeFileName } from '../../../shared/export-markdown'
import type { KbAskSessionRecord, KbDocument } from '../../../shared/types'

const baseName = (p: string): string => p.split(/[\\/]/).pop() || p

/** 文件路径 → 源类型；入口已用 assertFilesIngestable 挡过不支持的类型，这里只把 null 收窄掉 */
function sourceTypeOf(filePath: string): KbSourceType {
  const type = detectSourceType(filePath)
  if (!type) throw new Error(`不支持的文档格式：${baseName(filePath)}`)
  return type
}

/**
 * 单文件入口的拒绝闸：类型不支持（.doc/.ppt/.zip 等）与超过大小上限的文件不建文档行。
 * 以前这些会照常入队——前者被当 txt 读出乱码还标 ready，后者让解析器把整个文件读进内存。
 */
function assertFilesIngestable(unsupported: string[], oversize: string[]): void {
  if (unsupported.length === 0 && oversize.length === 0) return
  const names = (paths: string[]): string =>
    `${paths.slice(0, 3).map(baseName).join('、')}${paths.length > 3 ? ` 等 ${paths.length} 个文件` : ''}`
  const parts: string[] = []
  if (unsupported.length > 0) {
    parts.push(`${names(unsupported)} 格式不支持（支持 PDF/DOCX/XLSX/CSV/HTML/TXT/MD 与图片）`)
  }
  if (oversize.length > 0) {
    parts.push(`${names(oversize)} 超过单文件 ${Math.round(KB_MAX_FILE_BYTES / 1024 / 1024)}MB 上限`)
  }
  throw new Error(
    `${parts.join('；')}，本次导入已取消。请把源文件另存为 PDF 或 DOCX（或压缩体积）后重新导入`
  )
}

/**
 * 添加入口的前置校验：没选 Embedding 模型时入库必失败。
 * 以前是放行 ⇒ 批量导入逐篇进 error，用户得一篇篇点开才知道是配置问题。
 */
function assertKbEmbeddingReady(kbId: string): void {
  const kb = kbRepo.get(kbId)
  if (!kb) throw new Error('知识库不存在')
  if (!kb.embeddingProviderId || !kb.embeddingModel) {
    throw new Error(
      '该知识库还没有选择 Embedding 模型：请先在知识库设置里选择模型并保存，再导入文档（否则每篇都会入库失败）'
    )
  }
}

/**
 * 导入前的预估确认（原生弹窗）。
 * 放在主进程是因为文件路径不能交给渲染层；确认发生在 insert 之前，
 * 用户能先看到「N 篇 / 约 M 字 / 预计 K 个分块」再决定，而不是点完才发现要跑几十分钟。
 */
async function confirmImportEstimate(
  win: BrowserWindow | undefined,
  kbId: string,
  files: string[],
  skippedNote: string
): Promise<boolean> {
  const kb = kbRepo.get(kbId)
  const est = estimateImport(files, kb?.chunkSize ?? 800, kb?.chunkOverlap ?? 200)
  if (est.files === 0) return true
  const options = {
    type: 'info' as const,
    title: '确认导入',
    message: `将导入 ${est.files} 篇文档`,
    detail: `约 ${est.chars.toLocaleString()} 字，预计 ${est.chunks.toLocaleString()} 个分块。${skippedNote}`,
    buttons: ['取消', '开始导入'],
    defaultId: 1,
    cancelId: 0,
    noLink: true
  }
  const r = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
  return r.response === 1
}

export function registerKnowledgeHandlers(): void {
  // 检索日志落库 sink：rag 只组装摘要不碰数据库，在这里接上写库（检索日志是旁路，写失败不影响检索）
  setRetrievalLogSink((evt) => kbRetrievalLogRepo.append(evt))

  safeHandle(IPC.KB_LIST, () => kbRepo.list())
  safeHandle(IPC.KB_GET, (_e, id: string) => kbRepo.get(id), argsSchema(idSchema))
  safeHandle(IPC.KB_SAVE, (_e, record: Partial<KnowledgeBase> & { name: string }) => {
    // License 门控：免费版限制知识库数量（新建场景）
    if (!record.id || !kbRepo.get(record.id)) {
      assertCanCreateKb(kbRepo.list().length)
    }
    // §334 A9 / KB 升级阶段 1：检测需要重建索引的配置变更——
    // embedding provider/model 改后旧向量维度失配，chunkSize/chunkOverlap 改后旧分块边界失效，
    // 两者都会让检索静默退化，必须提醒重建（只提示、不自动重建）。
    const existing = record.id ? kbRepo.get(record.id) : null
    const change = detectKbConfigChanges(existing, record)
    const saved = kbRepo.save(record)
    if (!change.needReindex || !existing) return saved
    return {
      ...saved,
      ...(change.embeddingChanged ? { embeddingChanged: true } : {}),
      chunkingChanged: change.chunkingChanged,
      needReindex: true,
      needReindexDocCount: countDocsNeedingReindex(kbDocRepo.list(existing.id))
    }
  }, argsSchema(kbSaveSchema))
  safeHandle(IPC.KB_DELETE, (_e, id: string) => {
    ingestionService.deleteKb(id)
    return { ok: true }
  }, argsSchema(idSchema))

  // ---------- 知识库文档 ----------
  safeHandle(IPC.KB_DOC_LIST, (_e, kbId: string) => kbDocRepo.list(kbId), argsSchema(idSchema))

  safeHandle(IPC.KB_DOC_ADD_FILE, async (e, kbId: string) => {
    assertKbEmbeddingReady(kbId)
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined
    const result = await dialog.showOpenDialog(win!, {
      title: '选择知识库文档',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '文档', extensions: ['pdf', 'docx', 'xlsx', 'xls', 'html', 'htm', 'txt', 'md', 'markdown', 'csv', 'json'] },
        { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { docs: [], skippedSameSource: 0, skippedSameContent: 0 }
    }

    // 重复的拦在这里（同路径 / 同内容指纹），解析与 embedding 一次都不花
    const plan = await planFileIngest(kbId, result.filePaths)
    // 类型不支持 / 超限的文件在入口就拒掉：此时还没 insert 任何文档行，用户改格式重试即可
    assertFilesIngestable(
      plan.accepted.filter((p) => detectSourceType(p) === null),
      plan.oversize
    )
    const skippedNote =
      plan.skippedSameSource + plan.skippedSameContent > 0
        ? `另有 ${plan.skippedSameSource} 篇同路径、${plan.skippedSameContent} 篇内容相同的文档会被跳过。`
        : ''
    if (!(await confirmImportEstimate(win, kbId, plan.accepted, skippedNote))) {
      return { docs: [], skippedSameSource: 0, skippedSameContent: 0 }
    }
    const docs: KbDocument[] = []
    const toIndex: KbDocument[] = []
    for (const p of plan.accepted) {
      // 并发窗口可能刚插过同一路径：唯一索引兜底，只有新建的那篇才排队
      const { doc, created } = kbDocRepo.insertOrGet({
        kbId,
        source: p,
        sourceType: sourceTypeOf(p),
        title: p
      })
      docs.push(doc)
      if (created) toIndex.push(doc)
    }
    // 后台异步入库（不阻塞 IPC），前端轮询文档状态
    for (const doc of toIndex) {
      indexQueue.enqueue({ kbId, docId: doc.id, kind: 'file' })
    }
    return {
      docs,
      skippedSameSource: plan.skippedSameSource,
      skippedSameContent: plan.skippedSameContent
    }
  }, argsSchema(idSchema))

  safeHandle(IPC.KB_DOC_ADD_FOLDER, async (e, kbId: string) => {
    assertKbEmbeddingReady(kbId)
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined
    const result = await dialog.showOpenDialog(win!, {
      title: '选择要导入的文件夹',
      properties: ['openDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { docs: [], skippedCount: 0, truncated: false, skippedSameSource: 0, skippedSameContent: 0 }
    }

    // 递归扫描：按扩展名过滤，跳过隐藏目录/node_modules/符号链接，单文件 50MB、单次 500 个上限
    // 图片仅在 KB 配置了 OCR 视觉模型时收，否则扫描阶段直接跳过
    const kb = kbRepo.get(kbId)
    const includeImages = !!(kb?.ocrProviderId && kb?.ocrModel)
    // 水位线 = 扫描开始时刻（扫描/导入期间又被改的文件 mtime 晚于它，下次刷新能补上）
    const scanStartedAt = Date.now()
    const scan = scanFolderFiles(result.filePaths[0]!, includeImages)
    // 同一个文件夹被反复导入是最常见的重复来源：先按路径、再按内容指纹拦一道
    const plan = await planFileIngest(kbId, scan.files)
    const skippedTotal = scan.skippedCount + plan.oversize.length
    const skippedNote = skippedTotal > 0 ? `另有 ${skippedTotal} 个文件因类型或大小会被跳过。` : ''
    if (!(await confirmImportEstimate(win, kbId, plan.accepted, skippedNote))) {
      return { docs: [], skippedCount: 0, truncated: false, skippedSameSource: 0, skippedSameContent: 0 }
    }
    const docs: KbDocument[] = []
    const toIndex: KbDocument[] = []
    for (const p of plan.accepted) {
      const { doc, created } = kbDocRepo.insertOrGet({
        kbId,
        source: p,
        sourceType: sourceTypeOf(p),
        title: p
      })
      docs.push(doc)
      if (created) toIndex.push(doc)
    }
    // 后台异步入库（不阻塞 IPC），前端轮询文档状态
    for (const doc of toIndex) {
      indexQueue.enqueue({ kbId, docId: doc.id, kind: 'file' })
    }
    // 登记/更新文件夹来源：未截断时水位线 = 本次扫描开始时刻，之后「刷新文件夹」只处理更新的文件；
    // 因 500 上限截断时先记 0，让下次刷新把排在后面的文件补扫进来（已导入的会被指纹/在途状态跳过）
    kbSourceRepo.upsert(kbId, result.filePaths[0]!, scan.truncated ? 0 : scanStartedAt)
    return {
      docs,
      // 超限文件也计入「跳过」：扫描阶段按扩展名/大小跳过的与入口按大小拒绝的是同一账
      skippedCount: scan.skippedCount + plan.oversize.length,
      truncated: scan.truncated,
      skippedSameSource: plan.skippedSameSource,
      skippedSameContent: plan.skippedSameContent
    }
  }, argsSchema(idSchema))

  safeHandle(IPC.KB_DOC_ADD_URL, async (_e, kbId: string, url: string, title?: string) => {
    assertKbEmbeddingReady(kbId)
    // 同一网址重复添加：不再建第二份、不再抓第二遍，把已有那篇回给前端并如实标注
    const dup = kbDocRepo.findBySource(kbId, url)
    if (dup) return { doc: dup, duplicated: true }
    const { doc, created } = kbDocRepo.insertOrGet({
      kbId,
      source: url,
      sourceType: 'url',
      title: title || url
    })
    // 并发窗口刚插过同一网址时不会新建，也就不该再抓一遍
    if (created) indexQueue.enqueue({ kbId, docId: doc.id, kind: 'url' })
    return { doc, duplicated: !created }
  }, kbDocAddUrlArgsSchema)

  safeHandle(
    IPC.KB_DOC_ADD_TEXT,
    async (_e, kbId: string, text: string, title: string) => {
      assertKbEmbeddingReady(kbId)
      // source 不能取标题：同库两篇同名文本是两条独立内容（标题相同 ≠ 内容相同），
      // 而 (kb_id, source) 有唯一索引 ⇒ 用一次性标记当来源，标题仍走 title 列展示
      const doc = kbDocRepo.insert({
        kbId,
        source: `text_${randomUUID()}`,
        sourceType: 'txt',
        title
      })
      indexQueue.enqueue({ kbId, docId: doc.id, kind: 'text', payload: { text, title } })
      return doc
    },
    kbDocAddTextArgsSchema
  )

  safeHandle(IPC.KB_DOC_DELETE, (_e, docId: string) => {
    kbDocRepo.delete(docId)
    return { ok: true }
  }, argsSchema(idSchema))

  safeHandle(IPC.KB_DOC_REINDEX, (_e, kbId: string, docId: string) => {
    // 重置状态为 pending，后台异步重建索引
    kbDocRepo.setStatus(docId, 'pending')
    indexQueue.enqueue({ kbId, docId, kind: 'reindex' })
    return kbDocRepo.get(docId)
  }, argsSchema(idSchema, idSchema))

  /** 重新抓取网页文档：带上次的 etag/last-modified 走条件请求，304 时只刷新抓取时间 */
  safeHandle(IPC.KB_DOC_REFRESH_URL, (_e, docId: string) => {
    const doc = kbDocRepo.get(docId)
    if (!doc) throw new Error('文档不存在')
    if (doc.sourceType !== 'url') throw new Error('只有网页文档支持刷新')
    kbDocRepo.setStatus(docId, 'pending')
    indexQueue.enqueue({ kbId: doc.kbId, docId, kind: 'url' })
    return kbDocRepo.get(docId)
  }, argsSchema(idSchema))

  // ---------- 文档重命名 / txt 文档原文编辑 ----------
  safeHandle(IPC.KB_DOC_GET_TEXT, (_e, docId: string) => {
    const doc = kbDocRepo.get(docId)
    if (!doc || doc.sourceType !== 'txt') return null
    const text = kbDocRepo.getRawText(docId)
    if (!text) return null // v42 前录入的文本无原文，UI 给删除重加引导
    return { title: doc.title, text }
  }, kbDocGetTextArgsSchema)

  safeHandle(
    IPC.KB_DOC_UPDATE_TEXT,
    (_e, docId: string, title: string, text: string) => {
      const doc = kbDocRepo.get(docId)
      if (!doc) throw new Error('文档不存在')
      if (doc.sourceType !== 'txt' || !kbDocRepo.getRawText(docId)) {
        // 非 txt 不应走到（UI 无入口）；v42 前存量无原文无法编辑
        throw new Error('该文本录入于旧版本，原文未保存，无法编辑，请删除后重新添加')
      }
      // 三步写包进事务：中途失败回滚，不留「原文已改、status 仍 done」的半更新（旧分块继续被检索）
      const handle = dbService.getHandle()
      const tx = handle.transaction(() => {
        kbDocRepo.rename(docId, title)
        kbDocRepo.setRawText(docId, text)
        kbDocRepo.setStatus(docId, 'pending')
      })
      tx()
      // 入队是异步副作用、无法回滚，必须留在事务外：避免 DB 回滚后仍重建索引
      indexQueue.enqueue({ kbId: doc.kbId, docId, kind: 'text', payload: { text, title } })
      return kbDocRepo.get(docId)
    },
    kbDocUpdateTextArgsSchema
  )

  safeHandle(
    IPC.KB_DOC_RENAME,
    (_e, docId: string, title: string) => {
      const doc = kbDocRepo.rename(docId, title)
      if (!doc) throw new Error('文档不存在')
      return doc
    },
    kbDocRenameArgsSchema
  )

  // ---------- 知识库分块 ----------
  safeHandle(IPC.KB_CHUNK_LIST, (_e, docId: string) => kbChunkRepo.listByDoc(docId), argsSchema(idSchema))

  // ---------- 知识库检索测试 ----------
  safeHandle(IPC.KB_RETRIEVE, async (_e, kbIds: string[], query: string) =>
    ragService.retrieve(kbIds, query, { source: 'debug' }),
  kbRetrieveArgsSchema)
  // 检索诊断版：附带来源路/查询变体/命中数（检索测试面板用）
  safeHandle(IPC.KB_RETRIEVE_DEBUG, async (_e, kbIds: string[], query: string) =>
    ragService.retrieveWithDiagnostics(kbIds, query, { source: 'debug' }),
  kbRetrieveArgsSchema)

  // ---------- 检索日志（跨重启可查；kbId 省略或 null = 全部库） ----------
  safeHandle(
    IPC.KB_RETRIEVAL_LOG_LIST,
    (_e, kbId?: string | null, limit?: number | null) => ({
      ok: true as const,
      logs: kbRetrievalLogRepo.list(kbId ?? null, limit ?? undefined)
    }),
    argsSchema(kbRetrievalLogListArgsSchema)
  )
  safeHandle(
    IPC.KB_RETRIEVAL_LOG_CLEAR,
    (_e, kbId?: string | null) => ({ ok: true as const, removed: kbRetrievalLogRepo.clear(kbId ?? null) }),
    argsSchema(kbRetrievalLogClearArgsSchema)
  )

  // ---------- KB 问答模式（选库即聊，流式生成） ----------
  const kbAskArgsSchema = z.object({
    kbIds: z.array(idSchema).min(1),
    providerId: z.string().min(1),
    model: z.string().min(1),
    question: z.string().min(1).max(100_000),
    history: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string() })).max(KB_ASK_MAX_HISTORY)
  })
  safeHandle(IPC.KB_ASK, (e, args: {
    kbIds: string[]
    providerId: string
    model: string
    question: string
    history: { role: 'user' | 'assistant'; content: string }[]
  }) => kbAskService.ask(e.sender, args), argsSchema(kbAskArgsSchema))
  safeHandle(IPC.KB_ASK_ABORT, (_e, requestId: string) => {
    kbAskService.abort(requestId)
    return { ok: true }
  }, argsSchema(z.string().min(1)))

  // ---------- KB 问答留痕（会话落库，渲染端全量 upsert 单写路径） ----------
  const kbAskSessionSaveSchema = z.object({
    id: z.string().min(1),
    kbId: idSchema,
    title: z.string().max(200),
    messages: z
      .array(
        z.object({
          role: z.enum(['user', 'assistant']),
          content: z.string(),
          sources: z
            .array(
              z.object({
                chunkId: z.string(),
                docId: z.string(),
                docTitle: z.string(),
                content: z.string(),
                kbId: z.string().optional(),
                seq: z.number().optional()
              })
            )
            .optional()
        })
      )
      .max(200),
    providerId: z.string(),
    model: z.string(),
    createdAt: z.number().int().positive(),
    updatedAt: z.number().int().positive()
  })
  safeHandle(IPC.KB_ASK_SESSION_SAVE, (_e, record: KbAskSessionRecord) => {
    kbAskSessionRepo.upsert(record)
    // 自动清理：用户显式配置保留策略后，保存新会话时顺手 prune 该库
    const retention = getKbAskRetention()
    if (retention.keepCount > 0 || retention.keepDays > 0) {
      kbAskSessionRepo.prune(record.kbId, retention)
    }
    return { ok: true }
  }, argsSchema(kbAskSessionSaveSchema))
  safeHandle(IPC.KB_ASK_SESSION_LIST, (_e, kbId: string) => kbAskSessionRepo.listByKb(kbId), argsSchema(idSchema))
  safeHandle(IPC.KB_ASK_SESSION_GET, (_e, id: string) => kbAskSessionRepo.get(id), argsSchema(idSchema))
  safeHandle(IPC.KB_ASK_SESSION_DELETE, (_e, id: string) => {
    kbAskSessionRepo.delete(id)
    return { ok: true }
  }, argsSchema(idSchema))

  // ---------- KB 问答会话重命名 ----------
  safeHandle(IPC.KB_ASK_SESSION_RENAME, (_e, id: string, title: string) => {
    kbAskSessionRepo.rename(id, title)
    return { ok: true }
  }, argsSchema(idSchema, z.string().min(1).max(200)))

  // ---------- KB 问答会话导出 Markdown（主进程从 DB 拉取后构建存盘） ----------
  safeHandle(IPC.KB_ASK_SESSION_EXPORT_MD, async (e, id: string) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: '窗口不可用' }
    const rec = kbAskSessionRepo.get(id)
    if (!rec) return { ok: false, error: '会话不存在' }
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `${safeFileName(rec.title)}.md`,
      filters: [
        { name: 'Markdown', extensions: ['md'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || !filePath) return { ok: true, canceled: true }
    const md = buildKbAskSessionMarkdown(rec, rec.messages)
    writeFileAtomicSync(filePath, md)
    return { ok: true, path: filePath }
  }, argsSchema(idSchema))

  // ---------- KB 问答会话导出 HTML（渲染端构建后传主进程存盘） ----------
  safeHandle(IPC.KB_ASK_SESSION_EXPORT_HTML, async (e, id: string, html: string) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: '窗口不可用' }
    const rec = kbAskSessionRepo.get(id)
    if (!rec) return { ok: false, error: '会话不存在' }
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `${safeFileName(rec.title)}.html`,
      filters: [
        { name: 'HTML 网页', extensions: ['html'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || !filePath) return { ok: true, canceled: true }
    writeFileAtomicSync(filePath, html)
    return { ok: true, path: filePath }
  }, argsSchema(idSchema, z.string().min(1).max(50 * 1024 * 1024)))

  // ---------- KB 问答会话搜索（LIKE 匹配标题/消息体，空串返回全部） ----------
  safeHandle(
    IPC.KB_ASK_SESSION_SEARCH,
    (_e, kbId: string, keyword: string) => kbAskSessionRepo.searchByKb(kbId, keyword),
    argsSchema(idSchema, z.string().max(200))
  )

  // ---------- KB 问答历史跨库漫游（限量 1-500，默认 200） ----------
  safeHandle(
    IPC.KB_ASK_SESSION_LIST_ALL,
    (_e, limit: number) => kbAskSessionRepo.listAll(limit),
    argsSchema(z.number().int().min(1).max(500))
  )
  safeHandle(
    IPC.KB_ASK_SESSION_SEARCH_ALL,
    (_e, keyword: string, limit: number) => kbAskSessionRepo.searchAll(keyword, limit),
    argsSchema(z.string().max(200), z.number().int().min(1).max(500))
  )

  // ---------- KB 问答历史自动清理策略（双 0 = 关闭） ----------
  const kbAskRetentionSchema = z.object({
    keepCount: z.number().int().min(0).max(10000),
    keepDays: z.number().int().min(0).max(3650)
  })
  safeHandle(IPC.KB_ASK_RETENTION_GET, () => getKbAskRetention())
  safeHandle(IPC.KB_ASK_RETENTION_SET, (_e, policy: { keepCount: number; keepDays: number }) => {
    setKbAskRetention(policy)
    return { ok: true }
  }, argsSchema(kbAskRetentionSchema))

  // ---------- 增量同步：检测 file 文档源文件变更 ----------
  safeHandle(IPC.KB_SYNC_CHECK, (_e, kbId: string) => checkKbFileUpdates(kbId), argsSchema(idSchema))

  // ---------- 导入进度：队列快照 + 单篇阶段进度（界面轮询） ----------
  // 队列进度落 app_config，进程重启后仍能读到上一轮的失败数；单篇进度只在内存里。
  // 动态导入：两个模块都不该为了这条只读通道被静态拉进主进程的启动链。
  safeHandle(IPC.KB_INGEST_STATUS, async () => {
    const [{ readIndexProgress }, { listDocIngestProgress }] = await Promise.all([
      import('../../knowledge/index-queue'),
      import('../../knowledge/ingestion')
    ])
    return { queue: await readIndexProgress(), docs: listDocIngestProgress() }
  })

  // ---------- 文件夹来源：列出 / 增量刷新 / 移除（v97） ----------
  safeHandle(IPC.KB_SOURCE_LIST, (_e, kbId: string) => kbSourceRepo.listByKb(kbId), argsSchema(idSchema))
  safeHandle(
    IPC.KB_SOURCE_REFRESH,
    async (_e, kbId: string, sourceId: string) => {
      const [result] = await refreshKbFolderSources(kbId, sourceId)
      return result
    },
    argsSchema(idSchema, idSchema)
  )
  safeHandle(IPC.KB_SOURCE_REMOVE, (_e, sourceId: string) => {
    kbSourceRepo.remove(sourceId)
    return { ok: true }
  }, argsSchema(idSchema))

  // ---------- 评测集：选卷子 + 逐条跑真检索打分 ----------
  // 只把「用户刚在对话框里选中的路径」换成主进程签发的一次性令牌交给渲染层（SEC-6 同一套路子）：
  // 这条通道若接受渲染端传来的绝对路径，就等于让任意脚本用选中的文件让主进程读盘。
  safeHandle(IPC.KB_EVAL_PICK, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined
    const r = await dialog.showOpenDialog(win!, {
      title: '选择评测集（JSON）',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (r.canceled || !r.filePaths[0]) return null
    return { token: issuePathToken(r.filePaths[0]!, 'kb.eval'), fileName: kbEvalFileName(r.filePaths[0]!) }
  })

  safeHandle(
    IPC.KB_EVAL_CHECK,
    (_e, kbId: string, token: string) => {
      const filePath = peekPathToken(token, 'kb.eval')
      if (!filePath) throw new Error('评测集的选择已过期，请重新选择文件')
      // 只 peek 不 drop：预检完还要用同一枚令牌点运行
      return checkKbEvalSet({ kbId, filePath })
    },
    argsSchema(idSchema, z.string().min(1).max(64))
  )

  safeHandle(
    IPC.KB_EVAL_RUN,
    (_e, kbId: string, token: string, k?: number) => {
      const filePath = peekPathToken(token, 'kb.eval')
      if (!filePath) throw new Error('评测集的选择已过期，请重新选择文件')
      // 跑完即焚：评测是一次性消费，失败/抛错时保留令牌允许改库后重试
      return runKbEvalSet({ kbId, filePath, fileName: kbEvalFileName(filePath), k }).then((result) => {
        dropPathToken(token)
        return result
      })
    },
    argsSchema(idSchema, z.string().min(1).max(64), z.number().int().min(1).max(KB_EVAL_MAX_K).optional())
  )

  // ---------- 文档级检索开关 ----------
  safeHandle(
    IPC.KB_DOC_SET_ENABLED,
    (_e, _kbId: string, docId: string, enabled: boolean) => {
      kbDocRepo.setEnabled(docId, enabled)
      return { ok: true }
    },
    argsSchema(idSchema, idSchema, z.boolean()),
  )

  // ---------- 聊天附件：结构化文档 → 纯文本 ----------
  // 只收 base64 字节，不收渲染层传来的绝对路径；不落临时文件，直接复用知识库解析器。
  const ATTACHMENT_DOC_MAX_BYTES = 20 * 1024 * 1024
  safeHandle(
    IPC.ATTACHMENT_PARSE_DOC,
    async (_e, name: string, base64: string) => {
      const bytes = new Uint8Array(Buffer.from(base64, 'base64'))
      if (bytes.byteLength === 0) throw new Error('文档内容为空或编码无效')
      if (bytes.byteLength > ATTACHMENT_DOC_MAX_BYTES) throw new Error('文档超过 20MB，无法作为附件解析')
      const parsed = await parseDocumentBytes(name, bytes)
      if (!parsed.text.trim()) throw new Error('文档未包含可提取文本（扫描版 PDF 请先转成图片后发送）')
      return parsed
    },
    argsSchema(z.string().min(1).max(255), z.string().min(1).max(Math.ceil(ATTACHMENT_DOC_MAX_BYTES * 4 / 3)))
  )
}

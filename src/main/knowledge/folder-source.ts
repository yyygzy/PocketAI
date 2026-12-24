// 文件夹来源的增量刷新：只处理 mtime 晚于上次扫描的文件
//
// 与「导入文件夹」共用同一套扫描/去重/入库路径，区别只在入口筛选：
// 来源行记着 last_scanned_at（水位线），刷新时 mtime 没超过它的文件连 hash 都不算。
// 接在 task-scheduler 的 kb_source_sync 上做后台增量，也供详情页「刷新文件夹」手动触发。
import { kbRepo } from '../db/repositories/kb.repo'
import { kbDocRepo } from '../db/repositories/kb-doc.repo'
import { kbSourceRepo } from '../db/repositories/kb-source.repo'
import { indexQueue } from './index-queue'
import { scanFolderFiles, KB_MAX_FILES_PER_IMPORT } from './folder-scan'
import { planFileIngest } from './dedupe'
import { hashFile } from './sync-check'
import { detectSourceType } from './parsers'
import { createLogger } from '../logger'
import { errMsg } from '../error'
import type { KbDocument, KbSource, KbSourceRefreshResult, KbSourceType } from '../../shared/types'

const log = createLogger('kb-folder-source')

function sourceTypeOf(filePath: string): KbSourceType {
  const type = detectSourceType(filePath)
  if (!type) throw new Error(`不支持的文档格式：${filePath.split(/[\\/]/).pop() || filePath}`)
  return type
}

/**
 * 刷新一个来源：扫描水位线之后改动的文件 → 已有文档按内容指纹判断是否重建 → 新文件去重入队 → 推进水位线
 *
 * 三个容易踩的边界：
 * - 已有文档被修改：不能走 planFileIngest（它会按「同路径已存在」直接跳过），必须比内容指纹后重建；
 * - 单轮最多入队 KB_MAX_FILES_PER_IMPORT 篇，上限只算真正要入队的文档（未变更/在途的不占名额）；
 * - 水位线记「扫描开始时刻」而不是扫描结束时刻，且截断时不推进——否则扫描期间被改的文件、
 *   以及超过上限排在后面的文件会被永久跳过。
 */
export async function refreshFolderSource(source: KbSource): Promise<KbSourceRefreshResult> {
  const kb = kbRepo.get(source.kbId)
  if (!kb) throw new Error('知识库不存在')
  if (!kb.embeddingProviderId || !kb.embeddingModel) {
    throw new Error('该知识库还没有选择 Embedding 模型，无法刷新文件夹来源')
  }
  const includeImages = !!(kb.ocrProviderId && kb.ocrModel)
  const scanStartedAt = Date.now()
  const since = source.lastScannedAt ?? 0
  // 这里不设数量上限：上限按「真正要入队的文档」在下面计，避免未变更/在途文件占满名额
  const scan = scanFolderFiles(source.path, includeImages, {
    sinceMs: since,
    maxFiles: Number.POSITIVE_INFINITY
  })

  const existing = kbDocRepo.existingSources(source.kbId, scan.files)
  let skippedSameSource = 0
  let skippedSameContent = 0
  let truncated = false
  const changedDocs: KbDocument[] = []
  const newFiles: string[] = []

  for (const p of scan.files) {
    if (existing.has(p)) {
      const doc = kbDocRepo.findBySource(source.kbId, p)
      if (doc) {
        // 正在入库中的文档（首次导入/上一轮刷新还在队列里）不重复排队
        if (doc.status === 'pending' || doc.status === 'parsing' || doc.status === 'indexing') {
          skippedSameSource++
          continue
        }
        let hash: string | null = null
        try {
          hash = await hashFile(p)
        } catch {
          hash = null // 读不到文件：按变更处理，让入库那步报真错
        }
        if (hash && doc.contentHash && hash === doc.contentHash) {
          skippedSameContent++
          continue
        }
        // 内容变了（或旧文档没有内容指纹）：重建这一篇，沿用原文档行
        changedDocs.push(doc)
        continue
      }
    }
    newFiles.push(p)
  }

  let budget = KB_MAX_FILES_PER_IMPORT
  let updated = 0
  for (const doc of changedDocs) {
    if (budget <= 0) {
      truncated = true
      break
    }
    kbDocRepo.setStatus(doc.id, 'pending')
    indexQueue.enqueue({ kbId: source.kbId, docId: doc.id, kind: 'reindex' })
    updated++
    budget--
  }

  let added = 0
  // 跨批共享：同一内容在两个 500 篇分页批次里各出现一次时，第二份要被当作批内重复拦下
  const seenHash = new Set<string>()
  for (let i = 0; i < newFiles.length; i += KB_MAX_FILES_PER_IMPORT) {
    if (budget <= 0) {
      truncated = true
      break
    }
    const plan = await planFileIngest(
      source.kbId,
      newFiles.slice(i, i + KB_MAX_FILES_PER_IMPORT),
      seenHash
    )
    skippedSameSource += plan.skippedSameSource
    skippedSameContent += plan.skippedSameContent
    for (const p of plan.accepted) {
      if (budget <= 0) {
        truncated = true
        break
      }
      const { doc, created } = kbDocRepo.insertOrGet({
        kbId: source.kbId,
        source: p,
        sourceType: sourceTypeOf(p),
        title: p
      })
      if (created) {
        indexQueue.enqueue({ kbId: source.kbId, docId: doc.id, kind: 'file' })
        added++
        budget--
      }
    }
    if (truncated) break
  }

  // 没有截断才推进水位线：有剩余文件时保留旧水位线，下一轮重扫时
  // 已入队/已重建的文件会被在途状态或内容指纹跳过，不会重复排队。
  if (!truncated) kbSourceRepo.touch(source.id, scanStartedAt)

  return {
    sourceId: source.id,
    path: source.path,
    scanned: scan.matchedCount,
    changed: scan.files.length,
    added,
    updated,
    skippedSameSource,
    skippedSameContent
  }
}

/** 刷新一个库的全部来源（或指定一条） */
export async function refreshKbFolderSources(
  kbId: string,
  sourceId?: string
): Promise<KbSourceRefreshResult[]> {
  const sources = sourceId
    ? kbSourceRepo.listByKb(kbId).filter((s) => s.id === sourceId)
    : kbSourceRepo.listByKb(kbId)
  if (sourceId && sources.length === 0) throw new Error('文件夹来源不存在')
  const results: KbSourceRefreshResult[] = []
  for (const s of sources) results.push(await refreshFolderSource(s))
  return results
}

/** 后台增量：刷新所有库的所有来源；单条失败只记日志，不拖垮整轮 */
export async function refreshAllFolderSources(): Promise<{
  sources: number
  added: number
  updated: number
  failed: number
}> {
  const sources = kbSourceRepo.listAll()
  let added = 0
  let updated = 0
  let failed = 0
  for (const s of sources) {
    try {
      const r = await refreshFolderSource(s)
      added += r.added
      updated += r.updated
    } catch (e) {
      failed++
      log.warn(`文件夹来源刷新跳过「${s.path}」：${errMsg(e)}`)
    }
  }
  return { sources: sources.length, added, updated, failed }
}

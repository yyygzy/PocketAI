// 文件夹来源的增量刷新：只处理 mtime 晚于上次扫描的文件
//
// 与「导入文件夹」共用同一套扫描/去重/入库路径，区别只在入口筛选：
// 来源行记着 last_scanned_at（水位线），刷新时 mtime 没超过它的文件连 hash 都不算。
// 接在 task-scheduler 的 kb_source_sync 上做后台增量，也供详情页「刷新文件夹」手动触发。
import fs from 'node:fs'
import { kbRepo } from '../db/repositories/kb.repo'
import { kbDocRepo } from '../db/repositories/kb-doc.repo'
import { kbSourceRepo } from '../db/repositories/kb-source.repo'
import { indexQueue } from './index-queue'
import { scanFolderFiles } from './folder-scan'
import { planFileIngest } from './dedupe'
import { detectSourceType } from './parsers'
import { createLogger } from '../logger'
import { errMsg } from '../error'
import type { KbSource, KbSourceRefreshResult, KbSourceType } from '../../shared/types'

const log = createLogger('kb-folder-source')

function sourceTypeOf(filePath: string): KbSourceType {
  const type = detectSourceType(filePath)
  if (!type) throw new Error(`不支持的文档格式：${filePath.split(/[\\/]/).pop() || filePath}`)
  return type
}

/** 刷新一个来源：扫描 → 只留 mtime 晚于上次扫描的文件 → 去重 → 入队 → 推进水位线 */
export async function refreshFolderSource(source: KbSource): Promise<KbSourceRefreshResult> {
  const kb = kbRepo.get(source.kbId)
  if (!kb) throw new Error('知识库不存在')
  if (!kb.embeddingProviderId || !kb.embeddingModel) {
    throw new Error('该知识库还没有选择 Embedding 模型，无法刷新文件夹来源')
  }
  const includeImages = !!(kb.ocrProviderId && kb.ocrModel)
  const scan = scanFolderFiles(source.path, includeImages)
  const since = source.lastScannedAt ?? 0
  const changed = scan.files.filter((p) => {
    try {
      return fs.statSync(p).mtimeMs > since
    } catch {
      return false
    }
  })

  const plan = await planFileIngest(source.kbId, changed)
  let added = 0
  for (const p of plan.accepted) {
    const { doc, created } = kbDocRepo.insertOrGet({
      kbId: source.kbId,
      source: p,
      sourceType: sourceTypeOf(p),
      title: p
    })
    if (created) {
      indexQueue.enqueue({ kbId: source.kbId, docId: doc.id, kind: 'file' })
      added++
    }
  }
  // 无论有没有新文件都推进水位线：否则没有变更的文件夹每轮都会重扫同一批文件
  kbSourceRepo.touch(source.id)
  return {
    sourceId: source.id,
    path: source.path,
    scanned: scan.files.length,
    changed: changed.length,
    added,
    skippedSameSource: plan.skippedSameSource,
    skippedSameContent: plan.skippedSameContent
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
  failed: number
}> {
  const sources = kbSourceRepo.listAll()
  let added = 0
  let failed = 0
  for (const s of sources) {
    try {
      added += (await refreshFolderSource(s)).added
    } catch (e) {
      failed++
      log.warn(`文件夹来源刷新跳过「${s.path}」：${errMsg(e)}`)
    }
  }
  return { sources: sources.length, added, failed }
}

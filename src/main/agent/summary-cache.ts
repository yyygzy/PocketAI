// 对话历史摘要缓存（P0-3）
//
// 两个目标：
// 1. 多模型对比时，同一会话的 early 消息只让第一个目标调一次 LLM 摘要，其余目标直接复用；
// 2. 下一轮 early 只是在上一轮基础上追加消息时，复用旧摘要并只总结新增部分（增量摘要），
//    不再整段重写——既省一次大输入调用，也让稳定前缀尽量少变。
//
// 这里刻意用内存 LRU：摘要只是可重建的派生数据，进程重启后重算即可，不值得为它增加
// 数据库迁移与失效维护成本。coveredIds 实际存的是「消息 id:内容长度:状态」序列，
// 用来判断"还是同一批/只是追加"；历史被删除、改写（序列不再是前缀）时自动 miss 并重算。
export interface CachedHistorySummary {
  conversationId: string
  coveredIds: string[]
  summary: string
}

const MAX_CACHE_ENTRIES = 50
const cache = new Map<string, CachedHistorySummary>()

export type SummaryCacheHit =
  | { kind: 'exact'; entry: CachedHistorySummary }
  | { kind: 'prefix'; entry: CachedHistorySummary }

export function getCachedHistorySummary(
  conversationId: string,
  earlyIds: string[]
): SummaryCacheHit | null {
  if (!conversationId || earlyIds.length === 0) return null
  const entry = cache.get(conversationId)
  if (!entry || entry.coveredIds.length > earlyIds.length) return null
  for (let i = 0; i < entry.coveredIds.length; i++) {
    if (entry.coveredIds[i] !== earlyIds[i]) return null
  }
  return entry.coveredIds.length === earlyIds.length
    ? { kind: 'exact', entry }
    : { kind: 'prefix', entry }
}

export function putCachedHistorySummary(
  conversationId: string,
  coveredIds: string[],
  summary: string
): void {
  if (!conversationId || !summary.trim() || coveredIds.length === 0) return
  // 重新插入以刷新 LRU 次序
  cache.delete(conversationId)
  cache.set(conversationId, {
    conversationId,
    coveredIds: [...coveredIds],
    summary
  })
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/** 仅测试/切换数据源时使用；传 conversationId 只清该会话（清空对话 / 取消压缩时） */
export function clearHistorySummaryCache(conversationId?: string): void {
  if (conversationId) cache.delete(conversationId)
  else cache.clear()
}

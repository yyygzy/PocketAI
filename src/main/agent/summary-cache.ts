// 对话历史摘要缓存（P0-3）
//
// 三个目标：
// 1. 多模型对比时，同一会话的 early 消息只让第一个目标调一次 LLM 摘要，其余目标直接复用；
//    并发目标通过 in-flight 单飞表共享同一个 Promise，避免"都还没写缓存 ⇒ 各调一次 LLM"。
// 2. 下一轮 early 只是在上一轮基础上追加消息时，复用旧摘要并只总结新增部分（增量摘要），
//    不再整段重写——既省一次大输入调用，也让稳定前缀尽量少变。
// 3. 本模块只管内存 LRU 与命中判定（纯函数、无 IO）；落库由 engine 通过 history-summary.repo
//    读写，两边共用 matchHistorySummary 同一套判定口径。
//
// coveredIds 实际存的是「消息 id:内容长度:状态」序列，用来判断"还是同一批/只是追加"；
// 历史被删除、改写（序列不再是前缀）时自动 miss 并重算。
export interface CachedHistorySummary {
  conversationId: string
  coveredIds: string[]
  summary: string
}

const MAX_CACHE_ENTRIES = 50
const cache = new Map<string, CachedHistorySummary>()

/** 并发摘要单飞表：key = 会话 id + early 键序列 */
const inflight = new Map<string, Promise<string>>()

export type SummaryCacheHit =
  | { kind: 'exact'; entry: CachedHistorySummary }
  | { kind: 'prefix'; entry: CachedHistorySummary }

/** 同一套前缀/精确命中判定，内存缓存与持久化记录共用 */
export function matchHistorySummary(
  conversationId: string,
  coveredIds: string[],
  summary: string,
  earlyIds: string[]
): SummaryCacheHit | null {
  if (!conversationId || earlyIds.length === 0) return null
  if (coveredIds.length === 0 || coveredIds.length > earlyIds.length) return null
  for (let i = 0; i < coveredIds.length; i++) {
    if (coveredIds[i] !== earlyIds[i]) return null
  }
  const entry: CachedHistorySummary = { conversationId, coveredIds, summary }
  return coveredIds.length === earlyIds.length
    ? { kind: 'exact', entry }
    : { kind: 'prefix', entry }
}

export function getCachedHistorySummary(
  conversationId: string,
  earlyIds: string[]
): SummaryCacheHit | null {
  if (!conversationId || earlyIds.length === 0) return null
  const entry = cache.get(conversationId)
  if (!entry) return null
  return matchHistorySummary(conversationId, entry.coveredIds, entry.summary, earlyIds)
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

/**
 * 单飞：同一会话同一批 early 的并发摘要只算一次，其余调用者复用同一个 Promise。
 * compute 内部应自行吞掉异常（engine 会降级为规则摘要），否则失败会同时传给所有等待者。
 */
export function shareHistorySummaryCall(
  conversationId: string,
  earlyKeys: string[],
  compute: () => Promise<string>
): Promise<string> {
  const key = `${conversationId}\u0000${earlyKeys.join('\u0001')}`
  const existing = inflight.get(key)
  if (existing) return existing
  let task: Promise<string>
  task = compute().finally(() => {
    if (inflight.get(key) === task) inflight.delete(key)
  })
  inflight.set(key, task)
  return task
}

/** 仅测试/切换数据源时使用；传 conversationId 只清该会话（清空对话 / 取消压缩时） */
export function clearHistorySummaryCache(conversationId?: string): void {
  if (conversationId) {
    cache.delete(conversationId)
    const prefix = `${conversationId}\u0000`
    for (const key of [...inflight.keys()]) {
      if (key.startsWith(prefix)) inflight.delete(key)
    }
  } else {
    cache.clear()
    inflight.clear()
  }
}

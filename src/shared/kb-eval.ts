// 知识库评测集的数据结构与指标（V4-Iter-128，B 档第一步：只做数据结构，不做运行入口）
//
// 为什么先做数据结构：阈值/降级/相似度分布现在都能看见了，剩下的问题是
// 「这套检索到底有没有把该找的东西找回来」——那需要一份「问题 → 期望命中」的对照集。
// 两个承重事实决定了这里的形状：
//  1) **chunkId 不能当标识**。重新索引走 `kb-health.ts reindexDocs` → 同一 docId 重入队，
//     而 `ingestion.ts` 先 `deleteByDoc` 再插入、分块主键是 `randomUUID()` ⇒ 每次重建全变。
//     能用的只有 docId（文档级）与 docId+seq（分块级，seq 由分块参数决定，同参数下稳定）。
//  2) **期望目标会失效**。文档被删、被去重合并、改标题重加都会换掉 docId。
//     失效了必须查得出来（findStaleTargets），否则指标会继续算，却是在一份坏掉的卷子上算分。
//
// 指标是纯函数：输入是「每次检索的有序命中」，不依赖 rag / DB / embedding，
// 所以既能被运行器喂真结果，也能被单测喂假结果——而"该不该召回"这件事只由这里的期望决定。
import { z } from 'zod'

/** 评测集文件格式版本（结构变了要升它，旧文件读不进去要明确报错） */
export const KB_EVAL_FILE_VERSION = 1

const MAX_CASES = 200
const MAX_QUERY_CHARS = 4000
const MAX_ID_CHARS = 64
const MAX_NAME_CHARS = 200
const MAX_NOTE_CHARS = 500
const MAX_EXPECTED_PER_CASE = 10

const targetSchema = z
  .object({
    docId: z.string().min(1).max(MAX_ID_CHARS),
    /** 省略 = 文档级（该文档任一分块进入即算命中）；填了 = 精确到文档内第几块（0 起） */
    seq: z.number().int().nonnegative().optional()
  })
  .strict()

const caseSchema = z
  .object({
    id: z.string().min(1).max(MAX_ID_CHARS),
    query: z.string().min(1).max(MAX_QUERY_CHARS),
    /** 期望命中。至少一条，否则这条用例永远算满分——那是最坏的假绿 */
    expected: z.array(targetSchema).min(1).max(MAX_EXPECTED_PER_CASE),
    note: z.string().max(MAX_NOTE_CHARS).optional()
  })
  .strict()

export const kbEvalSetSchema = z
  .object({
    version: z.literal(KB_EVAL_FILE_VERSION),
    /** 一份卷子绑一个库：跨库的期望会因融合顺序变得说不清 */
    kbId: z.string().min(1).max(MAX_ID_CHARS),
    name: z.string().min(1).max(MAX_NAME_CHARS),
    cases: z.array(caseSchema).min(1).max(MAX_CASES)
  })
  .strict()
  .superRefine((set, ctx) => {
    const seen = new Set<string>()
    for (const [i, c] of set.cases.entries()) {
      if (seen.has(c.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cases', i, 'id'], message: `用例 id 重复：${c.id}` })
      }
      seen.add(c.id)
      for (const [j, t] of c.expected.entries()) {
        // 同一目标写两遍会让 recall 的分母虚高，看上去像"漏召回"
        if (c.expected.slice(0, j).some((o) => o.docId === t.docId && o.seq === t.seq)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['cases', i, 'expected', j],
            message: '期望命中里有重复目标'
          })
        }
      }
    }
  })

export type KbEvalTarget = z.infer<typeof targetSchema>
export type KbEvalCase = z.infer<typeof caseSchema>
export type KbEvalSet = z.infer<typeof kbEvalSetSchema>

/** 检索结果里指标需要看到的两列（RetrievedChunk 结构上兼容） */
export interface RankedHit {
  docId: string
  seq: number
  /** 合并块覆盖的序号区间上界（含）；不带表示只覆盖 seq 本身 */
  seqEnd?: number
}

/** 一次最多列出的问题条数：手写卷子错得多时先修前几条，别让错误刷屏 */
const MAX_REPORTED_ISSUES = 8

/** 路径转成点分写法（cases.0.expected）：与既有报错格式保持一致 */
function formatIssuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return '（顶层）'
  return path.map((seg) => String(seg)).join('.')
}

function describeInput(v: unknown): string {
  if (v === undefined) return 'undefined'
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  return typeof v
}

/** 按路径从原始 JSON 里取当前值（zod v4 的 issue.input 在部分校验里拿不到值） */
function valueAt(raw: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = raw
  for (const seg of path) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<PropertyKey, unknown>)[seg]
  }
  return cur
}

/** 把 zod 的英文默认提示换成人能照着改的中文提示（zod v4 的 issue 形状） */
function issueMessage(issue: z.ZodIssue, raw: unknown): string {
  const current = valueAt(raw, issue.path)
  switch (issue.code) {
    case 'invalid_type':
      if (current === undefined) return '缺少必填字段'
      return `类型不对：应为 ${issue.expected}，实际是 ${describeInput(current)}`
    case 'invalid_value':
      return `值必须是 ${issue.values.map((v) => JSON.stringify(v)).join(' 或 ')}（当前是 ${JSON.stringify(current)}）`
    case 'too_small':
      if (issue.origin === 'string') return '不能为空'
      if (issue.origin === 'array') return `至少要有 ${issue.minimum} 条`
      return `不能小于 ${issue.minimum}`
    case 'too_big':
      if (issue.origin === 'string') return `长度不能超过 ${issue.maximum} 个字符`
      if (issue.origin === 'array') return `最多 ${issue.maximum} 条`
      return `不能大于 ${issue.maximum}`
    case 'unrecognized_keys':
      return `存在未知字段：${issue.keys.join(', ')}（检查字段名是否拼错，或多写了字段）`
    case 'custom':
      return issue.message
    default:
      return issue.message
  }
}

/**
 * 反序列化：坏 JSON、版本不符、字段越界都抛带路径的中文错误。
 * 故意不"宽容处理"（比如补默认值）——一份残缺的卷子算出来的分毫无意义，必须当场拒绝。
 * 一次列出多处问题（首行保留单条格式，后续每行以「· 」开头），方便对着改一遍。
 */
export function parseKbEvalSet(text: string): KbEvalSet {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (e) {
    throw new Error(`评测集不是合法的 JSON：${e instanceof Error ? e.message : String(e)}`)
  }
  const parsed = kbEvalSetSchema.safeParse(raw)
  if (!parsed.success) {
    const issues = parsed.error.issues
    const lines = issues
      .slice(0, MAX_REPORTED_ISSUES)
      .map((it) => `${formatIssuePath(it.path)} — ${issueMessage(it, raw)}`)
    const head = `评测集格式不符（共 ${issues.length} 处）：${lines[0]}`
    const rest = lines.slice(1).map((l) => `\n· ${l}`)
    const more = issues.length > MAX_REPORTED_ISSUES ? `\n· 其余 ${issues.length - MAX_REPORTED_ISSUES} 处未列出` : ''
    throw new Error(`${head}${rest.join('')}${more}`)
  }
  return parsed.data
}

/** 序列化：键序稳定，方便 diff 与入库版本管理 */
export function stringifyKbEvalSet(set: KbEvalSet): string {
  return JSON.stringify(
    {
      version: set.version,
      kbId: set.kbId,
      name: set.name,
      cases: set.cases.map((c) => ({
        id: c.id,
        query: c.query,
        expected: c.expected.map((t) => (t.seq === undefined ? { docId: t.docId } : { docId: t.docId, seq: t.seq })),
        ...(c.note ? { note: c.note } : {})
      }))
    },
    null,
    2
  )
}

/**
 * 找出引用了不存在文档的目标。
 * 返回用例 id + docId + 该用例的标题，供界面直接列成「这几条已失效」。
 */
export function findStaleTargets(
  set: KbEvalSet,
  knownDocIds: Iterable<string>
): Array<{ caseId: string; docId: string }> {
  const known = new Set(knownDocIds)
  const out: Array<{ caseId: string; docId: string }> = []
  for (const c of set.cases) {
    for (const t of c.expected) {
      if (!known.has(t.docId)) out.push({ caseId: c.id, docId: t.docId })
    }
  }
  return out
}

/** 跨用例聚合的缺失来源：粒度 = 用例 + 文档（+可选分块），保持卷子与 expected 原序 */
export interface KbEvalMissingSource {
  caseId: string
  docId: string
  seq?: number
}

export interface CaseResult {
  caseId: string
  /** 期望目标总数（分母） */
  expected: number
  /** 前 k 名内命中的目标数 */
  matched: number
  /** 第一个命中的名次（1 起）；整条没命中为 null */
  firstRank: number | null
  recallAtK: number
  /** 二值相关性下的 nDCG@k：相关命中是否排在前面（每个期望目标最多消耗一条命中） */
  ndcgAtK: number
  /** 上下文精度@k（RAGAS 口径）：前 k 中相关命中处的 Precision@i 均值 */
  contextPrecisionAtK: number
  /** 期望里的分块级目标在该文档没有分块进入前 k 时算漏；文档级目标只看 docId */
  missing: KbEvalTarget[]
}

/** 命中判定：文档级只要 docId 对上；分块级要 docId 对上且期望 seq 落在命中覆盖的区间内 */
function hitMatches(h: RankedHit, t: KbEvalTarget): boolean {
  if (h.docId !== t.docId) return false
  if (t.seq === undefined) return true
  return t.seq >= h.seq && t.seq <= (h.seqEnd ?? h.seq)
}

function hitIndex(hits: RankedHit[], t: KbEvalTarget, k: number): number | null {
  const limit = Math.min(k, hits.length)
  for (let i = 0; i < limit; i++) {
    if (hitMatches(hits[i]!, t)) return i + 1
  }
  return null
}

/**
 * 前 k 条命中的二值相关性序列（1 = 相关）。
 * 口径：每个期望目标**最多消耗一次**——第一条匹配到它的命中记相关，之后同一文档的其它分块记不相关。
 * 否则文档级目标会被同一文档的多个分块重复计分，DCG 可能超过 IDCG（nDCG > 1）。
 */
function relevanceVector(expected: KbEvalTarget[], hits: RankedHit[], k: number): number[] {
  const limit = Math.min(k, hits.length)
  const consumed = new Array<boolean>(expected.length).fill(false)
  const rel: number[] = []
  for (let i = 0; i < limit; i++) {
    const h = hits[i]!
    let relevant = 0
    for (let j = 0; j < expected.length; j++) {
      if (consumed[j]) continue
      const t = expected[j]!
      if (hitMatches(h, t)) {
        consumed[j] = true
        relevant = 1
        break
      }
    }
    rel.push(relevant)
  }
  return rel
}

/** nDCG@k：DCG=Σ rel_i/log2(i+1)，IDCG 取理想排序（相关项全在顶部）的前 min(expected, k) 条 */
function ndcgAtK(expected: KbEvalTarget[], hits: RankedHit[], k: number): number {
  const rel = relevanceVector(expected, hits, k)
  let dcg = 0
  for (let i = 0; i < rel.length; i++) {
    if (rel[i]) dcg += 1 / Math.log2(i + 2)
  }
  const idealCount = Math.min(expected.length, k)
  let idcg = 0
  for (let i = 0; i < idealCount; i++) idcg += 1 / Math.log2(i + 2)
  return idcg > 0 ? dcg / idcg : 0
}

/**
 * 上下文精度@k（RAGAS）：只在前 k 中的相关命中处计 Precision@i = 截至第 i 名的累计相关数 / i，
 * 再对相关命中数求平均；没有相关命中时为 0（不是 NaN）。
 */
function contextPrecisionAtK(expected: KbEvalTarget[], hits: RankedHit[], k: number): number {
  const rel = relevanceVector(expected, hits, k)
  let relevant = 0
  let sum = 0
  for (let i = 0; i < rel.length; i++) {
    if (rel[i]) {
      relevant += 1
      sum += relevant / (i + 1)
    }
  }
  return relevant === 0 ? 0 : sum / relevant
}

/**
 * 单条用例判分。`hits` 必须是**有序**的检索结果（第 0 位是第一名）。
 * k 截断是刻意的：评测问的是「注入前 k 条时够不够用」，不是「资料库里有没有」。
 */
export function evaluateCase(kbCase: KbEvalCase, hits: RankedHit[], k: number): CaseResult {
  const ranks = kbCase.expected.map((t) => hitIndex(hits, t, k))
  const matched = ranks.filter((r) => r !== null).length
  const firstRank = ranks.reduce<number | null>((acc, r) => (r === null ? acc : acc === null ? r : Math.min(acc, r)), null)
  return {
    caseId: kbCase.id,
    expected: kbCase.expected.length,
    matched,
    firstRank,
    recallAtK: matched / kbCase.expected.length,
    ndcgAtK: ndcgAtK(kbCase.expected, hits, k),
    contextPrecisionAtK: contextPrecisionAtK(kbCase.expected, hits, k),
    missing: kbCase.expected.filter((_, i) => ranks[i] === null)
  }
}

export interface EvalSummary {
  k: number
  cases: number
  /** 一条期望都没命中的用例数——用户最该先看这个 */
  missedCases: number
  /** 平均 recall@k */
  recallAtK: number
  /** 平均 nDCG@k（二值相关性）：相关命中是否排在前面 */
  ndcgAtK: number
  /** 平均上下文精度@k（RAGAS 口径）：前 k 条里相关内容的纯度 */
  contextPrecisionAtK: number
  /** 平均倒数排名（MRR）：命中排在第几名的综合刻度 */
  mrr: number
  /** 有命中的用例里第一名的中位名次；全漏则为 null */
  medianRank: number | null
  /**
   * 来源覆盖率@k（micro）：总命中期望来源 / 总期望来源。
   * 与 recallAtK（macro：逐题平均）同判分口径但聚合方式不同——各题 expected 数不等时两者会分化。
   */
  sourceCoverageAtK: number
  /** 所有未进入前 k 的期望来源，带 caseId；与 missedCases（全漏题数）互补 */
  missingSources: KbEvalMissingSource[]
  perCase: CaseResult[]
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

/**
 * 汇总整份卷子。空 cases 直接返回零值而不是 NaN——运行器拿到空集要能显示"没测"，
 * 不能显示"recall 0.00"这种看着像结果的数。
 */
export function summarizeEval(set: KbEvalSet, run: Record<string, RankedHit[]>, k: number): EvalSummary {
  const perCase = set.cases.map((c) => evaluateCase(c, run[c.id] ?? [], k))
  const ranks = perCase.map((r) => r.firstRank).filter((r): r is number => r !== null)
  return {
    k,
    cases: perCase.length,
    missedCases: perCase.filter((r) => r.matched === 0).length,
    recallAtK: perCase.length ? perCase.reduce((sum, r) => sum + r.recallAtK, 0) / perCase.length : 0,
    ndcgAtK: perCase.length ? perCase.reduce((sum, r) => sum + r.ndcgAtK, 0) / perCase.length : 0,
    contextPrecisionAtK: perCase.length
      ? perCase.reduce((sum, r) => sum + r.contextPrecisionAtK, 0) / perCase.length
      : 0,
    mrr: perCase.length ? perCase.reduce((sum, r) => sum + (r.firstRank === null ? 0 : 1 / r.firstRank), 0) / perCase.length : 0,
    medianRank: median(ranks),
    // micro 聚合：直接复用 evaluateCase 的 matched/expected，不重判、不重排
    sourceCoverageAtK: (() => {
      const totalExpected = perCase.reduce((sum, r) => sum + r.expected, 0)
      return totalExpected === 0 ? 0 : perCase.reduce((sum, r) => sum + r.matched, 0) / totalExpected
    })(),
    missingSources: perCase.flatMap((r) =>
      r.missing.map((t) => ({
        caseId: r.caseId,
        docId: t.docId,
        ...(t.seq === undefined ? {} : { seq: t.seq })
      }))
    ),
    perCase
  }
}

// ---------- 运行器的输出契约（主进程算，渲染层只排版）----------

/** 本次检索实际返回的片段（带 docId/seq/标题）：让用户能照着真 id 去改下一版卷子 */
export interface KbEvalReturned {
  docId: string
  seq: number
  title: string
}

export interface KbEvalRow {
  caseId: string
  query: string
  expected: number
  matched: number
  firstRank: number | null
  recallAtK: number
  ndcgAtK: number
  contextPrecisionAtK: number
  /** 该题单次检索耗时（毫秒）：开启本地 LLM 增强时能直接看出延迟量级 */
  latencyMs: number
  /** 没进前 k 名的期望目标 */
  missing: KbEvalTarget[]
  returned: KbEvalReturned[]
}

export interface KbEvalMetrics {
  k: number
  cases: number
  missedCases: number
  recallAtK: number
  /** 平均 nDCG@k（二值相关性） */
  ndcgAtK: number
  /** 平均上下文精度@k（RAGAS 口径） */
  contextPrecisionAtK: number
  mrr: number
  medianRank: number | null
  /** 来源覆盖率@k（micro） */
  sourceCoverageAtK: number
  /** 缺失来源条数（完整清单在 KbEvalRunResult.missingSources） */
  missingSourceCount: number
}

export interface KbEvalRunResult {
  /** 卷子里的名字（不是界面上选的库） */
  name: string
  kbId: string
  fileName: string
  metrics: KbEvalMetrics
  rows: KbEvalRow[]
  /** 所有未进入前 k 的期望来源（用例 + 文档 + 可选分块），按卷子原序 */
  missingSources: KbEvalMissingSource[]
  /** 期望引用了库里已不存在的文档 ⇒ 这份分数是在坏卷子上算的 */
  stale: Array<{ caseId: string; docId: string }>
  /** 期望引用的文档存在但被停用了（不参与检索）——不是失效，但一定漏 */
  disabledTargets: Array<{ caseId: string; docId: string; title: string }>
  /** 跑这份卷子前就该知道的坏消息（如：该库没配 embedding，向量路不参与） */
  warnings: string[]
  elapsedMs: number
}

/** 指标从 EvalSummary 摘出来（去掉 perCase——逐条明细在 rows 里给，别在同一份载荷里出现两遍） */
export function toEvalMetrics(s: EvalSummary): KbEvalMetrics {
  return {
    k: s.k,
    cases: s.cases,
    missedCases: s.missedCases,
    recallAtK: s.recallAtK,
    ndcgAtK: s.ndcgAtK,
    contextPrecisionAtK: s.contextPrecisionAtK,
    mrr: s.mrr,
    medianRank: s.medianRank,
    sourceCoverageAtK: s.sourceCoverageAtK,
    missingSourceCount: s.missingSources.length
  }
}

// ---------- 运行前预检：选完卷子就能看到哪些目标必然漏，而不是跑完一圈才发现 ----------

export type KbEvalPreflightIssueKind = 'missing' | 'disabled' | 'empty'

export interface KbEvalPreflightIssue {
  caseId: string
  docId: string
  /** missing=文档不存在；disabled=文档已停用；empty=文档没有分块（尚未建索引） */
  kind: KbEvalPreflightIssueKind
  /** 文档存在且已停用时给出标题，方便对照 */
  title?: string
}

export interface KbEvalPreflight {
  name: string
  caseCount: number
  /** 期望目标总数（每个 case 的 expected 累加） */
  targetCount: number
  /** 所有必然漏召回的目标（不存在 / 停用 / 无分块），按卷子原序 */
  issues: KbEvalPreflightIssue[]
  /** 注意别叫 ok：IPC 失败信封是 {ok:false,error}，hasIpcFailed 会把它误当失败 */
  passed: boolean
}

export interface KbEvalPreflightDoc {
  id: string
  title?: string
  source?: string
  enabled: boolean
  chunkCount?: number
}

/**
 * 对照库内文档预检卷子的期望目标：不存在、已停用、没有分块的都列出来。
 * 只报告不拦运行——坏卷子仍可跑，但预检把问题提前摆到运行按钮旁边。
 */
export function preflightKbEvalSet(set: KbEvalSet, docs: KbEvalPreflightDoc[]): KbEvalPreflight {
  const byId = new Map(docs.map((d) => [d.id, d]))
  const issues: KbEvalPreflightIssue[] = []
  let targetCount = 0
  for (const c of set.cases) {
    for (const t of c.expected) {
      targetCount += 1
      const d = byId.get(t.docId)
      if (!d) {
        issues.push({ caseId: c.id, docId: t.docId, kind: 'missing' })
        continue
      }
      const title = d.title || d.source || undefined
      if (!d.enabled) {
        issues.push({ caseId: c.id, docId: t.docId, kind: 'disabled', ...(title ? { title } : {}) })
        continue
      }
      if (typeof d.chunkCount === 'number' && d.chunkCount <= 0) {
        issues.push({ caseId: c.id, docId: t.docId, kind: 'empty', ...(title ? { title } : {}) })
      }
    }
  }
  return { name: set.name, caseCount: set.cases.length, targetCount, issues, passed: issues.length === 0 }
}

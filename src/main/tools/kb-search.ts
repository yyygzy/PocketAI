// kb_search 内置工具：在当前助手绑定的知识库中做 向量 + BM25 混合检索（复用 ragService）。
// 与 SystemPrompt 的 {{knowledge}} 自动注入互补：自动注入只带「用户原话」的首轮片段，
// kb_search 让 LLM 在多步推理中按需主动检索（换关键词、逐步细化、查证细节）。
// 设计要点：kbIds 由引擎按次运行经 ToolExecuteContext 透传，不用模块级全局状态，
// 避免多窗口并发 Agent 运行时互相串知识库。未绑定知识库时返回提示（不抛错，防重试循环）。
import type { BuiltinTool, ToolExecuteContext } from './builtin'
import { ragService } from '../knowledge/rag'

const DEFAULT_TOP_K = 4
const MAX_TOP_K = 8
// 每片段截断：topK=4 时总结果约 1.6K 字符，低于引擎 2000 字符硬截断兜底
const MAX_CHUNK_CHARS = 350

/** 摘要截断 + 空白折叠（与 websearch.ts 的 cut 同策略） */
function cut(text: unknown, max: number): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

export const kbSearchTool: BuiltinTool = {
  schema: {
    id: 'kb.search',
    name: 'kb_search',
    description:
      '在当前助手绑定的知识库中检索资料（语义向量 + 关键词混合检索），返回最相关的文档片段。回答资料类问题前可主动调用查证。参数：query (string)，top_k (number, 可选, 默认 4, 最多 8)。未绑定知识库时返回提示。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索问题或关键词' },
        top_k: { type: 'number', description: '返回片段数，默认 4，最多 8', minimum: 1, maximum: MAX_TOP_K }
      },
      required: ['query'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    // 高成本提示：知识库用远程 embedding API 时按 token 计费（本地模型免费），只展示不改变执行
    costTier: 'high',
    timeoutMs: 15_000 // 查询向量化可能走远程 embedding API
  },
  async execute(args, ctx?: ToolExecuteContext) {
    const query = String(args?.query ?? '').trim()
    if (!query) throw new Error('query 不能为空')

    // top_k 先校验再判空知识库：否则"未绑定知识库"的提前返回会掩盖越界参数
    const topKRaw = args?.top_k === undefined ? DEFAULT_TOP_K : Number(args?.top_k)
    if (!Number.isInteger(topKRaw) || topKRaw < 1 || topKRaw > MAX_TOP_K) {
      throw new Error(`top_k 必须是 1-${MAX_TOP_K} 的整数，收到 ${JSON.stringify(args?.top_k)}`)
    }
    const topK = topKRaw

    const kbIds = ctx?.kbIds ?? []
    if (kbIds.length === 0) {
      return JSON.stringify({
        query,
        results: [],
        note: '当前助手未绑定知识库，无法检索。请先在助手设置中绑定知识库；本轮不要再调用 kb_search。'
      })
    }

    const { chunks } = await ragService.retrieve(kbIds, query, { topN: topK, source: 'tool' })
    if (chunks.length === 0) {
      return JSON.stringify({ query, results: [], note: '知识库中未检索到相关内容' })
    }

    // kbId/seq 是给引用溯源跳转用的（Agent 卡片/聊天气泡据此定位原文分块），模型用不到，
    // 但 chunkId/docId 同理已在其中——沿用 SEC-29 的既有形状，不再另开一条元数据回捞路。
    const results = chunks.map((c) => ({
      docTitle: c.docTitle,
      docId: c.docId,
      chunkId: c.chunkId,
      kbId: c.kbId,
      seq: c.seq,
      content: cut(c.content, MAX_CHUNK_CHARS),
      score: Math.round(c.score * 10000) / 10000
    }))
    return JSON.stringify({ query, results })
  }
}

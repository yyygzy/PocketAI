// 评测卷子模板生成：把库里已启用且有分块的文档抽成一份可编辑的草稿卷子。
// 纯函数，便于单测；query 是占位文案，用户改成真实问题后即可导入运行。
import { KB_EVAL_FILE_VERSION, stringifyKbEvalSet, type KbEvalSet } from './kb-eval'

export interface KbEvalTemplateDoc {
  id: string
  title: string
  enabled: boolean
  chunkCount: number
}

/** 草稿最多抽这么多篇，避免大库一次生成上百题还得手工删 */
export const KB_EVAL_TEMPLATE_MAX_CASES = 20

/**
 * 从文档列表生成草稿卷子：只取已启用且 chunkCount > 0 的文档，按原序截断。
 * 没有任何可用文档时抛错（卷子至少要有 1 题，否则导入校验也过不了）。
 */
export function buildKbEvalTemplate(
  kbId: string,
  name: string,
  docs: KbEvalTemplateDoc[],
  maxCases: number = KB_EVAL_TEMPLATE_MAX_CASES
): KbEvalSet {
  const usable = docs.filter((d) => d.enabled && d.chunkCount > 0).slice(0, maxCases)
  if (usable.length === 0) {
    throw new Error('库里没有可用文档（需已启用且已建索引），无法生成评测卷模板')
  }
  return {
    version: KB_EVAL_FILE_VERSION,
    kbId,
    name,
    cases: usable.map((d, i) => ({
      id: `c${String(i + 1).padStart(2, '0')}`,
      query: `请替换为关于《${d.title}》的真实问题`,
      // 文档级目标更稳：分块 seq 在重新索引/改分块参数后会变，需要精确到块时再手加 seq
      expected: [{ docId: d.id }],
      note: `模板：来自文档《${d.title}》（${d.chunkCount} 个分块）；可把 query 改成真实问题，expected 可加 seq 精确到分块`
    }))
  }
}

/** 模板文件名：kb-eval-template-<kbId>-<YYYYMMDD-HHmmss>.json */
export function kbEvalTemplateFileName(kbId: string, now: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  const safeKb = kbId.replace(/[^\w.-]+/g, '_') || 'kb'
  return `kb-eval-template-${safeKb}-${stamp}.json`
}

/** 序列化草稿（与卷子文件同格式，导入即可用） */
export function stringifyKbEvalTemplate(set: KbEvalSet): string {
  return stringifyKbEvalSet(set) + '\n'
}

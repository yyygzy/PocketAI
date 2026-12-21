// 翻译 IPC 入参 schema
// text 原样进入 LLM 翻译请求（token 消耗面），glossary 术语落库，带宽松上限。
import { z } from 'zod'

export const TRANSLATE_MAX_TEXT_CHARS = 20_000
const TRANSLATE_MAX_TERM_CHARS = 200
const TRANSLATE_MAX_ID_CHARS = 64
const TRANSLATE_MAX_MODEL_CHARS = 200

const translateLangSchema = z.enum([
  'auto', 'zh', 'en', 'ja', 'ko', 'fr', 'de', 'ru', 'es', 'zh-TW'
])

const targetLangSchema = translateLangSchema.exclude(['auto'])

const translateStyleSchema = z.enum(['standard', 'fluent', 'literal', 'formal'])

/** TRANSLATE_RUN 入参 */
export const translateRequestSchema = z.object({
  requestId: z.string().min(1).max(TRANSLATE_MAX_ID_CHARS),
  providerId: z.string().min(1).max(TRANSLATE_MAX_ID_CHARS),
  model: z.string().min(1).max(TRANSLATE_MAX_MODEL_CHARS),
  sourceLang: translateLangSchema,
  targetLang: targetLangSchema,
  style: translateStyleSchema,
  text: z.string().min(1, '文本不能为空').max(TRANSLATE_MAX_TEXT_CHARS, '文本过长（最多 20000 字符）'),
  glossaryEnabled: z.boolean(),
  reuseMemory: z.boolean().optional()
})

/** GLOSSARY_SAVE 入参（术语按语向生效；auto 只保留给旧数据的全局通配条目） */
export const glossarySaveSchema = z.object({
  sourceTerm: z.string().min(1, '源术语不能为空').max(TRANSLATE_MAX_TERM_CHARS),
  targetTerm: z.string().min(1, '译法不能为空').max(TRANSLATE_MAX_TERM_CHARS),
  sourceLang: translateLangSchema.exclude(['auto']),
  targetLang: targetLangSchema
})

/** GLOSSARY_IMPORT 单条（宽松校验：跳过坏行，不整包失败） */
export const glossaryImportItemSchema = z.object({
  sourceTerm: z.string().trim().min(1).max(TRANSLATE_MAX_TERM_CHARS),
  targetTerm: z.string().trim().min(1).max(TRANSLATE_MAX_TERM_CHARS),
  sourceLang: translateLangSchema.exclude(['auto']),
  targetLang: targetLangSchema
})

export const glossaryImportFileSchema = z.object({
  terms: z.array(z.unknown())
})

/** TRANSLATE_EXPORT_BILINGUAL 入参：译文可能比原文略长，上限放宽到 5 倍 */
export const bilingualExportSchema = z.object({
  sourceText: z.string().max(TRANSLATE_MAX_TEXT_CHARS),
  targetText: z.string().min(1).max(TRANSLATE_MAX_TEXT_CHARS * 5),
  sourceLang: translateLangSchema,
  targetLang: targetLangSchema,
  style: translateStyleSchema,
  lang: z.string().max(8).optional()
})

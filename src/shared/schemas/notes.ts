// 笔记 IPC 入参 schema
// content/title/tags 落库且可能被引用进 LLM 上下文，带宽松资源上限。
import { z } from 'zod'

export const NOTE_MAX_TITLE_CHARS = 200
export const NOTE_MAX_CONTENT_CHARS = 100_000
export const NOTE_MAX_TAG_CHARS = 50
export const NOTE_MAX_TAGS = 20

/** 乐观并发冲突回码：库里 updatedAt 与 expectedUpdatedAt 不一致，不覆写他处改动 */
export const IPC_NOTE_CONFLICT = 'IPC_NOTE_CONFLICT'

const noteTags = z.array(z.string().max(NOTE_MAX_TAG_CHARS)).max(NOTE_MAX_TAGS)

/** NOTES_CREATE 入参 */
export const notesCreateSchema = z.object({
  title: z.string().max(NOTE_MAX_TITLE_CHARS).optional(),
  content: z.string().max(NOTE_MAX_CONTENT_CHARS).optional(),
  tags: noteTags.optional()
})

/** NOTES_UPDATE 第二参 patch */
export const notesUpdatePatchSchema = z.object({
  title: z.string().max(NOTE_MAX_TITLE_CHARS).optional(),
  content: z.string().max(NOTE_MAX_CONTENT_CHARS).optional(),
  pinned: z.boolean().optional(),
  tags: noteTags.optional(),
  /** 写前乐观并发校验：与库里 updatedAt 不符时不覆写 */
  expectedUpdatedAt: z.number().int().nonnegative().optional()
})

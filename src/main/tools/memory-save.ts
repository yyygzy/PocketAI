// memory_save 内置工具：LLM 在对话中主动记住用户偏好/事实（写入 user_memory 表）。
// 用户可在设置页查看与删除；permission=auto（低风险：仅本地追加一条短文本）。
import { userMemoryRepo } from '../db/repositories/user-memory.repo'
import type { BuiltinTool } from './builtin'

const MAX_CONTENT_CHARS = 500

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ID_LABEL_RE = /^(?:(?:memory|用户记忆|记忆)\s*)?(?:id|编号)\s*[:：=]\s*['"`]?(?:urn:uuid:)?[0-9a-f-]{36}['"`]?\.?$/i

/** 挡住把工具返回的 id / JSON 结果当成用户事实再次保存 */
function isToolIdLikeContent(raw: string): boolean {
  const s = raw.trim()
  if (UUID_RE.test(s) || ID_LABEL_RE.test(s)) return true

  try {
    const parsed: unknown = JSON.parse(s)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const obj = parsed as Record<string, unknown>
    const id = obj.id
    if (typeof id !== 'string' || !UUID_RE.test(id.trim())) return false
    const keys = Object.keys(obj).map((k) => k.toLowerCase())
    return keys.some((k) => ['ok', 'message', 'duplicate', 'content', 'error'].includes(k))
  } catch {
    return false
  }
}

export const memorySaveTool: BuiltinTool = {
  schema: {
    id: 'memory.save',
    name: 'memory_save',
    description:
      '长期记忆：当用户表达个人偏好、背景事实，或明确要求"记住某事"时，把一句话记忆写入用户记忆库（如"用户偏好简洁回复"）。参数：content (string，一句话，用第三人称稳定表述)。content 必须是用户明确表达的偏好或事实本身；禁止把工具返回的 id、JSON、错误栈、临时路径当作记忆内容；禁止记录密码、密钥、详细住址等敏感信息。',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '要记住的内容（一句话，第三人称表述）' }
      },
      required: ['content'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto',
    timeoutMs: 3_000 // 本地 DB 追加
  },
  async execute(args, ctx) {
    const raw = typeof args?.content === 'string' ? args.content.trim() : ''
    if (!raw) throw new Error('content 不能为空')
    if (isToolIdLikeContent(raw)) {
      throw new Error('记忆内容不能只是工具返回的 ID；请写用户明确表达的偏好或事实')
    }
    const content = raw.slice(0, MAX_CONTENT_CHARS)
    // 完全相同的内容跳过，避免 LLM 反复保存同一条
    const existing = userMemoryRepo.list().find((m) => m.content === content)
    if (existing) {
      return JSON.stringify({
        ok: true,
        duplicate: true,
        id: existing.id,
        message: '该记忆已存在，未重复保存；id 仅用于定位/删除，不是记忆内容，不要再次保存'
      })
    }
    const record = userMemoryRepo.add(content, {
      source: 'agent',
      conversationId: ctx?.agent?.conversationId ?? null
    })
    return JSON.stringify({
      ok: true,
      id: record.id,
      content: record.content,
      message: '已保存；id 仅用于定位/删除，不是记忆内容，不要再次保存'
    })
  }
}

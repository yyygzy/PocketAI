// memory_save 内置工具：LLM 在对话中主动记住用户偏好/事实（写入 user_memory 表）。
// 用户可在设置页查看与删除；permission=auto（低风险：仅本地追加一条短文本）。
import { userMemoryRepo } from '../db/repositories/user-memory.repo'
import { classifyMemoryWrite } from '../assistant/memory-policy'
import type { BuiltinTool } from './builtin'

const MAX_CONTENT_CHARS = 500

/** 截断到至多 max 个 UTF-16 码元，但不把代理对（如 emoji）切成孤立半对：
 *  孤立代理项落库后经 JSON/界面序列化会变成乱码，且无法再被正常比较/去重 */
function sliceWithoutSplitPair(raw: string, max: number): string {
  if (raw.length <= max) return raw
  let end = max
  const last = raw.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end--
  return raw.slice(0, end)
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ID_LABEL_RE = /^(?:(?:memory|用户记忆|记忆)\s*)?(?:id|编号)\s*[:：=]\s*['"`]?(?:urn:uuid:)?[0-9a-f-]{36}['"`]?\.?$/i

/** 纯寒暄/确认词：不是用户偏好或事实，不能进长期记忆 */
const CHITCHAT_WORDS = new Set([
  '你好', '您好', '嗨', 'hi', 'hello', '继续', '好的', '收到', '明白', '知道了',
  '谢谢', '感谢', '嗯', 'ok', 'yes'
])

/** 工具回执的固定开头（memory_save 自己的返回文案：重复 / 已保存 / 更新 / 冲突覆盖） */
const TOOL_RECEIPT_RE =
  /^(?:该)?记忆已存在[，,；;]\s*未重复保存|^已保存[；;，,]\s*id\s*仅用于|^已覆盖与新内容冲突的旧记忆|^已更新相近的旧记忆/i

/**
 * 挡住把工具回执、寒暄当成用户事实再次保存。
 * 用「规范化后精确匹配 + 少量明确前缀」而不是泛化正则，避免误伤正常第三人称记忆。
 */
function isChitChatOrToolReceipt(raw: string): boolean {
  // 去掉首尾引号与结尾标点，再精确匹配寒暄词；"用户"前缀是历史污染数据的固定形态
  const core = raw
    .trim()
    .replace(/^[「『"'“]+|[」』"'”]+$/g, '')
    .replace(/[!！。.,，、；;\s]+$/g, '')
    .replace(/^用户/, '')
    .toLowerCase()
  if (CHITCHAT_WORDS.has(core)) return true
  return TOOL_RECEIPT_RE.test(raw.trim())
}

/**
 * 敏感信息程序化护栏（description 里"禁止记录密钥/密码"只是提示，不是护栏）。
 * 只匹配明确的凭据形态与"字段名 + 分隔符 + 值"，避免误伤"用户要求不要保存密码"这类元偏好。
 */
const SENSITIVE_PATTERNS: RegExp[] = [
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{8,}/i, // OpenAI / Anthropic 风格 API key
  /\bgh[pousr]_[A-Za-z0-9]{16,}/i, // GitHub token
  /\bgithub_pat_[A-Za-z0-9_]{20,}/i,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/i, // Slack token
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{20,}\b/, // Google API key
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, // PEM 私钥块
  /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/, // JWT
  /(?:api[_\s-]?key|access[_\s-]?key|secret|token|password|passwd|pwd|密钥|密码|口令)\s*(?:是|为|[:：=])\s*\S+/i
]

function containsSensitiveInfo(raw: string): boolean {
  return SENSITIVE_PATTERNS.some((re) => re.test(raw))
}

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
    if (isToolIdLikeContent(raw) || isChitChatOrToolReceipt(raw)) {
      throw new Error('记忆内容必须为用户明确表达的偏好或事实；工具 ID、寒暄与工具回执不能作为记忆')
    }
    if (containsSensitiveInfo(raw)) {
      throw new Error('记忆内容包含疑似 API 密钥、密码等敏感信息，已拒绝写入；请勿把凭据存入长期记忆')
    }
    const content = sliceWithoutSplitPair(raw, MAX_CONTENT_CHARS)
    // 写入判定：完全相同/同义 → 跳过；否定翻转冲突或近似改写 → 覆盖旧条目（不新增重复行）；否则新增
    const decision = classifyMemoryWrite(userMemoryRepo.list(), content)
    if (decision.kind === 'duplicate') {
      return JSON.stringify({
        ok: true,
        duplicate: true,
        id: decision.target.id,
        message: '该记忆已存在，未重复保存；id 仅用于定位/删除，不是记忆内容，不要再次保存'
      })
    }
    if (decision.kind === 'update' || decision.kind === 'conflict') {
      const updated = userMemoryRepo.update(decision.target.id, content)
      return JSON.stringify({
        ok: true,
        updated: true,
        conflict: decision.kind === 'conflict',
        id: updated.id,
        content: updated.content,
        superseded: decision.target.content,
        message:
          decision.kind === 'conflict'
            ? '已覆盖与新内容冲突的旧记忆；id 仅用于定位/删除，不是记忆内容，不要再次保存'
            : '已更新相近的旧记忆，未新增重复条目；id 仅用于定位/删除，不是记忆内容，不要再次保存'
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

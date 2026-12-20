// 聊天上下文附件处理（收口层）
//
// ChatService（普通对话）与 AgentEngine（ReAct 循环）构建 LLM 上下文时，
// 对「user 消息携带的文本/图片附件」做同样的还原与注入：
//   - 文本附件 → 追加到消息文本（--- name --- 分隔区块）
//   - 图片附件 → 构建 multimodal content parts（text + image_url）
// 统一收口到本模块，避免两处内联实现漂移。
import type { AdapterChatMessage, MessageContentPart } from '../providers/types'
import type { ChatAttachment } from '../../shared/types'

const TEXT_ATTACHMENT_TRUNCATED = '…（附件内容过长，已按上下文预算截断）'
const TEXT_ATTACHMENT_OMITTED = '…（附件内容已按上下文预算省略）'

/**
 * 按字符预算裁剪文本附件正文（P0-1）：
 * - 不传 maxChars / maxChars<=0：原样返回（旧行为，便于测试与未声明窗口场景）；
 * - 依次消耗预算，超出部分截断并补提示；预算耗尽后的后续文本附件只留省略提示；
 * - 图片/kb 附件不动，返回新数组不修改入参。
 */
export function capTextAttachments(
  attachments: ChatAttachment[],
  maxChars?: number
): ChatAttachment[] {
  if (!maxChars || maxChars <= 0) return attachments
  let remaining = maxChars
  return attachments.map((a) => {
    if (a.type !== 'text') return a
    const data = typeof a.data === 'string' ? a.data : ''
    if (remaining <= 0) return { ...a, data: TEXT_ATTACHMENT_OMITTED }
    if (data.length <= remaining) {
      remaining -= data.length
      return a
    }
    const kept = data.slice(0, remaining)
    remaining = 0
    return { ...a, data: `${kept}${TEXT_ATTACHMENT_TRUNCATED}` }
  })
}

/** 将文本附件拼接为「--- name ---」分隔区块，追加到消息文本末尾（kb 类型跳过） */
export function appendTextAttachments(
  text: string,
  textAtts: ChatAttachment[],
  maxChars?: number
): string {
  const capped = capTextAttachments(textAtts, maxChars)
  let out = text
  for (const ta of capped) {
    if (ta.type === 'kb') continue
    out += `\n\n--- ${ta.name} ---\n${ta.data}`
  }
  return out
}

/** 图片附件构建 multimodal content parts（text 在前 + image_url 数组） */
export function buildImageParts(text: string, imageAtts: ChatAttachment[]): MessageContentPart[] {
  return [
    { type: 'text', text },
    ...imageAtts.map((a) => ({ type: 'image_url' as const, image_url: { url: a.data } }))
  ]
}

/** 将附件注入到上下文最后一条 user 消息（构建 multimodal 格式） */
export function injectAttachments(
  messages: AdapterChatMessage[],
  attachments?: ChatAttachment[],
  opts?: { textAttachmentMaxChars?: number }
): void {
  if (!attachments || attachments.length === 0) return
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m) continue
    if (m.role === 'user') {
      // 已经是 multimodal（buildContext 已按 DB 里的 attachments 还原过）：不能再重建。
      // 否则下面把数组当"非字符串"处理，text part 会被换成空串——用户写在附件旁的问题
      // 就此丢失。粘贴 / 拖拽 / 截图三条来路都走同一段逻辑。
      if (Array.isArray(m.content)) break
      const textContent = typeof m.content === 'string' ? m.content as string : ''
      const textAttachments = capTextAttachments(
        attachments.filter(a => a.type === 'text'),
        opts?.textAttachmentMaxChars
      )
      const imageAttachments = attachments.filter(a => a.type === 'image')
      // kb 类型不进入上下文，仅用于检索时提取 kbId

      // buildContext 已经按 DB attachments 还原过文本附件；这里做幂等保护，
      // 避免同一份文本附件在上下文里被追加两次（既浪费 token 又干扰模型判断）。
      let text = textContent
      for (const ta of textAttachments) {
        const block = `--- ${ta.name} ---\n${ta.data}`
        if (text.includes(block)) continue
        text += `\n\n${block}`
      }

      if (imageAttachments.length > 0) {
        m.content = buildImageParts(text, imageAttachments)
      } else {
        m.content = text
      }
      break
    }
  }
}

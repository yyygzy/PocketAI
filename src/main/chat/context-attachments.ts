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

// P0-1 图片硬裁剪：固定保守值，不依赖模型声明窗口。
// 每轮最多 4 张图带原始 data URL 进上下文；单张 data 超过 2,000,000 字符（约 1.5MB 二进制）
// 同样不再携带原图，改为 `[图片: name]` 文本占位保留语义。
export const MAX_IMAGES_PER_TURN = 4
export const MAX_IMAGE_DATA_CHARS = 2_000_000

/** 图片硬裁剪计数：由各构建点累积，最终并入 ContextSnapshotMeta.droppedImages */
export interface ImageCapStats {
  droppedImages: number
}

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

/**
 * 图片硬裁剪（P0-1）：按数量与单张 data 尺寸筛选真正携带原图的附件。
 * - 超过 maxImages 的、data 为空（读文件失败/还原缺失）的、以及 data 长度超过 maxDataChars 的，
 *   均降级为 `[图片: name]` 文本占位——空 data 绝不能作为 image_url.url='' 发给上游（会被 400 整轮打回）；
 * - 超限图片不占用保留名额，后续合规图片仍可保留；
 * - 返回新对象，不修改入参。
 */
export function capImageAttachments(
  imageAtts: ChatAttachment[],
  opts?: { maxImages?: number; maxDataChars?: number }
): { kept: ChatAttachment[]; droppedNames: string[] } {
  const maxImages = Math.max(0, opts?.maxImages ?? MAX_IMAGES_PER_TURN)
  const maxDataChars = Math.max(0, opts?.maxDataChars ?? MAX_IMAGE_DATA_CHARS)
  const kept: ChatAttachment[] = []
  const droppedNames: string[] = []
  for (const a of imageAtts) {
    const data = typeof a.data === 'string' ? a.data : ''
    if (kept.length < maxImages && data.length > 0 && data.length <= maxDataChars) kept.push(a)
    else droppedNames.push(a.name)
  }
  return { kept, droppedNames }
}

/** 图片附件构建 multimodal content parts（text 在前 + image_url 数组）；超限图片降级为文本占位 */
export function buildImageParts(
  text: string,
  imageAtts: ChatAttachment[],
  stats?: ImageCapStats
): MessageContentPart[] {
  const { kept, droppedNames } = capImageAttachments(imageAtts)
  if (stats) stats.droppedImages += droppedNames.length
  let mergedText = text
  if (droppedNames.length > 0) {
    const placeholders = droppedNames.map((name) => `[图片: ${name}]`).join('、')
    mergedText += `\n\n_${placeholders}（图片数量或尺寸超限，已省略原始数据以节省 token）_`
  }
  return [
    { type: 'text', text: mergedText },
    ...kept.map((a) => ({ type: 'image_url' as const, image_url: { url: a.data } }))
  ]
}

/** 将附件注入到上下文最后一条 user 消息（构建 multimodal 格式） */
export function injectAttachments(
  messages: AdapterChatMessage[],
  attachments?: ChatAttachment[],
  opts?: { textAttachmentMaxChars?: number; imageCapStats?: ImageCapStats }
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
        m.content = buildImageParts(text, imageAttachments, opts?.imageCapStats)
      } else {
        m.content = text
      }
      break
    }
  }
}

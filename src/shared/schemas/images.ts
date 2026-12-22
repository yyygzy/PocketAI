// 绘图 IPC 入参 schema
// prompt 原样进入图像生成 API（计费/token 面），带宽松上限（DALL·E 3 上限 4000）。
import { z } from 'zod'
import { IMAGE_QUALITIES, IMAGE_SIZES } from '../types'

const IMAGE_MAX_PROMPT_CHARS = 4000
const IMAGE_MAX_ID_CHARS = 64
const IMAGE_MAX_MODEL_CHARS = 200

// 与 shared/types.ts 的尺寸/质量白名单同源，避免 UI 新增选项被 IPC 校验卡掉
const imageSizeSchema = z.enum(IMAGE_SIZES)
const imageQualitySchema = z.enum(IMAGE_QUALITIES)

/** IMAGES_GENERATE 入参 */
export const imageGenerateSchema = z.object({
  requestId: z.string().min(1).max(IMAGE_MAX_ID_CHARS),
  providerId: z.string().min(1).max(IMAGE_MAX_ID_CHARS),
  model: z.string().min(1).max(IMAGE_MAX_MODEL_CHARS),
  prompt: z.string().min(1, 'prompt 不能为空').max(IMAGE_MAX_PROMPT_CHARS, 'prompt 过长（最多 4000 字符）'),
  size: imageSizeSchema,
  quality: imageQualitySchema.optional()
})

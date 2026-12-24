// 图片 data URL 解析（纯 node，可单测）：灯箱复制到剪贴板 / 另存为共用。
// 渲染端附件 data URL 经 IPC 传入主进程，必须在 nativeImage/fs 之前做强校验，
// 防非法前缀与超大 base64 灌内存。
import path from 'node:path'

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp'
}

const DATA_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif|bmp));base64,([A-Za-z0-9+/=\s]+)$/

export interface ParsedImageDataUrl {
  mime: string
  ext: string
  buffer: Buffer
}

/**
 * 解析并校验图片 data URL。
 * @param maxBytes 解码后字节数上限（默认 12MB，与图片附件 10MB 量级对齐留余量）
 * @throws 前缀非法 / base64 非法 / 超限时抛错（错误信息中文，可直接回传渲染端）
 */
export function parseImageDataUrl(dataUrl: string, maxBytes: number = 12 * 1024 * 1024): ParsedImageDataUrl {
  if (typeof dataUrl !== 'string' || dataUrl.length === 0) throw new Error('图片数据为空')
  const m = DATA_URL_RE.exec(dataUrl)
  if (!m) throw new Error('仅支持 PNG / JPEG / WebP / GIF / BMP 的 base64 图片')
  const mime = m[1]!
  const b64 = m[2]!.replace(/\s/g, '')
  // 粗检：base64 长度 ≈ 字节数 * 4/3，先挡明显超限（避免分配超大 Buffer）
  if (b64.length > Math.ceil(maxBytes * 1.4) + 64) throw new Error('图片过大（上限 12MB）')
  const buffer = Buffer.from(b64, 'base64')
  if (buffer.length === 0) throw new Error('图片内容为空')
  if (buffer.length > maxBytes) throw new Error('图片过大（上限 12MB）')
  return { mime, ext: MIME_TO_EXT[mime] ?? 'png', buffer }
}

/** 按 UTF-16 码元截断到上限且不切开代理对（emoji 落孤立半对会变乱码） */
function sliceSafe(s: string, max: number): string {
  if (s.length <= max) return s
  let end = max
  if (end > 0) {
    const code = s.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return s.slice(0, end)
}

/** Windows 保留设备名（另存默认文件名命中时系统会拒写，前置下划线规避） */
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/** 另存默认文件名：无扩展名时按 mime 补；去路径分隔防目录穿越（dialog 另给路径，但文件名会拼进默认值） */
export function defaultImageFileName(name: string | undefined, ext: string): string {
  const base = (name ?? '').trim() || 'image'
  const cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.{2,}/g, '_') // 连续点（../ 残留）折成下划线，单个扩展名点保留
  // 曾经整体 slice(0,120)：长文件名会把 .png 截成 .p（另存出来成了未知扩展名），还可能切在 emoji 中间；
  // 改为分「主名 + 扩展名」截断：保留完整短扩展名，只截主名，并清掉结尾的点/空格（Windows 不允许）
  const rawExt = path.extname(cleaned)
  const keepExt = rawExt.length > 1 && rawExt.length <= 16 && /^\.[A-Za-z0-9]+$/.test(rawExt)
  let stem = (keepExt ? cleaned.slice(0, -rawExt.length) : cleaned).replace(/[. ]+$/g, '')
  if (!stem) stem = 'image'
  // Windows 按「第一个点之前的部分」判定保留设备名：CON.foo.txt 同样会被拒写，不只是裸 CON
  if (WINDOWS_RESERVED_RE.test(stem.split('.')[0] ?? '')) stem = `_${stem}`
  const suffix = keepExt ? rawExt : ''
  const out = `${sliceSafe(stem, Math.max(1, 120 - suffix.length))}${suffix}`
  return path.extname(out) ? out : `${out}.${ext}`
}

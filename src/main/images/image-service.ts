// 绘图主进程服务（V2 批次四）
//
// 职责：
//  - 参数校验（提示词长度 / 模型 / 尺寸白名单）；
//  - 调 OpenAI 兼容适配器的 generateImages（b64 或 url 两种形态）；
//  - 图片落盘 DATA_DIR/images/{yyyy-MM}/{uuid}.<ext>，缩略图缓存 images/{yyyy-MM}/.thumbs/{uuid}.jpg；
//  - 成功写历史（v13 images 表），失败/中止不写；
//  - 历史超 200 条滚动删除最旧记录并连带删文件；
//  - 支持用户中止（requestId 维度）与 300s 超时。
import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { nativeImage, dialog } from 'electron'
import { DATA_DIR } from '../portable'
import { assertWithinWorkspaceByRealpath } from '../tools/fs-tools'
import { writeFileAtomicSync } from '../files/atomic-write'
import { providerManager } from '../providers/manager'
import { OpenAICompatibleAdapter } from '../providers/openai-compatible'
import { imageRepo, IMAGE_HISTORY_LIMIT } from '../db/repositories/image.repo'
import { safeFetch } from '../net/safe-fetch'
import { IMAGE_SIZES, imageSizesForModel, isImageSizeSupportedByModel } from '../../shared/types'
import { errMsg } from '../error'
import { hasSensitiveContent } from '../../shared/privacy-signal'
import { appConfigRepo } from '../db/repositories/app-config.repo'
import type { ImageGeneratePayload, ImageRecord, ImageResult, ImageListItem, ProviderRecord } from '../../shared/types'
import { imageGenerateSchema } from '../../shared/schemas/images'

const MAX_PROMPT_CHARS = 4000
const MAX_IMAGE_BYTES = 20 * 1024 * 1024 // 单图 20MB 上限
const GENERATE_TIMEOUT_MS = 300_000
const THUMB_WIDTH = 256
const THUMB_QUALITY = 70

/** 另存为对话框按扩展名给出的文件类型过滤器 */
const SAVE_AS_EXT_LABELS: Record<string, string> = {
  '.png': 'PNG',
  '.jpg': 'JPEG',
  '.jpeg': 'JPEG',
  '.webp': 'WebP',
  '.gif': 'GIF'
}

/** 进行中的生成请求：requestId → AbortController（用户「停止」用） */
const controllers = new Map<string, AbortController>()

/** 把 DB 存的相对路径解析到 DATA_DIR 内的绝对路径（防库被篡改后穿越） */
export function resolveDataPath(rel: string): string {
  const norm = path.posix.normalize((rel ?? '').replace(/\\/g, '/')).replace(/^\/+|\/+$/g, '')
  if (norm.includes('\0')) throw new Error('非法路径')
  const abs = path.resolve(DATA_DIR, norm)
  if (abs !== DATA_DIR && !abs.startsWith(DATA_DIR + path.sep)) {
    throw new Error('路径超出数据目录范围')
  }
  // 与 Files 模块同一套符号链接守卫：只按字符串前缀判断挡不住
  // DATA_DIR/images 里指向外部的链接（用户可通过自带终端 mklink/ln -s 造出）。
  assertWithinWorkspaceByRealpath(abs, DATA_DIR)
  return abs
}

/** 由相对文件路径推导缩略图相对路径（images/2026-09/x.png → images/.thumbs/x.jpg） */
export function thumbRelOf(rel: string): string {
  const dir = path.posix.dirname(rel)
  const ext = path.posix.extname(rel)
  const stem = path.posix.basename(rel, ext)
  return `${dir}/.thumbs/${stem}.jpg`
}

function deleteQuiet(abs: string): void {
  try {
    if (fs.existsSync(abs)) fs.rmSync(abs)
  } catch {
    /* 文件被占用/已消失，忽略 */
  }
}

/**
 * 按文件头魔数识别真实图片格式，返回落盘扩展名；无法识别返回 null。
 * 只信扩展名/Content-Type 会被网关返回的 JPEG/WebP base64 或伪造响应头带偏。
 */
export function sniffImageExt(buf: Buffer): '.png' | '.jpg' | '.webp' | '.gif' | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return '.png'
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg'
  if (buf.length >= 6) {
    const sig = buf.subarray(0, 6).toString('ascii')
    if (sig === 'GIF87a' || sig === 'GIF89a') return '.gif'
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp'
  }
  return null
}

/** 兼容网关把 data URL 前缀塞进 b64_json：先剥前缀再按字节解码（此前会整段当 base64 解成乱码） */
function stripB64DataUrl(raw: string): string {
  return raw.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').trim()
}

/** 拒绝下载内网/环回地址的图片链接（快速失败给出友好报错；逐跳 SSRF 防护由 safeFetch 统一执行） */
export function isPrivateHostUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true
    const h = u.hostname.toLowerCase()
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
    if (/^127\.|^10\.|^192\.168\.|^169\.254\.|^0\./.test(h)) return true
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
    // IPv6 字面量（WHATWG URL 保留方括号）：ULA / 链路本地 / IPv4 映射与兼容段 / 未指定 / 组播同样快拒，
    // 与 safeFetch 的 isDisallowedIpv6 口径对齐；公网 IPv6 仍放行
    if (h.startsWith('[') && h.endsWith(']')) {
      const ip = h.slice(1, -1).split('%')[0] ?? ''
      if (!ip) return true
      if (ip.startsWith('::')) return true // ::1 / :: / IPv4 映射 ::ffff: / 已废弃的 IPv4 兼容段 ::a.b.c.d（URL 会归一化为 ::xxxx:xxxx）
      if (/^f[cd]/i.test(ip)) return true
      if (/^fe[89ab]/i.test(ip)) return true
      if (/^ff/i.test(ip)) return true
      if (/^64:ff9b::/i.test(ip) || /^2002:/i.test(ip)) return true
    }
    return false
  } catch {
    return true
  }
}

/** 落盘一张图片并生成缩略图，返回相对路径与字节数 */
function saveImage(buf: Buffer, ext: string): { rel: string; abs: string; bytes: number } {
  const now = new Date()
  const monthDir = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  const rel = `images/${monthDir}/${randomUUID()}${ext}`
  const abs = resolveDataPath(rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  // 与 IMAGE_SAVE_DATAURL / 附件上传同口径：大图写一半遇 ENOSPC 或被杀会留下半张图 + 库记录，
  // 用原子写避免落半个文件。
  writeFileAtomicSync(abs, buf)

  // 缩略图：nativeImage 解码失败（如非标准格式）不阻塞，列表侧返回 null 兜底
  try {
    const img = nativeImage.createFromPath(abs)
    if (!img.isEmpty()) {
      const thumbAbs = resolveDataPath(thumbRelOf(rel))
      fs.mkdirSync(path.dirname(thumbAbs), { recursive: true })
      writeFileAtomicSync(thumbAbs, img.resize({ width: THUMB_WIDTH }).toJPEG(THUMB_QUALITY))
    }
  } catch {
    /* 缩略图失败不阻塞主流程 */
  }
  return { rel, abs, bytes: buf.length }
}

/** 历史超限时滚动删除最旧记录（连带删文件与缩略图） */
function pruneHistory(): void {
  const over = imageRepo.count() - IMAGE_HISTORY_LIMIT
  if (over <= 0) return
  for (const old of imageRepo.listOldest(over)) {
    imageRepo.delete(old.id)
    try {
      deleteQuiet(resolveDataPath(old.fileName))
      deleteQuiet(resolveDataPath(thumbRelOf(old.fileName)))
    } catch {
      /* 路径非法时只删记录 */
    }
  }
}

/** 中止/超时的统一结果口径：用户主动「停止」才标 aborted:true；
 *  300s 超时走专用文案，不能谎报成「已停止」（渲染端据此显示不同提示）。 */
export function imageAbortOutcome(
  controller: AbortController,
  signal: AbortSignal,
  timeoutMs: number = GENERATE_TIMEOUT_MS
): { ok: false; aborted?: boolean; error: string } | null {
  if (controller.signal.aborted) return { ok: false, aborted: true, error: '已停止' }
  if (signal.aborted) return { ok: false, error: `生成超时（${timeoutMs / 1000}s），已中止` }
  return null
}

/**
 * 发起一次图像生成。
 * 成功：落盘 + 写历史 + 返回记录；中止/超时/HTTP 错误：不写历史。
 */
export async function runImageGenerate(payload: ImageGeneratePayload): Promise<ImageResult> {
  // 与其它失败路径同口径：入参不合法也返回 { ok:false }，不向调用方抛异常
  const parsed = imageGenerateSchema.safeParse(payload)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
      .join('；')
    return { ok: false, error: `请求参数不合法${issues ? `：${issues}` : ''}` }
  }
  const data = parsed.data
  const started = Date.now()
  const controller = new AbortController()
  controllers.set(data.requestId, controller)
  let signal: AbortSignal | undefined

  try {
    // ---------- 参数校验 ----------
    const prompt = data.prompt.trim()
    if (!prompt) return { ok: false, error: '提示词不能为空' }
    if (prompt.length > MAX_PROMPT_CHARS) {
      return { ok: false, error: `提示词超过 ${MAX_PROMPT_CHARS} 字符上限` }
    }

    // 隐私数据不出机：图像生成本地无替代（Ollama 无生图能力），命中敏感内容时不能分流、
    // 只能阻断，绝不能把含密钥/证件号等敏感信息的 prompt 静默发到云端。开关读不到按关闭处理
    // （不打扰既有流程），同步读配置避免改变「适配器在 await 之前同步发起」的既有时序。
    // 与知识库云端 embedding 的拒绝口径一致。
    if (appConfigRepo.isRoutePrivacyLocalEnabled() && hasSensitiveContent(prompt)) {
      return {
        ok: false,
        error: '隐私模式已开启，提示词含敏感内容（密钥/证件号/手机号等），图像生成需要发送到云端，已阻止本次请求。请改写提示词或关闭「隐私数据不出机」开关后重试。'
      }
    }

    const model = data.model.trim()
    if (!model) return { ok: false, error: '请填写模型名称' }
    const size = data.size
    if (!(IMAGE_SIZES as readonly string[]).includes(size)) {
      return { ok: false, error: `不支持的尺寸: ${size}` }
    }
    // 已知模型按各自约束拦截；未知模型沿用全集，由服务商自行判定
    if (!isImageSizeSupportedByModel(model, size)) {
      return {
        ok: false,
        error: `模型 ${model} 不支持尺寸 ${size}，可用尺寸：${imageSizesForModel(model).join(' / ')}`
      }
    }

    // ---------- 服务商校验 + 调适配器 ----------
    // 先按当前记录校验启用状态：getAdapter 对已缓存实例直接返回，
    // 服务商被禁用后仍可能放行已缓存的适配器。
    let provider: ProviderRecord
    try {
      provider = providerManager.getRecord(data.providerId)
    } catch {
      return { ok: false, error: '服务商不存在' }
    }
    if (!provider.enabled) return { ok: false, error: `服务商已禁用: ${provider.name}` }
    const adapter = providerManager.getAdapter(data.providerId)
    if (!(adapter instanceof OpenAICompatibleAdapter)) {
      return { ok: false, error: '当前 Provider 类型不支持图像生成' }
    }
    // 用户中止与 300s 超时合并为一个信号
    signal = AbortSignal.any([controller.signal, AbortSignal.timeout(GENERATE_TIMEOUT_MS)])
    const result = await adapter.generateImages({ model, prompt, size, quality: data.quality, signal })

    // ---------- 取图：b64 直接解码；url 主进程下载（防渲染端跨域与链接失效） ----------
    let buf: Buffer
    let ext: string
    if (result.b64) {
      const b64 = stripB64DataUrl(result.b64)
      if (b64.length > (MAX_IMAGE_BYTES / 3) * 4 + 4) {
        return { ok: false, error: '图片超过 20MB 上限' }
      }
      buf = Buffer.from(b64, 'base64')
      if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
        return { ok: false, error: '图片超过 20MB 上限或数据无效' }
      }
      const sniffed = sniffImageExt(buf)
      if (!sniffed) return { ok: false, error: '图片数据不是有效格式（仅支持 PNG/JPEG/WebP/GIF）' }
      ext = sniffed
    } else if (result.url) {
      if (!/^https?:\/\//i.test(result.url) || isPrivateHostUrl(result.url)) {
        return { ok: false, error: '图片链接不被允许' }
      }
      // safeFetch：逐跳 SSRF 校验（重定向不绕过）、20MB 字节上限、响应外层中止信号
      const res = await safeFetch(result.url, {
        signal,
        timeoutMs: 60_000,
        maxBytes: MAX_IMAGE_BYTES
      })
      if (res.status < 200 || res.status >= 300) return { ok: false, error: `下载图片失败 HTTP ${res.status}` }
      const contentType = (res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase()
      buf = res.body
      // 以实际字节为准判定格式（兼容 octet-stream 等不规范的响应头，也拦截伪造 image/* 的非图片内容）
      const sniffed = sniffImageExt(buf)
      if (!sniffed) return { ok: false, error: `不支持的图片类型: ${contentType || '未知'}` }
      ext = sniffed
    } else {
      return { ok: false, error: '响应中没有图片数据' }
    }

    // ---------- 落盘 + 写历史（DB 写失败时回滚已写文件，不留孤儿） ----------
    // generateImages / safeFetch 是 await：用户可能在回包到达前点了「停止」，
    // 也可能等到 300s 超时。signal 只传给了 await，abort 不会让已 resolve 的 promise 抛错——
    // 这里必须复查，否则中止/超时后仍落盘并写历史。
    const aborted = signal ? imageAbortOutcome(controller, signal) : null
    if (aborted) return aborted
    const saved = saveImage(buf, ext)
    let record: ImageRecord
    try {
      record = imageRepo.add({
        prompt,
        model,
        providerId: data.providerId,
        providerName: provider.name,
        size,
        fileName: saved.rel,
        bytes: saved.bytes
      })
    } catch (dbErr) {
      deleteQuiet(saved.abs)
      deleteQuiet(resolveDataPath(thumbRelOf(saved.rel)))
      throw dbErr
    }
    pruneHistory()

    return { ok: true, record, durationMs: Date.now() - started }
  } catch (e) {
    const aborted = signal ? imageAbortOutcome(controller, signal) : null
    if (aborted) return aborted
    if (e instanceof Error && e.name === 'TimeoutError') {
      return { ok: false, error: `生成超时（${GENERATE_TIMEOUT_MS / 1000}s），已中止` }
    }
    return { ok: false, error: errMsg(e) }
  } finally {
    controllers.delete(data.requestId)
  }
}

/** 中止指定生成请求；无对应请求时静默忽略 */
export function abortImageGenerate(requestId: string): void {
  controllers.get(requestId)?.abort()
}

// ---------- 历史与文件操作（IPC 直接调用） ----------

/** 历史列表（附缩略图 dataUrl；缩略图缺失/解码失败为 null） */
export function listImages(): ImageListItem[] {
  return imageRepo.list().map((r) => {
    let thumbDataUrl: string | null = null
    try {
      const thumbAbs = resolveDataPath(thumbRelOf(r.fileName))
      if (fs.existsSync(thumbAbs)) {
        const buf = fs.readFileSync(thumbAbs)
        if (buf.length > 0) thumbDataUrl = `data:image/jpeg;base64,${buf.toString('base64')}`
      }
    } catch {
      /* 缩略图读取失败不阻塞列表 */
    }
    return { ...r, thumbDataUrl }
  })
}

/** 读取全图 dataUrl（预览用；≤20MB） */
export function getImageFile(id: string): { ok: boolean; dataUrl?: string; error?: string } {
  try {
    const rec = imageRepo.get(id)
    if (!rec) return { ok: false, error: '记录不存在' }
    const abs = resolveDataPath(rec.fileName)
    if (!fs.existsSync(abs)) return { ok: false, error: '图片文件已不存在' }
    // 先 stat 判大小再读：磁盘上被换成超大文件时，不再整份读进内存后才拒绝
    if (fs.statSync(abs).size > MAX_IMAGE_BYTES) return { ok: false, error: '图片超过 20MB 上限' }
    const buf = fs.readFileSync(abs)
    if (buf.length > MAX_IMAGE_BYTES) return { ok: false, error: '图片超过 20MB 上限' }
    const ext = path.extname(abs).toLowerCase()
    const mime =
      ext === '.png'
        ? 'image/png'
        : ext === '.jpg' || ext === '.jpeg'
          ? 'image/jpeg'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.gif'
              ? 'image/gif'
              : 'application/octet-stream'
    return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}` }
  } catch (e) {
    return { ok: false, error: errMsg(e) }
  }
}

/** 删除记录 + 图片文件 + 缩略图（文件缺失不报错） */
export function deleteImage(id: string): { ok: boolean; error?: string } {
  try {
    const rec = imageRepo.get(id)
    if (!rec) return { ok: false, error: '记录不存在' }
    imageRepo.delete(id)
    try {
      deleteQuiet(resolveDataPath(rec.fileName))
      deleteQuiet(resolveDataPath(thumbRelOf(rec.fileName)))
    } catch {
      /* 路径非法时只删记录 */
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: errMsg(e) }
  }
}

/** 另存为：弹系统保存对话框，把图片复制到用户选择的位置 */
export async function saveImageAs(
  win: Electron.BrowserWindow,
  id: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const rec = imageRepo.get(id)
    if (!rec) return { ok: false, error: '记录不存在' }
    const abs = resolveDataPath(rec.fileName)
    if (!fs.existsSync(abs)) return { ok: false, error: '图片文件已不存在' }
    const ext = path.extname(abs).toLowerCase()
    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    const extLabel = SAVE_AS_EXT_LABELS[ext]
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `pocketai-${stamp}${ext || '.png'}`,
      ...(extLabel ? { filters: [{ name: extLabel, extensions: [ext.slice(1)] }] } : {})
    })
    if (canceled || !filePath) return { ok: true } // 用户取消不算错误
    fs.copyFileSync(abs, filePath)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: errMsg(e) }
  }
}

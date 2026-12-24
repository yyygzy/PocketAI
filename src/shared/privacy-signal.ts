// 路线④深化：隐私敏感内容识别（纯函数，无 IO）
// 仅用于「隐私数据不出机」自动路由的保守判定：命中任一类信号即视为敏感，未命中不代表一定安全。
// 注意：只返回信号类别，不返回/记录命中原文，避免敏感内容进日志。

export type PrivacySignalKind =
  | 'private_key'
  | 'api_key'
  | 'credential'
  | 'id_card'
  | 'bank_card'
  | 'phone'
  | 'keyword'

export interface PrivacySignal {
  kind: PrivacySignalKind
  /** 中文短标签，用于路由理由与日志（不含原文） */
  label: string
}

const LABELS: Record<PrivacySignalKind, string> = {
  private_key: '私钥',
  api_key: 'API 密钥',
  credential: '凭据/口令',
  id_card: '身份证号',
  bank_card: '银行卡号',
  phone: '手机号',
  keyword: '隐私关键词'
}

const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/
const API_KEY_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/
const CREDENTIAL_RE =
  /(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|密码|口令)\s*[:=：]\s*\S{6,}/i
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._-]{16,}/
// 18 位居民身份证：地区码 + 合法出生日期形状 + 顺序码 + 校验位（不校验末位算法，降低漏报）
const ID_CARD_RE = /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/
const KEYWORD_RE =
  /(?:身份证|护照号?|银行卡号?|社保卡|医保卡|病历|诊断证明|家庭住址|住址|薪资|工资条|劳动合同|保密协议|商业机密|机密文件|个人隐私|隐私数据)/i
const KEYWORD_EN_RE =
  /\b(?:confidential|social security number|credit card number|passport number|home address|medical record)\b/i

/** Luhn 校验，过滤掉普通长数字（订单号/时间戳）减少误报 */
function luhnValid(digits: string): boolean {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48
    if (double) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
    double = !double
  }
  return sum % 10 === 0
}

function hasBankCard(input: string): boolean {
  // 连续 16–19 位数字（允许空格/短横分隔），命中后过 Luhn
  const re = /(?<!\d)(?:\d[ -]?){15,18}\d(?!\d)/g
  for (const m of input.matchAll(re)) {
    const digits = m[0].replace(/[^\d]/g, '')
    if (digits.length >= 16 && digits.length <= 19 && luhnValid(digits)) return true
  }
  return false
}

/** 识别输入中的隐私敏感信号；未命中返回 null */
export function detectPrivacySignal(input: string | null | undefined): PrivacySignal | null {
  if (!input) return null
  const hit = (kind: PrivacySignalKind): PrivacySignal => ({ kind, label: LABELS[kind] })
  if (PRIVATE_KEY_RE.test(input)) return hit('private_key')
  if (API_KEY_RE.test(input)) return hit('api_key')
  if (BEARER_RE.test(input) || CREDENTIAL_RE.test(input)) return hit('credential')
  if (ID_CARD_RE.test(input)) return hit('id_card')
  if (hasBankCard(input)) return hit('bank_card')
  if (PHONE_RE.test(input)) return hit('phone')
  if (KEYWORD_RE.test(input) || KEYWORD_EN_RE.test(input)) return hit('keyword')
  return null
}

export function hasSensitiveContent(input: string | null | undefined): boolean {
  return detectPrivacySignal(input) !== null
}

/** 隐私扫描只认这几个字段，避免把 ChatAttachment 全类型拖进来 */
export interface PrivacyScanAttachment {
  type?: string
  data?: string
}

/** 扫描上限：附件可能很大，正则只在前 10 万字符里跑，避免拖慢路由这一步 */
export const MAX_PRIVACY_SCAN_CHARS = 100_000

/**
 * 路线④深化：拼出「本轮隐私扫描文本」——用户输入 + 文本型附件正文。
 * 图片 base64 与知识库引用不扫：前者字符集容易撞手机号/卡号正则造成误报，后者正文不在本轮载荷里。
 */
export function buildPrivacyScanText(
  userInput: string | null | undefined,
  attachments?: PrivacyScanAttachment[] | null
): string {
  let text = userInput ?? ''
  for (const a of attachments ?? []) {
    if (!a || a.type !== 'text' || typeof a.data !== 'string' || !a.data) continue
    if (text.length >= MAX_PRIVACY_SCAN_CHARS) break
    // 只拼还装得下的部分：直接 text += a.data 再整体 slice 会先把超大附件整份复制进内存
    const room = MAX_PRIVACY_SCAN_CHARS - text.length - 1
    text += '\n' + a.data.slice(0, Math.max(0, room))
  }
  return text.slice(0, MAX_PRIVACY_SCAN_CHARS)
}

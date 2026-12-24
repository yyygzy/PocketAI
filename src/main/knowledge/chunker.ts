// 文本分块：按字符大小 + 重叠切分，尽量在段落/句子边界断开
// v1 用字符估算（中文 1 字≈1 token，英文 4 字符≈1 token，综合够用）
// 后续可换 tiktoken 精确分词
import { BUILTIN_EMBED_MAX_TOKENS, BUILTIN_EMBED_PROVIDER_ID } from '../../shared/types'

export interface ChunkResult {
  content: string
  sequence: number
}

/** 切点是否落在代理对中间（前一个码元是高代理、后一个是低代理） */
function isMidSurrogatePair(s: string, i: number): boolean {
  if (i <= 0 || i >= s.length) return false
  const hi = s.charCodeAt(i - 1)
  const lo = s.charCodeAt(i)
  return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff
}

export function chunkText(
  text: string,
  opts: { chunkSize: number; chunkOverlap: number }
): ChunkResult[] {
  const { chunkSize, chunkOverlap } = opts
  const normalized = text
    .replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  if (!normalized) return []
  if (normalized.length <= chunkSize) {
    return [{ content: normalized, sequence: 0 }]
  }

  const chunks: ChunkResult[] = []
  let pos = 0
  let seq = 0
  const half = Math.floor(chunkSize * 0.5)

  while (pos < normalized.length) {
    let end = pos + chunkSize
    if (end >= normalized.length) {
      const tail = normalized.slice(pos).trim()
      if (tail) chunks.push({ content: tail, sequence: seq++ })
      break
    }
    // 块尾落在代理对中间时把低代理一并并入本块（多 1 个码元），不产出孤立代理项
    if (isMidSurrogatePair(normalized, end)) end += 1

    const slice = normalized.slice(pos, end)
    // 优先在段落边界断开，其次句子，再次换行/空格
    let breakAt = findLast(slice, '\n\n', half)
    if (breakAt < 0) breakAt = findLast(slice, '。', half)
    if (breakAt < 0) breakAt = findLast(slice, '. ', half)
    if (breakAt < 0) breakAt = findLast(slice, '\n', half)
    if (breakAt < 0) breakAt = findLast(slice, ' ', half)
    if (breakAt < 0) breakAt = slice.length

    const content = slice.slice(0, breakAt).trim()
    if (content) chunks.push({ content, sequence: seq++ })

    // 带重叠推进
    const advance = Math.max(breakAt - chunkOverlap, 1)
    let next = pos + advance
    // 重叠回退点落在代理对中间时也要让开：能退就退到高代理（整对进下一块），退不了就跳过低代理
    if (next < normalized.length && isMidSurrogatePair(normalized, next)) {
      next = next - 1 > pos ? next - 1 : next + 1
    }
    pos = next
  }

  return chunks
}

/** 从 slice 中找目标子串的最后一个出现位置，要求至少在 minPos 之后 */
export function findLast(slice: string, token: string, minPos: number): number {
  let idx = slice.lastIndexOf(token)
  while (idx !== -1 && idx < minPos) {
    // lastIndexOf 的 fromIndex=-1 会被钳回 0：idx=0 时重复返回 0 导致死循环
    if (idx === 0) return -1
    idx = slice.lastIndexOf(token, idx - 1)
  }
  // 返回 token 结束位置
  return idx === -1 ? -1 : idx + token.length
}

// ---------- Markdown 结构感知分块 ----------

interface MdSection {
  /** 从根到当前节的标题链（含 # 前缀，如 ['# 概述', '## 安装']） */
  headingChain: string[]
  /** 该节正文（不含标题行） */
  content: string
}

/** 按 Markdown 标题层级切分成节；代码块内的 # 不当作标题 */
function splitByHeadings(text: string): MdSection[] {
  const lines = text.split('\n')
  const sections: MdSection[] = []
  let inCodeBlock = false
  let currentChain: string[] = []
  let currentLines: string[] = []

  const flush = () => {
    const content = currentLines.join('\n').trim()
    if (content) {
      sections.push({ headingChain: [...currentChain], content })
    }
    currentLines = []
  }

  for (const line of lines) {
    // 代码块切换（``` 开头）
    if (/^```/.test(line)) {
      inCodeBlock = !inCodeBlock
      currentLines.push(line)
      continue
    }
    if (inCodeBlock) {
      currentLines.push(line)
      continue
    }
    const headingMatch = line.match(/^(#{1,6})\s+\S/)
    if (headingMatch) {
      flush()
      const level = headingMatch[1]!.length
      // 截断链到 level-1 级，再压入当前标题
      currentChain = currentChain.slice(0, level - 1)
      currentChain.push(line)
    } else {
      currentLines.push(line)
    }
  }
  flush()
  return sections
}

/** 构造标题链前缀，超长时从链尾保留最近几级 */
function buildHeadingPrefix(chain: string[], maxLen: number): string {
  if (chain.length === 0) return ''
  let prefix = chain.join(' > ')
  if (prefix.length > maxLen) {
    const kept: string[] = []
    let len = 0
    for (let i = chain.length - 1; i >= 0; i--) {
      const add = chain[i]!.length + (kept.length > 0 ? 3 : 0) // 3 = ' > '
      if (len + add > maxLen && kept.length > 0) break
      kept.unshift(chain[i]!)
      len += add
    }
    prefix = kept.join(' > ')
  }
  return prefix + '\n'
}

/** 行式表格文本判定：多数非空行形如「列名: 值 | 列名: 值」 */
function isTableRows(content: string): boolean {
  const lines = content.split('\n').map((l) => l.trim()).filter(Boolean)
  if (lines.length < 2) return false
  const tableLines = lines.filter((l) => l.includes(': ') && l.includes(' | '))
  return tableLines.length >= Math.ceil(lines.length * 0.6)
}

/**
 * 表格行分块：每次累加整行，超预算时整行断开；重叠也按整行回退，
 * 保证「列名: 值」关系不被切断。单行超预算时独占一块（宁可超长也不切列值）。
 */
export function chunkTableLines(
  content: string,
  opts: { chunkSize: number; chunkOverlap: number }
): ChunkResult[] {
  const { chunkSize, chunkOverlap } = opts
  const lines = content.split('\n').map((l) => l.trim()).filter(Boolean)
  if (lines.length === 0) return []

  // 防止 overlap 接近 chunkSize 时几乎整块重复
  const maxOverlap = Math.min(chunkOverlap, Math.floor(chunkSize / 2))
  const chunks: ChunkResult[] = []
  let current: string[] = []
  let length = 0

  const flush = () => {
    if (current.length > 0) chunks.push({ content: current.join('\n'), sequence: chunks.length })
  }

  for (const line of lines) {
    const add = current.length === 0 ? line.length : line.length + 1
    if (current.length > 0 && length + add > chunkSize) {
      flush()
      const overlap: string[] = []
      let overlapLen = 0
      for (let i = current.length - 1; i >= 0; i--) {
        const l = current[i]!
        const cost = l.length + (overlap.length > 0 ? 1 : 0)
        if (overlapLen + cost > maxOverlap) break
        overlap.unshift(l)
        overlapLen += cost
      }
      current = overlap
      length = current.join('\n').length
    }
    current.push(line)
    length += current.length === 1 ? line.length : line.length + 1
  }
  flush()
  return chunks
}

/**
 * Markdown 结构感知分块：
 * 1. 按标题层级（# ~ ######）切节，跳过代码块内的 #
 * 2. 每个 chunk 带上标题链前缀（如「# 概述 > ## 安装」），让 embedding 含上下文
 * 3. 节内正文超过预算时，回退到字符级切分（chunkText），每个子 chunk 仍带前缀
 * 对纯文本（无标题）退化为等同 chunkText 的行为。
 */
export function chunkMarkdown(
  text: string,
  opts: { chunkSize: number; chunkOverlap: number }
): ChunkResult[] {
  const { chunkSize, chunkOverlap } = opts
  const normalized = text
    .replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  if (!normalized) return []

  const sections = splitByHeadings(normalized)
  const chunks: ChunkResult[] = []
  let seq = 0
  const maxPrefixLen = Math.floor(chunkSize * 0.5)

  for (const section of sections) {
    const prefix = buildHeadingPrefix(section.headingChain, maxPrefixLen)
    const prefixLen = prefix.length
    // 正文预算：扣除前缀后至少保留 30%，防止前缀占满
    const budget = Math.max(chunkSize - prefixLen, Math.floor(chunkSize * 0.3))

    if (section.content.length <= budget) {
      const content = (prefix + section.content).trim()
      if (content) chunks.push({ content, sequence: seq++ })
    } else {
      // 行式表格（CSV/XLSX 解析产物）按整行切，避免把「列名: 值」切断；其余仍走原字符窗口
      const sub = isTableRows(section.content)
        ? chunkTableLines(section.content, { chunkSize: budget, chunkOverlap })
        : chunkText(section.content, { chunkSize: budget, chunkOverlap })
      for (const s of sub) {
        const content = (prefix + s.content).trim()
        if (content) chunks.push({ content, sequence: seq++ })
      }
    }
  }

  return chunks
}

// ---------- Embedding token 预算 ----------

/** 特殊 token（[CLS]/[SEP]）预留：预算要从模型上限里先扣掉这两个 */
export const EMBED_SPECIAL_TOKENS = 2

/** CJK 汉字/假名/谚文与全角标点：一个字基本就是一个 token */
function isCjkCode(code: number): boolean {
  return (
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  )
}

function isLatinWordCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0xc0 && code <= 0x24f)
  )
}

/**
 * 估算文本消耗的 token 数（不含 [CLS]/[SEP]）。
 * 口径刻意**偏保守**：CJK 1 字≈1 token、拉丁/数字 2 字符≈1 token、其余符号 1 个≈1 token，
 * 只为「别超模型上限被截断」服务，不追求与具体分词器逐 token 对齐。
 * 由构造可知 estimateTokens(text) ≤ text.length。
 */
export function estimateTokens(text: string): number {
  let tokens = 0
  let latin = 0
  const flushLatin = (): void => {
    if (latin > 0) {
      tokens += Math.ceil(latin / 2)
      latin = 0
    }
  }
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (isCjkCode(code)) {
      flushLatin()
      tokens += 1
    } else if (isLatinWordCode(code)) {
      latin += 1
    } else if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') {
      // 空白多被并入相邻词，不单独计 token
      flushLatin()
    } else {
      flushLatin()
      tokens += 1
    }
  }
  flushLatin()
  return tokens
}

/** 按「至多 maxChars 个字符」切片，并在后半段优先找段落/句子/空白边界断开 */
function splitToCharBudget(content: string, maxChars: number): string[] {
  const parts: string[] = []
  let pos = 0
  while (pos < content.length) {
    let end = Math.min(pos + maxChars, content.length)
    if (end >= content.length) {
      const tail = content.slice(pos).trim()
      if (tail) parts.push(tail)
      break
    }
    // 切点落在代理对中间时并入低代理（多 1 个码元），避免孤立代理项
    if (isMidSurrogatePair(content, end)) end += 1
    const slice = content.slice(pos, end)
    const half = Math.floor(slice.length * 0.5)
    let breakAt = findLast(slice, '\n\n', half)
    if (breakAt < 0) breakAt = findLast(slice, '。', half)
    if (breakAt < 0) breakAt = findLast(slice, '. ', half)
    if (breakAt < 0) breakAt = findLast(slice, '\n', half)
    if (breakAt < 0) breakAt = findLast(slice, ' ', half)
    if (breakAt < 0) breakAt = slice.length
    const piece = slice.slice(0, breakAt).trim()
    if (piece) parts.push(piece)
    pos += Math.max(breakAt, 1)
  }
  return parts
}

/**
 * 把超 token 预算的分块继续切开，保证每一块 estimateTokens ≤ maxTokens。
 *
 * 为什么必须有这一步：本地推理管线固定 `truncation: true`，超预算的尾部会被**静默截掉**，
 * 而 chunkSize 是字符口径（默认 800），中文下 1 字≈1 token，远超 bge-small-zh 的 512。
 * 不变量：estimateTokens ≤ 字符数 ⇒ 按「至多 maxTokens 个字符」切片即可保证不超预算；
 * 只有真正超预算的块才被切，英文块不会因此无故变碎。
 */
export function enforceTokenBudget(chunks: ChunkResult[], maxTokens: number): ChunkResult[] {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return chunks
  const out: ChunkResult[] = []
  for (const c of chunks) {
    const pieces = estimateTokens(c.content) <= maxTokens ? [c.content] : splitToCharBudget(c.content, maxTokens)
    for (const content of pieces) out.push({ content, sequence: out.length })
  }
  return out
}

/**
 * 该 embedding 模型可吃的输入 token 上限；未知模型返回 null（不在本地设限，交给服务端）。
 * 内置 bge-small-zh-v1.5 是本地推理，max_position_embeddings=512，超出的部分直接丢。
 */
export function embeddingTokenLimit(providerId: string | null, _model: string | null): number | null {
  return providerId === BUILTIN_EMBED_PROVIDER_ID ? BUILTIN_EMBED_MAX_TOKENS : null
}

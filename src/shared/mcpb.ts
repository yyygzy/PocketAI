// .mcpb（MCP Bundle，原 Anthropic DXT）manifest 校验 + 变量替换 + 草稿构建（U-06 批次①）。
//
// 纯函数、无 Node 依赖（shared 供渲染层与主进程共用）。格式要点（spec v0.4）：
//  - manifest.json 是包内唯一必需文件；真正决定启动的是 server.mcp_config（command/args/env），
//    entry_point 只是信息性字段；
//  - 变量替换只发生在 args/env（command 也做替换——官方示例允许 command 用 ${__dirname}）：
//    ${__dirname} / ${user_config.KEY} / ${HOME} / ${DESKTOP} / ${DOCUMENTS} / ${DOWNLOADS} /
//    ${pathSeparator}（${/} 等价）；
//  - manifest 里没有 mcpServers / format 字段；版本字段是 manifest_version（旧 dxt_version 已废弃）；
//  - server.type 只支持 node/python/binary（uv 是 v0.4 新增，本机没有 uv 运行时，明确拒装）；
//  - tools/prompts 是作者自申报的展示清单，运行时不强制——UI 必须按「自报」口径呈现。
//
// 安全口径（fail-closed）：
//  - manifest 校验按上限拒绝（字段长度/数量），schema additionalProperties:false 的口径
//    在必填字段上从严、未知字段忽略（宽松读取，防第三方包带扩展键直接装不上）；
//  - 替换后的 command 只允许两种形态：裸命令名（经 PATH，与 JSON 导入同口径）或
//    解包目录内的路径（resolve 后必须落在 bundleDir 内，防 ${__dirname} 之外的越界）；
//  - env 键过 isDangerousMcpEnvKey（与 zod 落库校验同一把尺）。
import type { McpImportDraft } from './mcp-import'
import { inferMcpRuntime } from './mcp-import'
import { isDangerousMcpEnvKey } from './mcp-env-policy'

/** 接受的 manifest 版本（dxt_version 是旧名，schema 标 deprecated 但仍接受） */
const ACCEPTED_MANIFEST_VERSIONS = new Set(['0.1', '0.2', '0.3', '0.4'])

export interface McpbUserConfigField {
  type: 'string' | 'number' | 'boolean' | 'directory' | 'file'
  title: string
  description: string
  default?: string | number | boolean | string[]
  required?: boolean
  sensitive?: boolean
  multiple?: boolean
  min?: number
  max?: number
}

export interface McpbManifest {
  /** 规范版本（0.1–0.4；旧 dxt_version 归一到这里） */
  manifestVersion: string
  name: string
  displayName: string
  version: string
  description: string
  longDescription: string | null
  author: { name: string; email?: string; url?: string }
  server: {
    type: 'node' | 'python' | 'binary'
    entryPoint: string
    mcpConfig: {
      command: string
      args: string[]
      env: Record<string, string>
      platformOverrides?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }>
    }
  }
  userConfig: Record<string, McpbUserConfigField>
  /** 作者自申报的工具/提示词清单（仅展示用，运行时不强制） */
  tools: Array<{ name: string; description: string | null }>
  prompts: Array<{ name: string; description: string | null }>
  compatibility: { platforms: string[] | null; runtimes: { node?: string; python?: string } | null }
}

/** manifest 必填字段缺失/类型不对的整包拒绝 */
export function validateMcpbManifest(raw: unknown): { manifest?: McpbManifest; error?: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { error: 'manifest.json 必须是 JSON 对象' }
  }
  const o = raw as Record<string, unknown>

  // 版本：manifest_version 优先，旧 dxt_version 兜底
  const versionRaw =
    (typeof o.manifest_version === 'string' && o.manifest_version) ||
    (typeof o.dxt_version === 'string' && o.dxt_version) ||
    ''
  if (!ACCEPTED_MANIFEST_VERSIONS.has(versionRaw)) {
    return { error: `不支持的 manifest 版本: ${versionRaw || '（缺失）'}` }
  }

  const name = typeof o.name === 'string' ? o.name.trim() : ''
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) {
    return { error: 'manifest.name 非法（需 1..64 位小写字母/数字/._- 且以字母或数字开头）' }
  }
  const version = typeof o.version === 'string' ? o.version.trim() : ''
  if (!version || version.length > 64) {
    return { error: 'manifest.version 缺失或超长' }
  }
  const description = typeof o.description === 'string' ? o.description.trim() : ''
  if (!description) return { error: 'manifest.description 缺失' }
  if (description.length > 512) {
    return { error: 'manifest.description 超长' }
  }
  const longDescription =
    typeof o.long_description === 'string' && o.long_description.trim()
      ? o.long_description.slice(0, 20000)
      : null

  // author：name 必填
  const authorRaw = o.author
  if (typeof authorRaw !== 'object' || authorRaw === null || Array.isArray(authorRaw)) {
    return { error: 'manifest.author 必须是对象' }
  }
  const authorObj = authorRaw as Record<string, unknown>
  const authorName = typeof authorObj.name === 'string' ? authorObj.name.trim() : ''
  if (!authorName || authorName.length > 128) return { error: 'manifest.author.name 缺失或超长' }
  const author: McpbManifest['author'] = { name: authorName }
  if (typeof authorObj.email === 'string' && authorObj.email.length <= 254) author.email = authorObj.email
  if (typeof authorObj.url === 'string' && authorObj.url.length <= 2048) author.url = authorObj.url

  // server：type + mcp_config.command 必需
  const serverRaw = o.server
  if (typeof serverRaw !== 'object' || serverRaw === null || Array.isArray(serverRaw)) {
    return { error: 'manifest.server 必须是对象' }
  }
  const serverObj = serverRaw as Record<string, unknown>
  const serverType = typeof serverObj.type === 'string' ? serverObj.type.toLowerCase() : ''
  if (serverType === 'uv') {
    return { error: '暂不支持 uv 类型的 .mcpb（本机没有 uv 运行时）' }
  }
  if (serverType !== 'node' && serverType !== 'python' && serverType !== 'binary') {
    return { error: `manifest.server.type 非法: ${serverType || '（缺失）'}` }
  }
  const entryPoint =
    typeof serverObj.entry_point === 'string' && serverObj.entry_point.length <= 512
      ? serverObj.entry_point
      : ''
  if (!entryPoint) return { error: 'manifest.server.entry_point 缺失' }

  const cfgRaw = serverObj.mcp_config
  if (typeof cfgRaw !== 'object' || cfgRaw === null || Array.isArray(cfgRaw)) {
    return { error: 'manifest.server.mcp_config 必须是对象' }
  }
  const cfg = cfgRaw as Record<string, unknown>
  const command = typeof cfg.command === 'string' ? cfg.command.trim() : ''
  if (!command || command.length > 1024) {
    return { error: 'manifest.server.mcp_config.command 缺失或超长' }
  }
  let args: string[] = []
  if (cfg.args !== undefined) {
    if (!Array.isArray(cfg.args)) return { error: 'mcp_config.args 必须是数组' }
    if (cfg.args.length > 256) return { error: 'mcp_config.args 数量超过 256 上限' }
    args = cfg.args.map((a) => {
      if (typeof a !== 'string') throw new Error('mcp_config.args 必须全是字符串')
      if (a.length > 4096) throw new Error('mcp_config.args 单项超过 4096 字符上限')
      return a
    })
  }
  let env: Record<string, string> = {}
  if (cfg.env !== undefined) {
    const e = coerceStringRecord(cfg.env, 'mcp_config.env', 64, 4096)
    if (typeof e === 'string') return { error: e }
    env = e
  }
  let platformOverrides: McpbManifest['server']['mcpConfig']['platformOverrides']
  if (cfg.platform_overrides !== undefined) {
    const po = cfg.platform_overrides
    if (typeof po !== 'object' || po === null || Array.isArray(po)) {
      return { error: 'mcp_config.platform_overrides 必须是对象' }
    }
    platformOverrides = {}
    for (const [plat, ovRaw] of Object.entries(po as Record<string, unknown>)) {
      if (!['win32', 'darwin', 'linux'].includes(plat)) continue
      if (typeof ovRaw !== 'object' || ovRaw === null || Array.isArray(ovRaw)) {
        return { error: `platform_overrides.${plat} 必须是对象` }
      }
      const ov = ovRaw as Record<string, unknown>
      const entry: NonNullable<McpbManifest['server']['mcpConfig']['platformOverrides']>[string] = {}
      if (ov.command !== undefined) {
        if (typeof ov.command !== 'string' || !ov.command.trim() || ov.command.length > 1024) {
          return { error: `platform_overrides.${plat}.command 非法` }
        }
        entry.command = ov.command.trim()
      }
      if (ov.args !== undefined) {
        if (!Array.isArray(ov.args)) return { error: `platform_overrides.${plat}.args 必须是数组` }
        if (ov.args.length > 256) return { error: `platform_overrides.${plat}.args 数量超上限` }
        try {
          entry.args = ov.args.map((a) => {
            if (typeof a !== 'string') throw new Error(`platform_overrides.${plat}.args 必须全是字符串`)
            if (a.length > 4096) throw new Error(`platform_overrides.${plat}.args 单项超长`)
            return a
          })
        } catch (e) {
          return { error: (e as Error).message }
        }
      }
      if (ov.env !== undefined) {
        const e = coerceStringRecord(ov.env, `platform_overrides.${plat}.env`, 64, 4096)
        if (typeof e === 'string') return { error: e }
        entry.env = e
      }
      platformOverrides[plat] = entry
    }
  }

  // user_config：键名/字段类型/文案上限；无原型对象避免键名 __proto__ 触发 setter 丢失声明
  const userConfig: Record<string, McpbUserConfigField> = Object.create(null)
  if (o.user_config !== undefined) {
    const uc = o.user_config
    if (typeof uc !== 'object' || uc === null || Array.isArray(uc)) {
      return { error: 'manifest.user_config 必须是对象' }
    }
    const entries = Object.entries(uc as Record<string, unknown>)
    if (entries.length > 64) return { error: 'user_config 字段数量超过 64 上限' }
    for (const [key, fRaw] of entries) {
      if (!/^[A-Za-z0-9_]{1,64}$/.test(key)) {
        return { error: `user_config 键名非法: ${key}` }
      }
      if (typeof fRaw !== 'object' || fRaw === null || Array.isArray(fRaw)) {
        return { error: `user_config.${key} 必须是对象` }
      }
      const f = fRaw as Record<string, unknown>
      const type = typeof f.type === 'string' ? f.type : ''
      if (!['string', 'number', 'boolean', 'directory', 'file'].includes(type)) {
        return { error: `user_config.${key}.type 非法: ${type}` }
      }
      const title = typeof f.title === 'string' ? f.title.slice(0, 200) : ''
      const desc = typeof f.description === 'string' ? f.description.slice(0, 1000) : ''
      if (!title || !desc) return { error: `user_config.${key} 缺少 title/description` }
      const field: McpbUserConfigField = {
        type: type as McpbUserConfigField['type'],
        title,
        description: desc
      }
      if (f.default !== undefined && isScalarOrStringArray(f.default)) field.default = f.default
      if (f.required === true) field.required = true
      if (f.sensitive === true) field.sensitive = true
      if (f.multiple === true) field.multiple = true
      if (typeof f.min === 'number') field.min = f.min
      if (typeof f.max === 'number') field.max = f.max
      userConfig[key] = field
    }
  }

  // tools / prompts 自申报清单（仅展示）
  const tools: McpbManifest['tools'] = []
  if (o.tools !== undefined) {
    if (!Array.isArray(o.tools) || o.tools.length > 256) return { error: 'manifest.tools 非法或数量超上限' }
    for (const t of o.tools) {
      if (typeof t !== 'object' || t === null || Array.isArray(t)) return { error: 'manifest.tools 条目必须是对象' }
      const tt = t as Record<string, unknown>
      const tn = typeof tt.name === 'string' ? tt.name.slice(0, 128) : ''
      if (!tn) return { error: 'manifest.tools 条目缺少 name' }
      tools.push({
        name: tn,
        description: typeof tt.description === 'string' ? tt.description.slice(0, 1000) : null
      })
    }
  }
  const prompts: McpbManifest['prompts'] = []
  if (o.prompts !== undefined) {
    if (!Array.isArray(o.prompts) || o.prompts.length > 256) return { error: 'manifest.prompts 非法或数量超上限' }
    for (const p of o.prompts) {
      if (typeof p !== 'object' || p === null || Array.isArray(p)) return { error: 'manifest.prompts 条目必须是对象' }
      const pp = p as Record<string, unknown>
      const pn = typeof pp.name === 'string' ? pp.name.slice(0, 128) : ''
      if (!pn) return { error: 'manifest.prompts 条目缺少 name' }
      prompts.push({
        name: pn,
        description: typeof pp.description === 'string' ? pp.description.slice(0, 1000) : null
      })
    }
  }

  // compatibility：platforms 白名单 + runtimes 原样保留（版本对账由安装期做）
  let compatibility: McpbManifest['compatibility'] = { platforms: null, runtimes: null }
  if (o.compatibility !== undefined) {
    const cRaw = o.compatibility
    if (typeof cRaw !== 'object' || cRaw === null || Array.isArray(cRaw)) {
      return { error: 'manifest.compatibility 必须是对象' }
    }
    const c = cRaw as Record<string, unknown>
    let platforms: string[] | null = null
    if (c.platforms !== undefined) {
      if (!Array.isArray(c.platforms)) return { error: 'compatibility.platforms 必须是数组' }
      const listed = c.platforms.filter((p): p is string => typeof p === 'string')
      if (listed.some((p) => !['win32', 'darwin', 'linux'].includes(p))) {
        return { error: 'compatibility.platforms 含不认识的平台' }
      }
      platforms = listed
    }
    let runtimes: { node?: string; python?: string } | null = null
    if (c.runtimes !== undefined && typeof c.runtimes === 'object' && c.runtimes !== null) {
      const r = c.runtimes as Record<string, unknown>
      runtimes = {}
      if (typeof r.node === 'string') runtimes.node = r.node.slice(0, 64)
      if (typeof r.python === 'string') runtimes.python = r.python.slice(0, 64)
    }
    compatibility = { platforms, runtimes }
  }

  return {
    manifest: {
      manifestVersion: versionRaw,
      name,
      displayName:
        typeof o.display_name === 'string' && o.display_name.trim()
          ? o.display_name.trim().slice(0, 128)
          : name,
      version,
      description: description.slice(0, 200),
      longDescription,
      author,
      server: {
        type: serverType as McpbManifest['server']['type'],
        entryPoint,
        mcpConfig: { command, args, env, ...(platformOverrides ? { platformOverrides } : {}) }
      },
      userConfig,
      tools,
      prompts,
      compatibility
    }
  }
}

function isScalarOrStringArray(v: unknown): v is string | number | boolean | string[] {
  return (
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ||
    (Array.isArray(v) && v.every((x) => typeof x === 'string'))
  )
}

/** 任意 JSON 值 → Record<string,string>；违规返回错误文案 */
function coerceStringRecord(
  raw: unknown,
  label: string,
  maxKeys: number,
  maxValueLen: number
): Record<string, string> | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return `${label} 必须是 JSON 对象`
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > maxKeys) return `${label} 数量超过 ${maxKeys} 上限`
  const out: Record<string, string> = {}
  for (const [k, v] of entries) {
    if (typeof v !== 'string') return `${label}.${k} 必须是字符串`
    if (v.length > maxValueLen) return `${label}.${k} 超过 ${maxValueLen} 字符上限`
    out[k] = v
  }
  return out
}

/** 变量替换上下文：bundleDir 由安装层定，用户目录/平台由调用方注入（shared 不碰 Node/Electron） */
export interface McpbSubstitutionContext {
  bundleDir: string
  /** 安装表单收集的值（已经过 validateMcpbUserConfigValues 归一） */
  userConfig: Record<string, string | number | boolean | string[]>
  /** 平台目录（主进程解析 os.homedir() 等后传入；shared 不碰 Node） */
  home: string
  desktop: string
  documents: string
  downloads: string
  /** 当前平台（'win32' | 'darwin' | 'linux'），由调用方注入 */
  platform: string
}

function pathSepOf(platform: string): string {
  return platform === 'win32' ? '\\' : '/'
}

/** 单字符串变量替换；未知 ${...} 引用一律抛错（fail-closed，不静默留壳） */
export function substituteMcpbString(value: string, ctx: McpbSubstitutionContext): string {
  return value.replace(/\$\{([^}]+)\}/g, (whole, keyRaw: string) => {
    const key = keyRaw.trim()
    if (key === '__dirname') {
      // 按当前平台归一分隔符（manifest 可能是作者在另一平台写的；spawn 用原样字符串）
      return ctx.bundleDir.replace(/[\\/]/g, pathSepOf(ctx.platform))
    }
    if (key === 'user_config' || key.startsWith('user_config.')) {
      const fieldKey = key === 'user_config' ? '' : key.slice('user_config.'.length)
      // 只认自有键：in / 直接索引会命中原型链（toString/constructor 等）被替换成函数源码
      if (!fieldKey || !Object.prototype.hasOwnProperty.call(ctx.userConfig, fieldKey)) {
        throw new Error(`manifest 引用了未填写的配置项: ${whole}`)
      }
      return String(ctx.userConfig[fieldKey]!)
    }
    if (key === 'HOME') return ctx.home
    if (key === 'DESKTOP') return ctx.desktop
    if (key === 'DOCUMENTS') return ctx.documents
    if (key === 'DOWNLOADS') return ctx.downloads
    if (key === 'pathSeparator' || key === '/') return pathSepOf(ctx.platform)
    throw new Error(`manifest 使用了不认识的变量: ${whole}`)
  })
}

/** args 替换；值是数组的 multiple 配置项在「整参引用」时展开成多个参数 */
export function substituteMcpbArgs(args: readonly string[], ctx: McpbSubstitutionContext): string[] {
  const out: string[] = []
  for (const raw of args) {
    const exact = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/.exec(raw.trim())
    if (exact) {
      const fieldKey = exact[1]!
      const v = Object.prototype.hasOwnProperty.call(ctx.userConfig, fieldKey)
        ? ctx.userConfig[fieldKey]
        : undefined
      if (v === undefined) throw new Error(`manifest 引用了未填写的配置项: ${raw}`)
      if (Array.isArray(v)) {
        out.push(...v.map(String))
        continue
      }
    }
    out.push(substituteMcpbString(raw, ctx))
  }
  return out
}

/**
 * 替换后的 command 只允许两种形态：裸命令名（走 PATH，与 JSON 导入同口径），
 * 或解包目录内的路径（resolve 后必须落在 bundleDir 内——绝对路径/相对路径都按此判）。
 */
export function resolveMcpbCommand(command: string, ctx: McpbSubstitutionContext): string {
  const substituted = substituteMcpbString(command, ctx)
  if (!/[\\/]/.test(substituted)) {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(substituted)) {
      throw new Error(`mcp_config.command 非法（裸命令名只允许字母数字._-）: ${substituted}`)
    }
    return substituted
  }
  // 路径分隔符两种都认（manifest 可能是作者在另一平台写的），按当前平台归一
  const sep = pathSepOf(ctx.platform)
  const normalized = substituted.replace(/[\\/]/g, sep)
  const root = ctx.bundleDir.replace(/[\\/]/g, sep)
  // 单个前导反斜杠在 Windows 是「当前盘根目录」绝对路径，必须按绝对路径参与越界校验
  const isAbs =
    /^[A-Za-z]:[\\/]/.test(substituted) || substituted.startsWith('/') || substituted.startsWith('\\')
  const target = isAbs ? normalized : `${root}${sep}${normalized.replace(/^[.][\\/]/, '')}`
  // resolve 后必须仍在解包目录内（防 .. / 绝对路径越界；bundleDir 自身必为绝对路径）
  const normTarget = normalizeForCheck(target, sep)
  const normRoot = normalizeForCheck(root, sep)
  if (!normRoot || !normTarget.startsWith(normRoot + sep) && normTarget !== normRoot) {
    throw new Error(`mcp_config.command 指向解包目录之外，已拒绝: ${command}`)
  }
  // V4-Iter-597：返回解析后的绝对路径；相对路径按进程 cwd 解析会找不到入口
  return target
}

/** 纯字符串层面的路径归一（压缩 .. 分段），避免 shared 依赖 node:path。
 * 两种分隔符都认（manifest 可能是作者在另一平台写的），统一按 sep 重组。 */
function normalizeForCheck(p: string, sep: string): string {
  const parts = p.split(/[\\/]/).filter((s) => s !== '' && s !== '.')
  const out: string[] = []
  for (const part of parts) {
    if (part === '..') {
      if (out.length === 0) return ''
      out.pop()
      continue
    }
    out.push(part)
  }
  // 保留盘符形态（"C:"）
  return /^[A-Za-z]:$/.test(out[0] ?? '') ? out.join(sep) : out.join(sep)
}

/**
 * 校验安装表单收集的值：未知键拒绝、required 缺失拒绝、类型归一
 * （number/boolean 强转、multiple 收数组、min/max 边界）。
 * 返回 null 表示用户输入可用；string 是用户可读错误。
 */
export function validateMcpbUserConfigValues(
  manifest: McpbManifest,
  input: Record<string, unknown>
): { values?: Record<string, string | number | boolean | string[]>; error?: string } {
  // 无原型容器：manifest.user_config 允许声明 __proto__ 键，普通对象会触发原型 setter 丢键
  const values: Record<string, string | number | boolean | string[]> = Object.create(null)
  for (const [key, raw] of Object.entries(input)) {
    // 只认 manifest 自有键：直接索引会把 constructor/toString 等原型链键当成已声明配置项
    const field = Object.prototype.hasOwnProperty.call(manifest.userConfig, key)
      ? manifest.userConfig[key]
      : undefined
    if (!field) return { error: `包未声明配置项: ${key}` }
    const v = coerceField(key, field, raw)
    if (!v.ok) return { error: v.error }
    if (v.value !== undefined) values[key] = v.value
  }
  // required 检查：缺键或空串都算未填
  for (const [key, field] of Object.entries(manifest.userConfig)) {
    if (!field.required) continue
    const v = values[key]
    const empty = v === undefined || v === '' || (Array.isArray(v) && v.length === 0)
    if (empty) return { error: `必填配置项未填写: ${field.title || key}` }
  }
  // 未填且无 default 的非必填项不进 values（替换时会因引用报错，那是 manifest 自己的问题）
  for (const [key, field] of Object.entries(manifest.userConfig)) {
    if (key in values) continue
    if (field.default !== undefined) values[key] = field.default
  }
  return { values }
}

/** 单字段归一；string 字段的合法值也是字符串，所以用判别联合而不是 string 回传错误 */
function coerceField(
  key: string,
  field: McpbUserConfigField,
  raw: unknown
): { ok: true; value?: string | number | boolean | string[] } | { ok: false; error: string } {
  const label = field.title || key
  const emptyish = raw === undefined || raw === null || raw === ''
  if (emptyish) return { ok: true }
  if (field.type === 'number') {
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
    if (!Number.isFinite(n)) return { ok: false, error: `${label} 必须是数字` }
    if (field.min !== undefined && n < field.min) return { ok: false, error: `${label} 不能小于 ${field.min}` }
    if (field.max !== undefined && n > field.max) return { ok: false, error: `${label} 不能大于 ${field.max}` }
    return { ok: true, value: n }
  }
  if (field.type === 'boolean') {
    if (typeof raw === 'boolean') return { ok: true, value: raw }
    const s = String(raw).trim().toLowerCase()
    if (s === 'true' || s === '1') return { ok: true, value: true }
    if (s === 'false' || s === '0') return { ok: true, value: false }
    return { ok: false, error: `${label} 必须是布尔值` }
  }
  // string / directory / file
  if (field.multiple) {
    // 渲染层 textarea 按行收集（一行一个值）；数组输入原样接受
    const arr = Array.isArray(raw) ? raw : String(raw).split(/\r?\n/)
    const list = arr.map((x) => String(x).trim()).filter((x) => x !== '')
    if (list.length > 64) return { ok: false, error: `${label} 数量超过 64 上限` }
    for (const x of list) if (x.length > 4096) return { ok: false, error: `${label} 单项超过 4096 字符上限` }
    return { ok: true, value: list }
  }
  const s = String(raw).trim()
  if (s.length > 4096) return { ok: false, error: `${label} 超过 4096 字符上限` }
  return { ok: true, value: s }
}

/** 替换结果 → 与 JSON 导入同形状的落库草稿；安全检查（危险 env 键 / command 形态）在这里收口 */
export function buildMcpbDraft(
  manifest: McpbManifest,
  ctx: McpbSubstitutionContext
): { draft?: McpImportDraft; launch: { command: string; args: string[]; env: Record<string, string> }; error?: string; warnings?: string[] } {
  const warnings: string[] = []
  const overrides = manifest.server.mcpConfig.platformOverrides?.[ctx.platform]
  const commandTpl = overrides?.command ?? manifest.server.mcpConfig.command
  const argsTpl = overrides?.args ?? manifest.server.mcpConfig.args
  const envTpl = { ...manifest.server.mcpConfig.env, ...(overrides?.env ?? {}) }

  let command: string
  let args: string[]
  const env: Record<string, string> = {}
  try {
    command = resolveMcpbCommand(commandTpl, ctx)
    args = substituteMcpbArgs(argsTpl, ctx)
    for (const [k, v] of Object.entries(envTpl)) {
      if (isDangerousMcpEnvKey(k)) {
        warnings.push(`危险 env 键已拒收: ${k}`)
        continue
      }
      env[k] = substituteMcpbString(v, ctx)
    }
  } catch (e) {
    return { launch: { command: commandTpl, args: [...argsTpl], env: envTpl }, error: (e as Error).message }
  }

  const draft: McpImportDraft = {
    name: manifest.displayName,
    transport: 'stdio',
    runtime: inferMcpRuntime(command),
    command,
    args,
    env,
    url: null,
    headers: {},
    pythonPackages: []
  }
  return { draft, launch: { command, args, env }, warnings }
}

/** 给预览页用的命令行展示（未填的 user_config 引用原样留壳，不假装能替换） */
export function previewMcpbLaunch(
  manifest: McpbManifest,
  ctx: Omit<McpbSubstitutionContext, 'userConfig'> & { userConfig?: McpbSubstitutionContext['userConfig'] }
): string {
  const overrides = manifest.server.mcpConfig.platformOverrides?.[ctx.platform]
  const commandTpl = overrides?.command ?? manifest.server.mcpConfig.command
  const argsTpl = overrides?.args ?? manifest.server.mcpConfig.args
  const partialCtx: McpbSubstitutionContext = { ...ctx, userConfig: ctx.userConfig ?? {} }
  const parts: string[] = []
  try {
    parts.push(resolveMcpbCommand(commandTpl, partialCtx))
    for (const a of argsTpl) {
      const exact = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/.exec(a.trim())
      if (exact && !Object.prototype.hasOwnProperty.call(partialCtx.userConfig, exact[1]!)) {
        parts.push(a)
        continue
      }
      parts.push(substituteMcpbString(a, partialCtx))
    }
  } catch {
    return `${commandTpl} ${argsTpl.join(' ')}`
  }
  return parts.join(' ')
}

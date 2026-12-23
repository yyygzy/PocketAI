// .mcpb（MCP Bundle）安装服务（U-06 批次①）。
//
// 两段式：inspect（读 manifest 给预览页）→ install（解包 + 落库）。install 不信任
// inspect 的任何结论——重新开包重新校验，两段之间文件可以被换掉。
//
// 安全口径：
//  - zip-slip：entry 名归一（\ → /）后拒绝绝对路径 / 盘符 / `..` 段，resolve 后必须
//    落在解包目录内（照 backup-service 的先例）；
//  - 资源闸：文件大小 / entry 数 / 单 entry 解压上限 / 解压总量上限——解压按流式计数，
//    超限立刻 destroy，防解压炸弹把整个文件读进内存才算账；
//  - command 白名单与变量替换收口在 shared/mcpb.ts（buildMcpbDraft），这里再过一遍
//    M7 命令行安全检查（与 JSON 导入同一把尺）；
//  - 落库走 mcpServerRepo.save：trustReadOnly:false 强制、env/headers 字段级加密、
//    command/args 自动 ${DATA_DIR} token 化（可移植）——与 JSON 导入同一落库口。
//  - 不走 stripMcpSecrets：manifest env 是包声明且用户安装时确认过的启动配置
//   （JSON 导入清空凭据是因为那个文件会被转发分享，这里不是），repo 加密已兜住静态存储。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import * as unzipper from 'unzipper'
import { MCP_EXTENSIONS_DIR } from '../portable'
import { errMsg } from '../error'
import { createLogger } from '../logger'
import {
  buildMcpbDraft,
  previewMcpbLaunch,
  validateMcpbManifest,
  validateMcpbUserConfigValues,
  type McpbManifest,
  type McpbSubstitutionContext
} from '../../shared/mcpb'
import { MCPB_SIGNATURE_FILE, assertNoCaseInsensitiveZipCollisions, safeZipEntryRelPath } from '../../shared/mcpb-signature'
import type { McpbSignatureResult } from './mcpb-signature'
import { verifyMcpbSignature } from './mcpb-signature'
import { readEntryBounded } from './zip-entry'
import type { McpImportDraft } from '../../shared/mcp-import'
import { uniqueMcpServerName } from '../../shared/mcp-import'
import { assertCommandLineSafe } from './win-shim'
import { mcpServerRepo } from '../db/repositories/mcp-server.repo'

const log = createLogger('mcp')

/** .mcpb 文件大小上限：Node 包带 node_modules 可能上百 MB，256MB 足够宽 */
export const MAX_MCPB_FILE_BYTES = 256 * 1024 * 1024
/** manifest.json 本体上限 */
const MAX_MCPB_MANIFEST_BYTES = 1024 * 1024
/** zip entry 数上限 */
const MAX_MCPB_ENTRIES = 20000
/** 单 entry 解压上限（防解压炸弹） */
const MAX_MCPB_ENTRY_BYTES = 128 * 1024 * 1024
/** 解压总量上限 */
const MAX_MCPB_TOTAL_BYTES = 1024 * 1024 * 1024

function bundlesRoot(): string {
  return path.join(MCP_EXTENSIONS_DIR, 'bundles')
}

/** manifest.name/version 只保留文件名安全字符，超长截断 */
function sanitizeDirPart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'bundle'
}

function bundleDirFor(manifest: McpbManifest, fileBytes: Buffer): string {
  const hash = crypto.createHash('sha256').update(fileBytes).digest('hex').slice(0, 8)
  return path.join(bundlesRoot(), `${sanitizeDirPart(manifest.name)}-${sanitizeDirPart(manifest.version)}-${hash}`)
}

// zip entry 的路径归一与流式读取分别收口在 shared/mcpb-signature（safeZipEntryRelPath）
// 与 ./zip-entry（readEntryBounded）——验签器、安装器、便携 Node 解压共用同一份实现。

/** 平台目录注入 shared 的替换上下文（KNOWN FOLDER 不查注册表，按 homedir 拼，与大多 .mcpb 场景一致） */
function substitutionCtx(bundleDir: string, userConfig: McpbSubstitutionContext['userConfig']): McpbSubstitutionContext {
  const home = os.homedir()
  return {
    bundleDir,
    userConfig,
    home,
    desktop: path.join(home, 'Desktop'),
    documents: path.join(home, 'Documents'),
    downloads: path.join(home, 'Downloads'),
    platform: process.platform
  }
}

async function openMcpb(filePath: string): Promise<{ zip: unzipper.CentralDirectory; fileBytes: Buffer; manifest: McpbManifest; warnings: string[] }> {
  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
  } catch {
    throw new Error('找不到所选的 .mcpb 文件（可能已被移动或删除）')
  }
  if (stat.size > MAX_MCPB_FILE_BYTES) {
    throw new Error(`.mcpb 文件超过 ${MAX_MCPB_FILE_BYTES} 字节上限`)
  }
  const fileBytes = fs.readFileSync(filePath)
  const zip = await unzipper.Open.buffer(fileBytes)
  if (zip.files.length > MAX_MCPB_ENTRIES) {
    throw new Error(`包内文件数超过 ${MAX_MCPB_ENTRIES} 上限`)
  }
  // Windows/macOS 不区分大小写：先拒绝重复路径（含仅大小写不同），否则哈希核对会双双通过、
  // 解包时后写的覆盖先写的，签名/预览看到的不是真正落盘的内容。
  assertNoCaseInsensitiveZipCollisions(
    zip.files.filter((f) => f.type !== 'Directory').map((f) => safeZipEntryRelPath(f.path))
  )
  const manifestEntry = zip.files.find(
    (f) => f.type !== 'Directory' && f.path.replace(/\\/g, '/') === 'manifest.json'
  )
  if (!manifestEntry) {
    throw new Error('包内缺少 manifest.json（不是合法的 .mcpb）')
  }
  const manifestBytes = await readEntryBounded(manifestEntry, MAX_MCPB_MANIFEST_BYTES)
  let rawManifest: unknown
  try {
    rawManifest = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    throw new Error('manifest.json 不是合法 JSON')
  }
  const { manifest, error } = validateMcpbManifest(rawManifest)
  if (!manifest) throw new Error(error ?? 'manifest.json 校验失败')
  return { zip, fileBytes, manifest, warnings: [] }
}

export interface McpbInspectResult {
  ok: true
  path: string
  fileBytes: number
  manifest: McpbManifest
  /** 当前平台是否在包声明的 platforms 白名单内（未声明 = 不限） */
  platformSupported: boolean
  /** 预览命令行（默认值代入；未填的 user_config 引用原样留壳） */
  previewLaunch: string
  /** manifest 内嵌的可疑形态提示（预览页与安装后都展示） */
  warnings: string[]
  /** 包级签名验签结论（U-06 批次③）：invalid 在这里就直接拒，预览页不出现 */
  signature: McpbSignatureResult
}

/** 读 manifest 给预览页。不做任何落库动作；install 会重新校验全部结论。 */
export async function inspectMcpbFile(filePath: string): Promise<McpbInspectResult | { ok: false; error: string }> {
  try {
    const { fileBytes, manifest, warnings } = await openMcpb(filePath)
    // 批次③：预览阶段就做包级验签。invalid（信封损坏/内容被改/签名不符）fail-closed
    // 直接拒绝预览；untrusted（签名者不在信任库）放行预览但界面明示，install 会再验一次。
    const signature = await verifyMcpbSignature(fileBytes)
    if (signature.status === 'invalid') {
      return { ok: false, error: signature.reason ?? '包级签名无效，已拒绝安装' }
    }
    const platformSupported =
      manifest.compatibility.platforms === null ||
      manifest.compatibility.platforms.includes(process.platform)
    const ctx = substitutionCtx(bundlesRoot(), defaultsUserConfig(manifest))
    const previewLaunch = previewMcpbLaunch(manifest, ctx)
    return { ok: true, path: filePath, fileBytes: fileBytes.length, manifest, platformSupported, previewLaunch, warnings, signature }
  } catch (e) {
    return { ok: false, error: errMsg(e) }
  }
}

/** 仅取包里声明的 default 值做预览代入（不混用户输入） */
function defaultsUserConfig(manifest: McpbManifest): McpbSubstitutionContext['userConfig'] {
  const out: McpbSubstitutionContext['userConfig'] = {}
  for (const [k, f] of Object.entries(manifest.userConfig)) {
    if (f.default !== undefined) out[k] = f.default
  }
  return out
}

export interface McpbInstallResult {
  ok: true
  serverName: string
  bundleDir: string
  launch: { command: string; args: string[]; env: Record<string, string> }
  warnings: string[]
}

/**
 * 安装 .mcpb：重新开包校验 → 解包到 bundles/<name>-<version>-<hash8>/ → 构建草稿 → 落库。
 * 解包中途任何一步失败：已落盘的部分目录保留（重装同一包会整目录重来），不落任何库记录。
 */
export async function installMcpbFile(
  filePath: string,
  values: Record<string, unknown>
): Promise<McpbInstallResult | { ok: false; error: string }> {
  try {
    const { zip, fileBytes, manifest, warnings } = await openMcpb(filePath)

    // 批次③：install 不信任 inspect——对同一文件重跑包级验签（两段式口径）。
    // invalid 拒装；untrusted 按未验证来源继续安装但在警告里明示。
    const signature = await verifyMcpbSignature(fileBytes)
    if (signature.status === 'invalid') {
      throw new Error(signature.reason ?? '包级签名无效，已拒绝安装')
    }
    if (signature.status === 'untrusted') {
      warnings.push(`包带签名信封（keyId：${signature.keyId}），但签名者不在本地信任库——按未验证来源安装`)
      log.info(`.mcpb 包级签名未受信任（keyId=${signature.keyId}），按未验证来源安装`)
    } else if (signature.status === 'verified') {
      log.info(`.mcpb 包级签名已验证（keyId=${signature.keyId}，文件 ${signature.signedFiles?.size ?? 0} 个）`)
    }

    if (
      manifest.compatibility.platforms !== null &&
      !manifest.compatibility.platforms.includes(process.platform)
    ) {
      throw new Error(
        `该包声明只支持 ${manifest.compatibility.platforms.join('/')}，当前平台是 ${process.platform}，已拒绝安装`
      )
    }

    const checked = validateMcpbUserConfigValues(manifest, values)
    if (checked.error || !checked.values) throw new Error(checked.error ?? '配置项校验失败')

    const bundleDir = bundleDirFor(manifest, fileBytes)
    // 重装同一包（同 hash ⇒ 同目录）：整目录重来，不留上一份的残文件
    if (fs.existsSync(bundleDir)) fs.rmSync(bundleDir, { recursive: true, force: true })
    fs.mkdirSync(bundleDir, { recursive: true })

    let totalBytes = 0
    // Windows 文件系统大小写不敏感（还忽略尾部点/空格）：`a.dll` 与 `A.dll` 是两个不同的 zip 条目
    // 却落同一个磁盘文件，后写的静默覆盖先写的，哈希对账也能双双通过；同归一化键直接拒包
    const seenRel = new Map<string, string>()
    for (const entry of zip.files) {
      if (entry.type === 'Directory') continue
      const rel = safeZipEntryRelPath(entry.path)
      // 签名信封是元数据，不落盘到解包目录
      if (rel === MCPB_SIGNATURE_FILE) continue
      const relKey = rel.normalize('NFC').replace(/[. ]+$/g, '').toLowerCase()
      const prev = seenRel.get(relKey)
      if (prev !== undefined) {
        throw new Error(`包内存在同名或仅大小写不同的条目，已拒绝: ${prev} 与 ${rel}`)
      }
      seenRel.set(relKey, rel)
      const target = path.resolve(bundleDir, rel)
      if (!target.startsWith(path.resolve(bundleDir) + path.sep)) {
        throw new Error(`entry 解析后越出解包目录，已拒绝: ${entry.path}`)
      }
      const data = await readEntryBounded(entry, MAX_MCPB_ENTRY_BYTES)
      totalBytes += data.length
      if (totalBytes > MAX_MCPB_TOTAL_BYTES) {
        throw new Error(`解压总量超过 ${MAX_MCPB_TOTAL_BYTES} 字节上限，已终止`)
      }
      // 带签名清单的包：写盘前逐 entry 复核 SHA-256（与验签器同一份清单）
      if (signature.signedFiles) {
        const expected = signature.signedFiles.get(rel)
        if (!expected) throw new Error(`包内文件不在签名清单里，已拒绝: ${rel}`)
        const actual = crypto.createHash('sha256').update(data).digest('hex')
        if (actual !== expected) {
          throw new Error(`包内文件与签名清单不一致，已拒绝: ${rel}`)
        }
      }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, data)
    }
    log.info(`.mcpb 解包完成: ${manifest.name}@${manifest.version} → ${bundleDir}`)

    const built = buildMcpbDraft(manifest, substitutionCtx(bundleDir, checked.values))
    if (built.error || !built.draft) throw new Error(built.error ?? 'manifest 构建启动配置失败')
    const draft: McpImportDraft = built.draft
    const allWarnings = [...warnings, ...(built.warnings ?? [])]

    // M7：与 JSON 导入同一把尺。裸命令名/我们控制的无元字符路径不会误伤。
    if (draft.command === null) throw new Error('manifest 构建出的启动命令为空')
    assertCommandLineSafe(draft.command, draft.args)

    // 路径形态的入口：落库前先确认文件真的在（bare 命令走 PATH，不查）
    if (/[\\/]/.test(draft.command) && !fs.existsSync(draft.command)) {
      throw new Error(`入口文件不存在: ${draft.command}`)
    }

    const taken = new Set(mcpServerRepo.list().map((r) => r.name))
    const name = uniqueMcpServerName(draft.name, taken)
    const rec = mcpServerRepo.save({
      name,
      transport: 'stdio',
      runtime: draft.runtime,
      command: draft.command,
      args: draft.args,
      env: draft.env,
      url: null,
      headers: {},
      pythonPackages: [],
      interpreterRef: draft.interpreterRef,
      // 与 JSON 导入同口径：只读免确认必须由用户显式打开，包声明不能带过来
      trustReadOnly: false
    })
    log.info(`.mcpb 安装落库: ${manifest.name}@${manifest.version} → server=${rec.id} name=${rec.name}`)
    return {
      ok: true,
      serverName: rec.name,
      bundleDir,
      launch: { command: draft.command, args: draft.args, env: draft.env },
      warnings: allWarnings
    }
  } catch (e) {
    return { ok: false, error: errMsg(e) }
  }
}

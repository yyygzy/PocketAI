// Agent 安全目录文件读写工具（fs.list / fs.read / fs.write）
// 安全边界：所有路径必须落在用户授权的"工作目录"内（app_config: agent.workspace_dir）。
// 校验方式复用 files-service.toAbs 的模式：反斜杠归一 → posix.normalize → resolve → 前缀校验 + NUL 检查。
// 未设置工作目录时，三个工具不注册（不会出现在 {{tools}} 中，LLM 无从调用）。
import path from 'node:path'
import fs from 'node:fs'
import { appConfigRepo } from '../db/repositories/app-config.repo'
import {
  captureSnapshot,
  defaultSnapshotRoot,
  readSnapshot,
  markConsumed,
  MAX_SNAPSHOT_BYTES
} from '../agent/file-snapshots'
import type { BuiltinTool } from './builtin'
import type { ApprovalPreviewField } from '../../shared/types'
import { buildFileDiff, diffToText } from '../../shared/fs-diff'
import { errMsg } from '../error'
import { readFileHead } from '../fs-head'
import { OFFLOAD_PREFIX, defaultOffloadRoot, resolveOffloadPath } from '../agent/tool-output-offload'
import { resolveSharedPath, serializeSharedPath } from '../portable-paths'

const WORKSPACE_KEY = 'agent.workspace_dir'
const READ_LIMIT_BYTES = 256 * 1024 // 文本读取上限，超出截断
const BINARY_PROBE_BYTES = 8192 // 前 8KB 含 NUL 视为二进制
const LIST_LIMIT = 500 // 目录列表条目上限

export function getWorkspaceDir(): string {
  return resolveSharedPath(appConfigRepo.get(WORKSPACE_KEY)) ?? ''
}

export function setWorkspaceDir(dir: string): void {
  if (dir) appConfigRepo.set(WORKSPACE_KEY, serializeSharedPath(dir) ?? dir)
  else appConfigRepo.delete(WORKSPACE_KEY)
}

/**
 * 规范化相对路径并校验落点，返回工作目录内的绝对路径。
 * 供 fs.* 与 shell_exec 共用（同一安全边界）。
 */
export function resolveWorkspacePath(relPath: string): string {
  const ws = getWorkspaceDir()
  if (!ws) throw new Error('未设置 Agent 工作目录，请先在 Agent 页选择工作目录')
  // `@outputs/` 是卸载引用的**保留前缀**，只有 fs_read 认它。
  // 不在这里挡掉的话：模型写出来的文件落在 `<工作目录>/@outputs/…`，而读的时候读的是应用数据目录里那一份
  // ——两条路各走各的，比直接拒绝难查得多。代价是工作目录里不能再用这个名字，注释与报错都要说清楚。
  if (relPath.startsWith(OFFLOAD_PREFIX)) throw new Error(`保留前缀 ${OFFLOAD_PREFIX} 只能用于 fs_read 回读工具输出`)
  const norm = path.posix
    .normalize((relPath ?? '').replace(/\\/g, '/'))
    .replace(/^\/+|\/+$/g, '')
  if (norm.includes('\0')) throw new Error('非法路径')
  const abs = path.resolve(ws, norm)
  // resolve 后必须仍落在工作目录内（防 ../、绝对路径、UNC 等穿越）
  if (abs !== ws && !abs.startsWith(ws + path.sep)) {
    throw new Error('路径超出工作目录范围')
  }
  // 符号链接逃逸防护（SEC-16-03 重写）：从目标向上逐段 lstat/readlink，
  // 回溯到工作目录根即终止；悬空链接也按链接本身解析，解析失败保守拒绝。
  assertWithinWorkspaceByRealpath(abs, ws)
  return abs
}

/**
 * 校验目标路径经符号链接解析后仍落在工作目录内。
 *
 * 策略（SEC-16-03 重写）：从目标路径向上逐段 `lstat`，任何一段是符号链接就用 `readlink`
 * 解析其原始目标并校验落点——旧实现用 `fs.existsSync` 找「最深存在节点」，悬空链接
 * （目标尚不存在）会返回 false 导致守卫放行，`writeFileSync` 跟随链接写到工作目录之外。
 * `realpathSync` 对悬空链接会 ENOENT，所以必须用 `readlink` 取原始目标再手动 resolve。
 *
 * 两个边界必须保持：
 *  - 回溯到工作目录根即终止：继续向上会在工作目录的祖先上误报——Windows 用户目录下的
 *    junction 是合法的，祖先不是本守卫的管辖范围（原实现的「找到最深存在节点即停」语义）。
 *  - 多级链接链（link → link2 → 外部）依赖逐段解析，`lstat` 的路径解析会自动跟随中间
 *    分量上的符号链接，链式场景以验收用例实测为准，不能只靠推演。
 */
export function assertWithinWorkspaceByRealpath(targetAbs: string, wsAbs: string): void {
  let realWs: string
  try {
    realWs = fs.realpathSync(wsAbs)
  } catch {
    // 工作目录/数据目录本身尚不存在：路径上没有任何既存节点可用来构造逃逸，
    // 让后续 fs 操作以 ENOENT 自然失败比在这里硬报错更可诊断
    return
  }
  const wsResolved = path.resolve(wsAbs)
  let current = path.resolve(targetAbs)
  while (current !== path.dirname(current)) {
    // 已**到达**工作目录根：从根到目标的每一段都已验证为「非符号链接」或「指向目录内」，
    // 再向上只会在工作目录的祖先上误报——Windows 用户目录下的 junction 是合法的，祖先不是本守卫的管辖范围。
    // 注意这里必须用全等（===）：用 startsWith 会让**目标路径自己**（永远在工作目录内）
    // 一进循环就命中并 return，逐段 lstat 从未执行，守卫整体失效（回归测试锁死这一点）。
    if (current === realWs) return
    // 工作目录位于 Windows junction 下时 realWs 是祖先链接解析后的真实路径，
    // 从 wsAbs 回溯永远到不了 realWs；到 wsAbs 且它自身不是链接即可终止，
    // 否则（wsAbs 本身是符号链接）继续走下方 readlink 校验，防止逃逸。
    if (current === wsResolved) {
      try {
        if (!fs.lstatSync(wsResolved).isSymbolicLink()) return
      } catch {
        return
      }
    }
    let st: fs.Stats
    try {
      st = fs.lstatSync(current)
    } catch {
      current = path.dirname(current)
      continue
    }
    if (st.isSymbolicLink()) {
      let resolved: string
      try {
        resolved = path.resolve(path.dirname(current), fs.readlinkSync(current))
      } catch (e) {
        // readlink 自身失败（权限/循环等）按越权处理，保守拒绝——不知道链接指向哪里就不能放行
        if (errMsg(e).includes('超出工作目录')) throw e
        throw new Error('路径校验失败')
      }
      if (resolved !== realWs && !resolved.startsWith(realWs + path.sep)) {
        throw new Error('路径超出工作目录范围（符号链接逃逸）')
      }
      // 链接目标落在工作目录内：跳到目标继续向上验证（目标自身也可能是链接）
      current = resolved
      continue
    }
    current = path.dirname(current)
  }
}

const fsListTool: BuiltinTool = {
  schema: {
    id: 'fs.list',
    name: 'fs_list',
    description:
      '列出 Agent 工作目录下某个子目录的内容（名称、类型、大小、修改时间）。参数：path (string, 可选, 默认工作目录根)。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作目录的路径，默认 "."（根目录）' }
      },
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto'
  },
  async execute(args) {
    const rel = String(args?.path ?? '.')
    const abs = resolveWorkspacePath(rel)
    try {
      const st = await fs.promises.stat(abs)
      if (!st.isDirectory()) throw new Error(`目录不存在: ${rel}`)
    } catch (e) {
      throw new Error(`目录不存在: ${rel}`)
    }
    const names = await fs.promises.readdir(abs)
    const entries: Array<{ name: string; isDir: boolean; size: number; mtime: number }> = []
    let truncated = false
    for (const name of names) {
      if (entries.length >= LIST_LIMIT) {
        truncated = true
        break
      }
      try {
        const s = await fs.promises.stat(path.join(abs, name))
        entries.push({
          name,
          isDir: s.isDirectory(),
          size: s.isDirectory() ? 0 : s.size,
          mtime: s.mtimeMs
        })
      } catch {
        // 单个条目 stat 失败（占用/权限）跳过
      }
    }
    entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)))
    return JSON.stringify({ path: rel, entryCount: entries.length, truncated, entries })
  }
}

const fsReadTool: BuiltinTool = {
  schema: {
    id: 'fs.read',
    name: 'fs_read',
    description:
      '读取文本文件（UTF-8，最大 256KB，超出截断；二进制文件会被拒绝）。两种路径：相对 Agent 工作目录的路径；' +
      '或以 `@outputs/` 开头的**工具输出引用**（别的工具返回太长时系统会把全文存到那里，并在返回里给出这个引用）。' +
      '参数：path (string)。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作目录的文件路径，或 @outputs/... 形式的工具输出引用' }
      },
      required: ['path'],
      additionalProperties: false
    },
    source: 'builtin',
    permission: 'auto'
  },
  async execute(args) {
    const rel = String(args?.path ?? '')
    if (!rel) throw new Error('path 不能为空')
    // §232：`@outputs/…` 是**卸载引用**（工具返回太长时落进应用数据目录的那份全文）。
    // 只有 fs_read 认这个前缀——fs_write/fs_list 不认，所以模型写不进这一层、也看不见别人的输出目录，
    // 它只是"这一段我留了一份可以回读"的那个回读口。
    const abs = rel.startsWith(OFFLOAD_PREFIX)
      ? resolveOffloadPath(defaultOffloadRoot(), rel)
      : resolveWorkspacePath(rel)
    let size = 0
    try {
      const st = await fs.promises.stat(abs)
      if (!st.isFile()) throw new Error(`文件不存在: ${rel}`)
      size = st.size
    } catch {
      throw new Error(`文件不存在: ${rel}`)
    }
    // 只读头部最多 256KB：大日志/CSV 不该先整文件进内存再截断
    const len = Math.min(size, READ_LIMIT_BYTES)
    const head = await readFileHead(abs, len)
    const probe = head.subarray(0, Math.min(BINARY_PROBE_BYTES, head.length))
    if (probe.includes(0)) throw new Error('疑似二进制文件，不支持按文本读取')
    const text = head.toString('utf-8')
    const truncated = size > len
    return JSON.stringify({ path: rel, size, truncated, content: text })
  }
}

const fsWriteTool: BuiltinTool = {
  schema: {
    id: 'fs.write',
    name: 'fs_write',
    description:
      '在 Agent 工作目录内新建文本文件或整文件重写（UTF-8，父目录自动创建）。改已有文件的局部请用 fs_apply_patch。会先请你确认。参数：path (string)，content (string)。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作目录的文件路径' },
        content: { type: 'string', description: '要写入的文本内容' }
      },
      required: ['path', 'content'],
      additionalProperties: false
    },
    source: 'builtin',
    // §231：从 auto 升成 confirm。理由不是"更安全"一句话——同一工具面里 shell_exec 早就要人批，
    // 而覆盖用户磁盘上的文件反倒不批，这是不对称。子 run（无人值守）会因此**拿不到 fs_write**
    // （`childToolSurface` 摘 confirm 类），这条后果记在台账 V4-Iter-231。
    permission: 'confirm'
  },
  policyReason: 'WRITES_WORKSPACE_FILE',
  async execute(args) {
    const rel = String(args?.path ?? '')
    if (!rel) throw new Error('path 不能为空')
    const content = typeof args?.content === 'string' ? args.content : ''
    const abs = resolveWorkspacePath(rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    const prev = readPrevText(abs)
    const created = prev === null
    // 旧内容不是可显示的文本（过大或含 NUL）时**干脆不留快照**：
    // 存一份空串再"还原"，等于把用户的二进制文件清成空——那比不能还原糟得多。
    const snap =
      prev === TOO_LARGE_OR_BINARY
        ? null
        : captureSnapshot(defaultSnapshotRoot(), {
            relPath: relativeWorkspacePathFor(abs),
            prevExists: !created,
            prevContent: typeof prev === 'string' ? prev : '',
            wroteContent: content
          })
    await fs.promises.writeFile(abs, content, 'utf-8')
    return JSON.stringify({
      path: rel,
      bytes: Buffer.byteLength(content, 'utf-8'),
      created,
      // 拿不到快照时如实说"这一笔不可还原"，界面就不出现「还原」按钮
      snapshotId: snap?.id ?? null,
      notRestorable: snap ? undefined : 'PREV_NOT_TEXT'
    })
  }
}

/** 快照读不到旧内容时用的哨兵（区分"文件不存在"与"太大/二进制所以没留"） */
export const TOO_LARGE_OR_BINARY = Symbol('too-large-or-binary')
/**
 * 读旧内容用于快照：仅文本、仅 `MAX_SNAPSHOT_BYTES` 以内。
 * 返回 null=文件不存在；返回哨兵=存在但不肯存（二进制或过大），调用方据此报告"不可还原"。
 */
export function readPrevText(abs: string): string | typeof TOO_LARGE_OR_BINARY | null {
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null
  const size = fs.statSync(abs).size
  if (size > MAX_SNAPSHOT_BYTES) return TOO_LARGE_OR_BINARY
  const buf = fs.readFileSync(abs)
  if (buf.includes(0)) return TOO_LARGE_OR_BINARY
  return buf.toString('utf-8')
}

/** 存进快照的相对路径：由绝对路径反推，保证还原时按当时的工作目录再解析一次能指回同一文件 */
export function relativeWorkspacePathFor(abs: string): string {
  const ws = getWorkspaceDir()
  const rel = path.relative(ws, abs).replace(/\\/g, '/')
  return rel === '' ? '.' : rel
}

export interface FileWriteRestoreResult {
  path: string
  bytes: number
  /** true=这一笔原本是在新建文件，还原即删除 */
  removed: boolean
}

/**
 * 「还原到写入前」。三条拒绝都是**必须**的，不是防御性编程：
 *  · 快照已被用过 ⇒ 再点一次会把内容倒回去造成来回跳，直接拒；
 *  · 当前内容与"我们写进去的那份"不一致 ⇒ 说明写入之后**别人（或你）又改过**，
 *    这时候还原等于吞掉那一段改动，必须让人看见而不是替你做决定；
 *  · 路径落不回当前工作目录 ⇒ 工作目录被换过，绝对路径不作数（快照只存相对路径）。
 */
export function restoreFileWrite(id: string): FileWriteRestoreResult {
  const root = defaultSnapshotRoot()
  const snap = readSnapshot(root, id)
  if (!snap) throw new Error('SNAPSHOT_NOT_FOUND:找不到这一笔写入的快照')
  if (snap.consumedAt !== null) throw new Error('SNAPSHOT_CONSUMED:这份快照已经用过了')
  const abs = resolveWorkspacePath(snap.relPath)
  const current = readPrevText(abs)
  if (typeof current === 'symbol') throw new Error('CURRENT_NOT_TEXT:当前内容不是可读文本（过大或二进制）')
  if (current !== snap.wroteContent) throw new Error('SNAPSHOT_DIVERGED:这笔写入之后文件又被改过')
  if (!snap.prevExists) {
    fs.rmSync(abs)
    markConsumed(root, id)
    return { path: snap.relPath, bytes: 0, removed: true }
  }
  fs.writeFileSync(abs, snap.prevContent, 'utf-8')
  markConsumed(root, id)
  return { path: snap.relPath, bytes: Buffer.byteLength(snap.prevContent, 'utf-8'), removed: false }
}

export interface FileWriteRestoreItem {
  id: string
  ok: true
  result: FileWriteRestoreResult
}

export interface FileWriteRestoreFailure {
  id: string
  ok: false
  error: string
}

export type FileChangesRestoreResult = {
  restored: FileWriteRestoreItem[]
  failed: FileWriteRestoreFailure[]
}

/**
 * 「一键回滚本轮文件变更」：按传入的快照 id 批量还原，复用单笔 `restoreFileWrite` 的三道守卫。
 *
 * 顺序必须按快照创建时间**从新到旧**：同一路径被连续写多次时，最后那一笔的 `wroteContent`
 * 才和当前磁盘内容对得上，先还原它、再往前退，每一笔的「未分叉」守卫才能逐级通过。
 * 反过来（先退最旧的）第一笔就会撞 SNAPSHOT_DIVERGED，整批卡死。
 *
 * 单笔失败不中断整批：一个文件被别人改过，不该连累其他本来能干净退回的文件。
 * 失败项单独回传（带 id 与原因），界面据此报"退回了几个、哪几个没退、为什么"。
 */
export function restoreFileWrites(ids: string[]): FileChangesRestoreResult {
  const root = defaultSnapshotRoot()
  const unique = [...new Set(ids)]
  // 先按创建时间倒序排好；读不出/损坏的快照交给 restoreFileWrite 逐笔报，不在这里吞掉
  const ordered = unique
    .map((id) => {
      try {
        return { id, snap: readSnapshot(root, id) }
      } catch {
        return { id, snap: null }
      }
    })
    .sort((a, b) => (b.snap?.createdAt ?? 0) - (a.snap?.createdAt ?? 0))

  const restored: FileWriteRestoreItem[] = []
  const failed: FileWriteRestoreFailure[] = []
  for (const { id } of ordered) {
    try {
      restored.push({ id, ok: true, result: restoreFileWrite(id) })
    } catch (e) {
      failed.push({ id, ok: false, error: errMsg(e) })
    }
  }
  return { restored, failed }
}

/** 审批弹窗上「这一笔会把什么改成什么」的预览（V4-Iter-231）；reason 一律回码，文案在四语字典 */
export interface FsWritePreview {
  fields: ApprovalPreviewField[]
  reason: string
  abs: string | null
}

/**
 * 路径守卫**在这里也走一次**：审批弹窗拿到的绝对路径必须是解析过的，
 * 不能把模型写的原始 `path` 直接显示成"要去这里改"——`../` 与绝对路径都在 `resolveWorkspacePath` 里判。
 * 这一函数不许抛：弹窗正在等一份能看的东西，判不出来就退回"路径可疑"那一档。
 */
export function buildFsWritePreview(relPath: string, content: string): FsWritePreview {
  let abs: string | null = null
  try {
    abs = resolveWorkspacePath(relPath)
  } catch {
    return {
      abs: null,
      reason: 'FS_WRITE_PATH_OUTSIDE',
      fields: [{ key: 'fs_write_path', value: relPath || '(empty)' }]
    }
  }
  const prev = readPrevText(abs)
  if (prev === TOO_LARGE_OR_BINARY) {
    // 旧内容不是可显示的文本（>2 MiB 或含 NUL）：只报新增规模，不假装做过 diff
    return {
      abs,
      reason: 'FS_WRITE_OVERWRITE_UNREADABLE',
      fields: [
        { key: 'fs_write_path', value: relPath },
        { key: 'fs_write_abs', value: abs },
        { key: 'fs_write_stats', value: `+${content.split('\n').length}` }
      ]
    }
  }
  const diff = buildFileDiff(prev, content)
  const flags = `${diff.coarse ? ' ~' : ''}${diff.truncated ? ' ⋯' : ''}`
  const body = diffToText(diff.rows) + (diff.truncated ? `\n⋯ ${diff.rows.length}/${diff.totalRows}` : '')
  return {
    abs,
    reason: diff.prevExists ? 'FS_WRITE_OVERWRITE' : 'FS_WRITE_NEW',
    fields: [
      { key: 'fs_write_path', value: relPath },
      { key: 'fs_write_abs', value: abs },
      { key: 'fs_write_stats', value: `+${diff.added} -${diff.removed}${flags}` },
      { key: 'fs_write_diff', value: body, mono: true }
    ]
  }
}

/** 未设置工作目录时返回空数组（工具不注册） */
export function getFsTools(): BuiltinTool[] {
  return getWorkspaceDir() ? [fsListTool, fsReadTool, fsWriteTool] : []
}

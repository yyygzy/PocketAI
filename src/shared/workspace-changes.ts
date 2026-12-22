// 变更清单的共享解析/文案判据（主进程写、渲染层读，两边同一套形状）
import type {
  WorkspaceChangeDegradedReason,
  WorkspaceChangeEntry,
  WorkspaceChangeSet
} from './types'

/**
 * 执行回滚边界（新增范围，台账 V4-Iter-426/427 明确排除回滚，无单独条目）：
 * 只读清单只回答"发生了什么"，不携带恢复载荷、不驱动自动回滚；
 * 失败/校验失败/取消保留现场与证据，恢复仅限用户显式点击的既有入口。
 */
export const ROLLBACK_BOUNDARY = {
  version: 1,
  /** 只读清单顶层字段白名单；还原/备份/命令载荷均不得进入 */
  changeSetKeys: [
    'status', 'entries', 'counts', 'scanMs', 'scannedFiles', 'degradedReason'
  ] as const,
  /** 清单条目字段白名单；afterSha 只是变更后指纹，不能用来还原 */
  changeEntryKeys: ['path', 'kind', 'size', 'content', 'afterSha'] as const,
  providesRestore: false,
  automaticRollback: false,
  explicitRecoveryOnly: true
} as const

/** 只读 change_set 禁止夹带的恢复载荷键名片段（大小写不敏感） */
export const RESTORE_PAYLOAD_KEY_HINTS = [
  'backup', 'before', 'command', 'diff', 'patch', 'restore', 'rollback', 'snapshot', 'token', 'undo'
] as const

/** 契约校验：检测未知对象是否夹带恢复载荷；只做判定，不参与执行或还原 */
export function hasRestorePayload(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false
  if (Array.isArray(raw)) return raw.some(hasRestorePayload)
  const entries = Object.entries(raw as Record<string, unknown>)
  return entries.some(([key, value]) => {
    const lower = key.toLowerCase()
    if (RESTORE_PAYLOAD_KEY_HINTS.some((hint) => lower.includes(hint))) return true
    return hasRestorePayload(value)
  })
}

const KINDS = new Set(['added', 'modified', 'deleted'])
const CONTENTS = new Set(['hashed', 'mtime-only', 'binary', 'too-large', 'unreadable', 'not-compared'])
const REASONS = new Set([
  'too-many-files',
  'too-many-bytes',
  'timeout',
  'too-many-changes',
  'before-scan-failed',
  'after-scan-failed',
  // 自动放行的调用不记变更：同样是"本次未记录"，不能解析成"没有变更"
  'auto-allowed-not-recorded'
])

function isEntry(v: unknown): v is WorkspaceChangeEntry {
  if (!v || typeof v !== 'object') return false
  const e = v as Record<string, unknown>
  return (
    typeof e.path === 'string' &&
    typeof e.size === 'number' &&
    KINDS.has(String(e.kind)) &&
    CONTENTS.has(String(e.content))
  )
}

/**
 * 解析 trace 里的 `changeSet` 字符串；形状不对或为空一律返回 null。
 * 渲染层必须把 null 当"没记录"，不能当"没有变更"。
 */
export function parseWorkspaceChangeSet(raw: string | null | undefined): WorkspaceChangeSet | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Record<string, unknown>
    if (!v || typeof v !== 'object') return null
    // 只透出白名单字段：输入里夹带的恢复/备份字段不能经解析进入渲染层
    const entries = Array.isArray(v.entries)
      ? v.entries.filter(isEntry).map((e) => ({
        path: e.path,
        kind: e.kind as WorkspaceChangeEntry['kind'],
        size: e.size,
        content: e.content as WorkspaceChangeEntry['content'],
        ...(typeof e.afterSha === 'string' ? { afterSha: e.afterSha } : {})
      }))
      : []
    const counts = v.counts as Record<string, unknown> | undefined
    const status = v.status === 'degraded' ? 'degraded' : 'ok'
    const reason = typeof v.degradedReason === 'string' && REASONS.has(v.degradedReason)
      ? (v.degradedReason as WorkspaceChangeDegradedReason)
      : undefined
    return {
      status,
      entries,
      counts: {
        added: typeof counts?.added === 'number' ? counts.added : 0,
        modified: typeof counts?.modified === 'number' ? counts.modified : 0,
        deleted: typeof counts?.deleted === 'number' ? counts.deleted : 0
      },
      scanMs: typeof v.scanMs === 'number' ? v.scanMs : 0,
      ...(status === 'degraded' && typeof v.scannedFiles === 'number' &&
        Number.isFinite(v.scannedFiles) && v.scannedFiles >= 0
        ? { scannedFiles: v.scannedFiles }
        : {}),
      ...(status === 'degraded' && reason ? { degradedReason: reason } : {})
    }
  } catch {
    return null
  }
}

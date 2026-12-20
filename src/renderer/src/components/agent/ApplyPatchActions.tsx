// §437「执行边界与可回滚」：fs.apply_patch 结果卡上的还原按钮。
// 补丁结果是一次提交多个文件（commitPatches 给每份写盘各留一个 snapshotId），
// 所以这里把整批 id 交给 restoreFileChanges 倒序还原：同一路径被补丁多次改写时，
// 只有"最后写入的先退"才能逐级通过『写入后没被改过』这道守卫。
// 三道守卫都在主进程单笔 restoreFileWrite 里，本组件只负责把 id 收齐、把结果说清楚。
import { useCallback, useEffect, useState } from 'react'
import { useI18n } from '../../i18n'
import { useToast } from '../ToastProvider'
import { hasIpcFailed, ipcFailureText } from '../../utils/ipc'

export interface PatchSnapshotRef {
  path: string
  id: string
}

interface PatchFileJson {
  path?: unknown
  snapshotId?: unknown
}

interface PatchResultJson {
  files?: unknown
  count?: unknown
}

/**
 * 从 apply_patch 的结果 JSON 里挑出可还原的 {path, snapshotId}。
 * snapshotId 为 null 表示该份快照没留成（旧内容过大/二进制），这份不进还原清单。
 * 形状不对就当没有——结果卡是展示用的，不该因为解析失败连带把卡片渲染打崩。
 */
export function readPatchSnapshotRefs(content: string): PatchSnapshotRef[] {
  try {
    const parsed = JSON.parse(content) as PatchResultJson
    if (!Array.isArray(parsed.files)) return []
    const refs: PatchSnapshotRef[] = []
    for (const raw of parsed.files) {
      if (!raw || typeof raw !== 'object') continue
      const f = raw as PatchFileJson
      if (typeof f.snapshotId === 'string' && f.snapshotId && typeof f.path === 'string') {
        refs.push({ path: f.path, id: f.snapshotId })
      }
    }
    return refs
  } catch {
    return []
  }
}

interface Props {
  resultContent: string
  /** 显式传入时跳过组件自身的一次存在性查询（测试/上层已批量查过时走这条） */
  snapshotsAvailable?: boolean
  /** §437：上层没做批量存在性查询时由卡片自查一次（显式传 snapshotsAvailable 时自动跳过） */
  selfCheck?: boolean
  snapshotUnconfirmed?: boolean
}

export function ApplyPatchActions({ resultContent, snapshotsAvailable, snapshotUnconfirmed = false, selfCheck }: Props) {
  const { t } = useI18n()
  const toast = useToast()
  const refs = readPatchSnapshotRefs(resultContent)
  const ids = refs.map((r) => r.id)
  const key = ids.join('|')

  // 上层没传可用性就自己查一次（本条消息一次 IPC，不是每条消息一次）。
  // 查不通时按"未确认"处理：按钮先不显示，避免用户点了才知道本机没这份快照。
  const [selfAvailable, setSelfAvailable] = useState(false)
  const [selfUnconfirmed, setSelfUnconfirmed] = useState(false)
  useEffect(() => {
    if (!selfCheck || snapshotsAvailable !== undefined || ids.length === 0) return
    let cancelled = false
    window.pocketai.snapshotsExist(ids).then((res) => {
      if (cancelled) return
      if (hasIpcFailed(res)) {
        setSelfUnconfirmed(true)
        setSelfAvailable(false)
        return
      }
      setSelfAvailable(res.existing.length === ids.length)
    }).catch(() => {
      if (!cancelled) setSelfUnconfirmed(true)
    })
    return () => { cancelled = true }
    // key 已经把 ids 的内容编进去了，用它当依赖避免每次渲染新数组导致重复查询
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, selfCheck, snapshotsAvailable])

  const available = snapshotsAvailable ?? selfAvailable
  const unconfirmed = snapshotUnconfirmed || selfUnconfirmed
  const [busy, setBusy] = useState(false)
  const [doneCount, setDoneCount] = useState<number | null>(null)
  const [failed, setFailed] = useState<Array<{ path: string; error: string }>>([])

  const restore = useCallback(async () => {
    setBusy(true)
    try {
      const res = await window.pocketai.restoreFileChanges(ids)
      if (hasIpcFailed(res)) {
        toast.error(ipcFailureText(res, t))
        return
      }
      setDoneCount(res.restored.length)
      setFailed(res.failed.map((f) => ({
        path: refs.find((r) => r.id === f.id)?.path ?? f.id,
        error: ipcFailureText(f.error, t)
      })))
      if (res.failed.length > 0) {
        toast.error(t('agent.fsWrite.batchPartial', { done: res.restored.length, failed: res.failed.length }))
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, t])

  if (refs.length === 0) return null
  if (unconfirmed) {
    return <div className="mt-2 text-xs text-base-muted">{t('agent.fsWrite.snapshotUnknown')}</div>
  }
  if (!available) {
    return <div className="mt-2 text-xs text-base-muted">{t('agent.fsWrite.snapshotMissing')}</div>
  }

  return (
    <div className="mt-2 flex flex-col gap-1">
      <button
        type="button"
        className="self-start rounded border border-base-border px-2 py-1 text-xs hover:bg-base-hover disabled:opacity-50"
        onClick={() => void restore()}
        disabled={busy}
      >
        {busy ? t('agent.fsWrite.restoring') : t('agent.fsWrite.restorePatch')}
      </button>
      {doneCount !== null && (
        <div className="text-xs text-base-muted">
          {t('agent.fsWrite.batchDone', { done: doneCount, failed: failed.length })}
        </div>
      )}
      {failed.map((f) => (
        <div key={f.path} className="text-xs text-base-danger">
          {f.path}: {f.error}
        </div>
      ))}
    </div>
  )
}

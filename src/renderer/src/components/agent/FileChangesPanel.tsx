// §437「执行边界与可回滚」：把本机尚未还原的文件写入聚合成一张卡，提供一键回滚。
// 聚合口径：fs.write 与 fs.apply_patch 留下的快照（快照上限 100 份，天然是近期窗口），
// 按创建时间倒序展示；shell / MCP 没有快照也没有反向操作，**不在此列**，界面明确标注不可回滚。
// 三道守卫（已消费 / 写入后被改过 / 路径越界或符号链接逃逸）在主进程逐笔生效，
// 这里只做"列出来 + 一次点击 + 把成功与失败分别说清楚"。
import { useCallback, useEffect, useState } from 'react'
import { useI18n } from '../../i18n'
import { useToast } from '../ToastProvider'
import { hasIpcFailed, ipcFailureText } from '../../utils/ipc'

export interface FileChangeEntry {
  id: string
  path: string
  createdAt: number
  prevExists: boolean
  bytes: number
}

interface Props {
  /** 消息数/会话 key 变化时重新拉一次清单（新写入发生后卡片要跟上） */
  reloadKey?: string
  /**
   * 显式注入清单：测试走这条，组件不发起 IPC，渲染可同步断言。
   * 传 undefined（不传）时才在挂载后自查；传空数组表示"已查过，没有变更"。
   */
  initialChanges?: FileChangeEntry[]
}

export function FileChangesPanel({ reloadKey, initialChanges }: Props) {
  const { t } = useI18n()
  const toast = useToast()
  const [changes, setChanges] = useState<FileChangeEntry[]>(initialChanges ?? [])
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [doneCount, setDoneCount] = useState<number | null>(null)
  const [failed, setFailed] = useState<Array<{ path: string; error: string }>>([])

  const load = useCallback(async () => {
    try {
      const res = await window.pocketai.listFileChanges()
      if (hasIpcFailed(res)) {
        setLoadFailed(true)
        return
      }
      setLoadFailed(false)
      setChanges(res.changes)
    } catch {
      setLoadFailed(true)
    }
  }, [])

  // 注入了清单就不自查：测试与上层已查过的场景都走这条，避免多余的 IPC。
  useEffect(() => {
    if (initialChanges !== undefined) return
    void load()
  }, [load, reloadKey, initialChanges])

  const restoreAll = useCallback(async () => {
    setBusy(true)
    setDoneCount(null)
    setFailed([])
    try {
      const res = await window.pocketai.restoreFileChanges(changes.map((c) => c.id))
      if (hasIpcFailed(res)) {
        toast.error(ipcFailureText(res, t))
        return
      }
      setDoneCount(res.restored.length)
      setFailed(res.failed.map((f) => ({
        path: changes.find((c) => c.id === f.id)?.path ?? f.id,
        error: ipcFailureText(f.error, t)
      })))
      if (res.failed.length > 0) {
        toast.error(t('agent.fsWrite.batchPartial', { done: res.restored.length, failed: res.failed.length }))
      }
      // 退成功后重新拉一次：已消费的快照会从清单里消失，剩下的就是没退成的那几笔
      await load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [changes, load, t, toast])

  // 回滚成功后重新拉清单会变成 0 项，但那次"退回几个/哪几个没退"的结算必须留着看得见——
  // 否则用户点完一键回滚，面板连人带结算一起消失，等于没告诉用户到底退没退成。
  if (changes.length === 0 && !loadFailed && doneCount === null) return null

  return (
    <section className="mb-4 rounded-lg border border-base-border bg-base-panel px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-medium">{t('agent.fsWrite.changesTitle')}</div>
        {changes.length > 0 && (
          <button
            type="button"
            className="rounded border border-base-border px-2 py-1 text-xs hover:bg-base-hover disabled:opacity-50"
            onClick={() => void restoreAll()}
            disabled={busy}
          >
            {busy
              ? t('agent.fsWrite.restoring')
              : t('agent.fsWrite.restoreAll', { count: changes.length })}
          </button>
        )}
      </div>

      {loadFailed && <div className="mt-1 text-xs text-base-muted">{t('agent.fsWrite.snapshotUnknown')}</div>}

      <ul className="mt-2 flex flex-col gap-1">
        {changes.map((c) => (
          <li key={c.id} className="flex items-center justify-between gap-3 text-xs">
            <span className="truncate" title={c.path}>
              {c.path}
            </span>
            <span className="shrink-0 text-base-muted">
              {c.prevExists ? t('agent.fsWrite.changeModified') : t('agent.fsWrite.changeCreated')}
              {' · '}
              {new Date(c.createdAt).toLocaleString()}
            </span>
          </li>
        ))}
      </ul>

      {doneCount !== null && (
        <div className="mt-2 text-xs text-base-muted">
          {t('agent.fsWrite.batchDone', { done: doneCount, failed: failed.length })}
        </div>
      )}
      {failed.map((f) => (
        <div key={f.path} className="mt-1 text-xs text-base-danger">
          {f.path}: {f.error}
        </div>
      ))}

      <div className="mt-2 border-t border-base-border pt-2 text-xs text-base-muted">
        {t('agent.fsWrite.changesScope')}
      </div>
    </section>
  )
}

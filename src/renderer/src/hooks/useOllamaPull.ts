// Ollama 模型拉取共用 hook：设置页 OllamaPanel 与管家页推荐卡片共用
// 同一条拉取链路（主进程全局单例，同一时刻只允许一个拉取任务）。
// 封装：事件订阅/清理、并发与空名守卫、成功回调、错误复位；组件卸载不中断后台拉取。
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { OllamaLiveness, OllamaPullEvent } from '../../../shared/types'
import { hasIpcFailed, logIpcError } from '../utils/ipc'
import { errText } from '../utils/error'

/** 推荐卡片拉取按钮的派生状态（纯函数，供 UI 与单测共用） */
export type PickPullState = 'installed' | 'busy-other' | 'pulling' | 'disabled' | 'pullable'

export function pickPullState(args: {
  installed: boolean
  ollamaLiveness: OllamaLiveness
  pulling: string | null
  model: string
}): PickPullState {
  // 已装优先：极端情况下事件残留/同名任务进行中也不展示拉取态
  if (args.installed) return 'installed'
  if (args.pulling === args.model) return 'pulling'
  if (args.pulling !== null) return 'busy-other'
  // §380：`!== 'up'`（不是 `=== 'down'`）——这一格只回答"能不能点"，探测没成功时照样点不动。
  // 至于屏上那句话怎么说（「未运行」还是「状态未知」），由调用方按三态各自表态，不在这里折成一档。
  if (args.ollamaLiveness !== 'up') return 'disabled'
  return 'pullable'
}

/**
 * 拉取中的模型名是**全局唯一**的（主进程全局单例，第二发会掐掉第一发）。
 * 旧实现放在 useState 里，设置页与管家页各持一份 ⇒ 两边都以为自己能拉，实际互相中止。
 * 这里提到模块级 store，所有实例共享同一份 pulling，useSyncExternalStore 订阅变更。
 */
const pullStore = (() => {
  let pulling: string | null = null
  const listeners = new Set<() => void>()
  return {
    get: (): string | null => pulling,
    set: (value: string | null): void => {
      if (pulling === value) return
      pulling = value
      for (const l of listeners) l()
    },
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        // 不能因为"没有界面在看"就清空：主进程拉取是全局单例且仍在跑。
        // 旧写法会让新挂载的界面以为空闲，第二发拉取掐掉第一发。
        // pulling 只由 pull 的终态（或主进程终态事件）清除。
      }
    }
  }
})()

/** 仅供测试夹具在用例间复位共享 store；生产路径不得调用（会误清正在跑的全局拉取）。 */
export function resetOllamaPullStoreForTests(): void {
  pullStore.set(null)
}

export interface UseOllamaPullOptions {
  /** 拉取成功完成（pull 返回 ok）时回调，参数为模型名；调用方各自刷新 UI */
  onDone?: (model: string) => void
  /** 拉取失败（IPC !ok 或 reject）时回调，参数为模型名与已拼前缀的错误信息 */
  onError?: (model: string, message: string) => void
}

export function useOllamaPull(opts?: UseOllamaPullOptions) {
  // 跨实例共享：设置页与管家页看到的 pulling 是同一份，不会各自放行并发拉取
  const pulling = useSyncExternalStore(pullStore.subscribe, pullStore.get, pullStore.get)
  const [pullEvt, setPullEvt] = useState<OllamaPullEvent | null>(null)
  const [error, setError] = useState('')
  // §267：那颗 ✕ 没送到主进程时要说一句——下载还在走，而界面以前连 console 都不留
  // （`abortOllamaPull` 走 safeHandle，失败是**已 resolve 的 `{ok:false}`**，那条 `.catch(reportIpcError(...))` 接不到它）
  const [stopUnread, setStopUnread] = useState<{ error?: string } | null>(null)
  // 回调放 ref，事件订阅只需挂载一次，不因调用方回调变化重订阅
  const onDoneRef = useRef<UseOllamaPullOptions['onDone']>(opts?.onDone)
  onDoneRef.current = opts?.onDone
  const onErrorRef = useRef<UseOllamaPullOptions['onError']>(opts?.onError)
  onErrorRef.current = opts?.onError

  useEffect(() => {
    const off = window.pocketai.onOllamaPullEvent((e) => setPullEvt(e))
    return off
  }, [])

  /** @returns 是否拉取成功（调用方据此清空输入框/弹 toast） */
  const pull = useCallback(async (model: string): Promise<boolean> => {
    const name = model.trim()
    // 直接读共享 store 的当前值（不是 render 快照）：两个实例同一 tick 调用也只有一个能拿到 null
    if (!name || pullStore.get() !== null) return false
    setError('')
    pullStore.set(name)
    setPullEvt({ model: name, status: '', percent: 0, done: false })
    try {
      const r = await window.pocketai.pullOllamaModel(name)
      if (r.ok) {
        onDoneRef.current?.(name)
        return true
      }
      const msg = `${name}: ${r.error ?? 'pull failed'}`
      setError(msg)
      onErrorRef.current?.(name, msg)
      return false
    } catch (e) {
      // IPC 层 reject（主进程异常/通道失败）：必须复位 pulling，否则按钮永久卡在拉取中
      const msg = `${name}: ${errText(e)}`
      setError(msg)
      onErrorRef.current?.(name, msg)
      return false
    } finally {
      pullStore.set(null)
      // §267：这一发落定了 ⇒ "可能还在继续"到点，那句必须跟着作废（§266 同一条反向纪律）
      setStopUnread(null)
    }
  }, [])

  const abort = useCallback((): void => {
    window.pocketai.abortOllamaPull()
      .then((r) => {
        if (hasIpcFailed(r)) {
          setStopUnread({ error: r.error })
          return
        }
        setStopUnread(null)
      })
      .catch((e: unknown) => {
        setStopUnread({ error: errText(e, '') })
        logIpcError('ollama.abortPull', e)
      })
  }, [])

  return { pulling, pullEvt, error, pull, abort, stopUnread }
}

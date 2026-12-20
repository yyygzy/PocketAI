// 代码块展开态记忆：与 code-collapse 同构——主进程只存取（app_config），渲染端缓存并订阅。
//
// 只记用户手动展开/收起过的块（按「语言+内容」指纹）；默认折叠规则仍由阈值决定。
// 快照用不可变对象替换 + 版本号做 useSyncExternalStore 的原始值快照，
// 这样启动异步加载完成、或同内容块在别处被切换时，已挂载的块能重判。

import { logIpcError } from './utils/ipc'

/** 与主进程上限保持一致 */
export const MAX_CODE_BLOCK_STATE_ENTRIES = 500

let states: Record<string, boolean> = {}
let version = 0
const listeners = new Set<() => void>()
let loadError: string | null = null

function notify(): void {
  version++
  for (const l of [...listeners]) l()
}

/** useSyncExternalStore 的快照函数（返回版本号，变化即重渲染） */
export function codeBlockStateVersion(): number {
  return version
}

export function subscribeCodeBlockState(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 记忆的展开态：true=用户展开过，false=用户收起过，undefined=没记忆（按默认阈值） */
export function getCodeBlockOverride(key: string): boolean | undefined {
  return Object.prototype.hasOwnProperty.call(states, key) ? states[key] : undefined
}

/** 启动时记忆读取失败的错误信息（读不到就按默认阈值折叠，不阻断渲染） */
export function getCodeBlockLoadError(): string | null {
  return loadError
}

/** 归一化主进程返回的记忆表：只留布尔值，超限保留最近的（与主进程同口径） */
export function applyCodeBlockStates(raw: unknown): void {
  const next: Record<string, boolean> = {}
  if (raw && typeof raw === 'object') {
    const entries = Object.entries(raw as Record<string, unknown>).filter(
      (pair): pair is [string, boolean] => typeof pair[1] === 'boolean'
    )
    for (const [k, v] of entries.slice(-MAX_CODE_BLOCK_STATE_ENTRIES)) next[k] = v
  }
  states = next
  notify()
}

/** 记住用户对某个代码块的手动展开/收起选择（先更新本地快照，再异步落主进程） */
export function rememberCodeBlockState(key: string, expanded: boolean): void {
  if (states[key] === expanded) return
  states = { ...states, [key]: expanded }
  notify()
  void window.pocketai
    .setCodeBlockState(key, expanded)
    .catch((e) => logIpcError('setCodeBlockState', e))
}

/** 清空内存快照（测试隔离用；不写主进程） */
export function resetCodeBlockStates(): void {
  states = {}
  loadError = null
  notify()
}

/** 启动时拉取记忆（失败沿用空表：默认折叠规则不受影响） */
export async function loadCodeBlockStates(): Promise<void> {
  try {
    const r = await window.pocketai.getCodeBlockStates()
    if (r.ok && r.data) {
      applyCodeBlockStates(r.data)
      loadError = null
    } else {
      loadError = r.error ?? 'failed'
    }
  } catch (e) {
    logIpcError('loadCodeBlockStates', e)
    loadError = String(e)
  }
}

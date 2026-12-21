// MCP 连接监督器：周期性 ping 已运行的 server，传输级失败按指数退避重启。
// 与 stdio 进程退出重启（handleExit）和 HTTP SSE 自带重连互补：这里专门兜住
// 「进程还活着 / SSE 还连着，但连接其实已经死了」这种没人报警的形状。
// 纯调度逻辑：只依赖注入的回调，不碰 DB / IPC / 传输实现，便于单测。

import { McpTransportError } from './json-rpc'

/** 心跳周期（ms） */
export const HEARTBEAT_INTERVAL_MS = 30_000
/** 单次 ping 超时（ms）；调用方（manager）据此传给 client.request */
export const PING_TIMEOUT_MS = 5_000
/** 退避阶梯：1s → 2s → 4s → 8s → 16s → 30s（之后一直封顶在 30s） */
export const BACKOFF_SCHEDULE_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const
/** 退避上限（ms），与阶梯最后一项保持一致，供测试/外部引用 */
export const MAX_BACKOFF_MS = 30_000
/** 抖动幅度：实际延迟在基准值的 ±20% 内，避免多台 server 同时重试形成尖峰 */
export const BACKOFF_JITTER_RATIO = 0.2

/** manager 注入的回调集合 */
export interface McpConnectionSupervisorCallbacks {
  /** 对指定 server 发一次带超时的 ping */
  ping: (id: string) => Promise<void>
  /** 重建连接（stop + doStart，会重跑 DNS/站点校验） */
  restart: (id: string) => Promise<void>
  /** 该 server 当前是否处于可 ping 的运行状态 */
  isRunning: (id: string) => boolean
  /** 当前运行表中的 server id */
  getServerIds: () => string[]
}

interface ServerState {
  /** 已连续失败的次数，决定下一次退避档位 */
  attempt: number
  /** 等待重启的定时器 */
  timer?: NodeJS.Timeout
  /** 重启进行中标志（与 token 双重防止重叠重启） */
  restarting: boolean
  /** 每次 stop / 重启取消时自增，让旧回调失效 */
  restartToken: number
}

/** 计算单次退避延迟：阶梯封顶 + ±20% 抖动 */
function backoffDelay(attempt: number): number {
  const base = BACKOFF_SCHEDULE_MS[Math.min(attempt, BACKOFF_SCHEDULE_MS.length - 1)]!
  const jitter = 1 + (Math.random() * 2 - 1) * BACKOFF_JITTER_RATIO
  return Math.round(base * jitter)
}

export class McpConnectionSupervisor {
  private timer: NodeJS.Timeout | null = null
  private states = new Map<string, ServerState>()
  private stopped = true

  constructor(private readonly cb: McpConnectionSupervisorCallbacks) {}

  /** 启动周期心跳（幂等） */
  start(): void {
    if (this.timer) return
    this.stopped = false
    this.timer = setInterval(() => void this.tick(), HEARTBEAT_INTERVAL_MS)
    // 心跳不该让 Electron 主进程在只剩 this timer 时无法退出
    this.timer.unref?.()
  }

  /** 停止心跳并取消所有在途 ping 的后续动作、所有退避定时器 */
  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    // 只取消定时器/令牌，不清 attempt：stop→start 之间若刚好夹着一次受控重启，
    // 退避档位要延续到下一次成功 ping，避免失败循环被一次内部停机洗成 1s 重新开始。
    for (const state of this.states.values()) {
      if (state.timer) {
        clearTimeout(state.timer)
        state.timer = undefined
      }
      state.restarting = false
      state.restartToken++
    }
  }

  /** 取消单台 server 的退避/在途重启（停止或删除该 server 时调用） */
  cancel(id: string): void {
    const state = this.states.get(id)
    if (!state) return
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
    state.restarting = false
    state.restartToken++
    // 不复位 attempt：退避档位只由一次成功 ping 清零（受控重启也走这里）
  }

  /** 单轮心跳：只 ping 仍在运行的 server */
  private tick(): void {
    if (this.stopped) return
    for (const id of this.cb.getServerIds()) {
      if (this.stopped) return
      if (!this.cb.isRunning(id)) continue
      void this.pingOne(id)
    }
  }

  private stateOf(id: string): ServerState {
    let state = this.states.get(id)
    if (!state) {
      state = { attempt: 0, restarting: false, restartToken: 0 }
      this.states.set(id, state)
    }
    return state
  }

  private async pingOne(id: string): Promise<void> {
    const state = this.stateOf(id)
    // 已在退避等待或正在重启：本轮跳过，避免重叠重启
    if (state.timer || state.restarting) return
    try {
      await this.cb.ping(id)
      // 成功才复位退避档位；重启本身不复位
      state.attempt = 0
    } catch (e) {
      // 停止后到达的失败一律忽略；server 已停机也不再安排重启
      if (this.stopped || !this.cb.isRunning(id)) return
      // 只有传输级失败才算连接死亡；鉴权（401/403，kind='auth'）与业务错误一律不重启
      if (!(e instanceof McpTransportError) || e.kind === 'auth') return
      this.scheduleRestart(id, state)
    }
  }

  /** 安排一次带抖动的退避重启 */
  private scheduleRestart(id: string, state: ServerState): void {
    if (this.stopped || state.timer || state.restarting) return
    const delay = backoffDelay(state.attempt)
    state.attempt = Math.min(state.attempt + 1, BACKOFF_SCHEDULE_MS.length - 1)
    const token = state.restartToken
    state.timer = setTimeout(() => {
      state.timer = undefined
      if (this.stopped || token !== state.restartToken || !this.cb.isRunning(id)) return
      state.restarting = true
      void this.cb.restart(id)
        .catch(() => {
          // 重启失败不冒泡：下一次成功 ping 会复位档位，失败则继续按退避重试
        })
        .finally(() => {
          if (token !== state.restartToken) return
          state.restarting = false
          // 重启后复核：已不在运行就撤掉该 server 的退避状态，等用户/其他路径重新拉起
          if (!this.cb.isRunning(id)) this.cancel(id)
        })
    }, delay)
    state.timer.unref?.()
  }
}

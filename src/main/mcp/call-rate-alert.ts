// MCP 异常调用频率检测（U-08 收尾）。
//
// 这是**告警**不是闸门：不阻断任何调用，只把"这个 server 突然被高频调用/同一工具
// 被反复调用"变成一条可见事件。进程内滑动窗口，重启即清零——与 dry-run 用的
// outbound-metrics 累计计数互不干扰（那是全等断言用的，这里是行为异常检测）。
//
// 三条硬边界：
//  1) 事件体不含 server 自报的工具名/描述：同一工具用名字的 sha256 前 8 位指代；
//  2) 每个 server × 类型在窗口内只告警一次（去重），不刷屏；
//  3) 时钟与阈值可注入——CI 用假时钟把一分钟压成几毫秒，真机零依赖。
import { createHash } from 'node:crypto'
import type { McpCallRateAlert } from '../../shared/types'

export const RATE_WINDOW_MS = 60_000
/** 窗口内总调用超过该值 → volume 告警 */
export const DEFAULT_VOLUME_THRESHOLD = 30
/** 窗口内同一工具调用超过该值 → repeat 告警 */
export const DEFAULT_REPEAT_THRESHOLD = 10

interface Sample {
  at: number
  toolDigest: string
}

interface ServerState {
  samples: Sample[]
  /** 上次告警时间（按 kind 分开），用于窗口内去重 */
  lastAlertAt: Record<'volume' | 'repeat', number | null>
}

const DEFAULTS = {
  now: () => Date.now(),
  windowMs: RATE_WINDOW_MS,
  volumeThreshold: DEFAULT_VOLUME_THRESHOLD,
  repeatThreshold: DEFAULT_REPEAT_THRESHOLD
}

type Options = Partial<typeof DEFAULTS>

const states = new Map<string, ServerState>()

/** 工具名 → 短哈希（外部输入只经此函数进事件/日志） */
export function toolDigest(name: string): string {
  return createHash('sha256').update(String(name ?? '')).digest('hex').slice(0, 8)
}

/** 清掉窗口外的样本；返回当前样本数组（原地过滤，避免每次 map 分配） */
function prune(state: ServerState, cutoff: number): Sample[] {
  let drop = 0
  while (drop < state.samples.length && state.samples[drop]!.at <= cutoff) drop++
  if (drop > 0) state.samples.splice(0, drop)
  return state.samples
}

/**
 * 记录一次调用；超阈值且该类型在窗口内尚未告警时返回告警事件，否则 null。
 * 事件体只含本机 serverId 与哈希摘要，绝不含 server 自报文本。
 */
export function noteMcpCallForRateAlert(
  serverId: string,
  toolName: string,
  opts: Options = {}
): McpCallRateAlert | null {
  const { now, windowMs, volumeThreshold, repeatThreshold } = { ...DEFAULTS, ...opts }
  const at = now()
  const digest = toolDigest(toolName)
  let state = states.get(serverId)
  if (!state) {
    state = { samples: [], lastAlertAt: { volume: null, repeat: null } }
    states.set(serverId, state)
  }
  const samples = prune(state, at - windowMs)
  samples.push({ at, toolDigest: digest })

  const canAlert = (kind: 'volume' | 'repeat'): boolean => {
    const last = state!.lastAlertAt[kind]
    return last === null || at - last >= windowMs
  }

  // repeat 优先：同一工具被反复打比"总量大"更能说明失控（如循环重试）。
  const perTool = samples.filter((s) => s.toolDigest === digest).length
  if (perTool > repeatThreshold && canAlert('repeat')) {
    state.lastAlertAt.repeat = at
    return {
      at,
      serverId,
      kind: 'repeat',
      windowMs,
      count: perTool,
      threshold: repeatThreshold,
      toolDigest: digest
    }
  }
  if (samples.length > volumeThreshold && canAlert('volume')) {
    state.lastAlertAt.volume = at
    return { at, serverId, kind: 'volume', windowMs, count: samples.length, threshold: volumeThreshold }
  }
  return null
}

/** 仅供测试：清空进程内窗口状态（生产不要调用——会把去重记忆抹掉） */
export function resetCallRateAlertStateForTest(): void {
  states.clear()
}

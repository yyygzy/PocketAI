// 覆盖 src/main/mcp/connection-supervisor.ts：心跳、退避阶梯、成功复位、
// 非传输/鉴权错误不重启、stop 取消定时器。
// 策略：vi.useFakeTimers + 固定 Math.random=0.5（抖动系数恰好为 1），
// 手动触发 tick 并只推进退避时间，断言精确、不依赖真实等待。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  McpBusinessError,
  McpTransportError
} from '../src/main/mcp/json-rpc'
import {
  BACKOFF_SCHEDULE_MS,
  HEARTBEAT_INTERVAL_MS,
  MAX_BACKOFF_MS,
  McpConnectionSupervisor,
  type McpConnectionSupervisorCallbacks
} from '../src/main/mcp/connection-supervisor'

type Ping = McpConnectionSupervisorCallbacks['ping']

function makeSupervisor(ping: Ping, restart: McpConnectionSupervisorCallbacks['restart']) {
  return new McpConnectionSupervisor({
    ping,
    restart,
    isRunning: () => true,
    getServerIds: () => ['s1']
  })
}

/** 手动触发一轮心跳（周期定时器在用例里清掉，避免 30s 间隔干扰精确断言） */
async function heartbeat(sup: McpConnectionSupervisor): Promise<void> {
  ;(sup as unknown as { tick(): void }).tick()
  await vi.advanceTimersByTimeAsync(0)
}

/** 启动后移除周期定时器，后续只由 heartbeat() 驱动 */
function startManual(sup: McpConnectionSupervisor): void {
  sup.start()
  vi.clearAllTimers()
}

describe('McpConnectionSupervisor', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('连续传输级失败按 1s→2s→4s→8s→16s→30s 退避，封顶 30s', async () => {
    const ping = vi.fn().mockRejectedValue(new McpTransportError('network', '连接已失效'))
    const restart = vi.fn().mockResolvedValue(undefined)
    const sup = makeSupervisor(ping, restart)
    startManual(sup)
    expect(BACKOFF_SCHEDULE_MS[BACKOFF_SCHEDULE_MS.length - 1]).toBe(MAX_BACKOFF_MS)

    // 多跑一轮验证封顶后仍是 30s
    for (let i = 0; i <= BACKOFF_SCHEDULE_MS.length; i++) {
      const expected = BACKOFF_SCHEDULE_MS[Math.min(i, BACKOFF_SCHEDULE_MS.length - 1)]!
      await heartbeat(sup)
      await vi.advanceTimersByTimeAsync(expected - 1)
      expect(restart).toHaveBeenCalledTimes(i)
      await vi.advanceTimersByTimeAsync(1)
      expect(restart).toHaveBeenCalledTimes(i + 1)
      expect(restart).toHaveBeenLastCalledWith('s1')
    }
  })

  it('成功 ping 后把退避档位复位到 1s', async () => {
    const ping = vi.fn<Ping>()
      .mockRejectedValueOnce(new McpTransportError('timeout', '第一次超时'))
      .mockRejectedValueOnce(new McpTransportError('timeout', '第二次超时'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new McpTransportError('network', '再次失败'))
    const restart = vi.fn().mockResolvedValue(undefined)
    const sup = makeSupervisor(ping, restart)
    startManual(sup)

    await heartbeat(sup)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(restart).toHaveBeenCalledTimes(1)

    await heartbeat(sup)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(restart).toHaveBeenCalledTimes(2)

    await heartbeat(sup)
    expect(vi.getTimerCount()).toBe(0) // 成功不安排重启

    await heartbeat(sup)
    await vi.advanceTimersByTimeAsync(999)
    expect(restart).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(restart).toHaveBeenCalledTimes(3)
  })

  it('非传输错误与鉴权错误（401/403）不触发重启', async () => {
    const ping = vi.fn<Ping>()
      .mockRejectedValueOnce(new Error('业务失败'))
      .mockRejectedValueOnce(new McpBusinessError(-32601, 'method not found'))
      .mockRejectedValueOnce(new McpTransportError('auth', 'HTTP 401'))
    const restart = vi.fn().mockResolvedValue(undefined)
    const sup = makeSupervisor(ping, restart)
    startManual(sup)

    for (let i = 0; i < 3; i++) {
      await heartbeat(sup)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(restart).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    }
  })

  it('stop() 取消周期定时器与在途退避定时器', async () => {
    const ping = vi.fn().mockRejectedValue(new McpTransportError('network', '断线'))
    const restart = vi.fn().mockResolvedValue(undefined)
    const sup = makeSupervisor(ping, restart)
    sup.start()

    // 由真实周期定时器触发一轮心跳，确认 start() 确实挂了定时器
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS)
    expect(ping).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(2) // 1 个心跳 interval + 1 个退避 timeout

    sup.stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(restart).not.toHaveBeenCalled()
  })
})

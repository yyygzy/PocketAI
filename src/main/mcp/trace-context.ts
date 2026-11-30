// W3C Trace Context 生成（U-08 收尾：traceparent 跨进程串联）。
//
// 目标：把「本机 run → MCP Server（→ 下游 API）」的调用链用同一个 trace 串起来。
// 做法是从 run 的 requestId **确定性派生**出合法的 W3C trace-id：
//  - 同一 run 的多次工具调用共享同一个 trace-id（派生是纯函数）；
//  - 落库的 trace_id 与发给 server 的 `traceparent` 首段完全一致，
//    server 侧日志里看到的 trace-id 拿回来就能直接对上，不用再算哈希。
// requestId 是 crypto.randomUUID()（36 位带连字符），不满足 W3C「32 位小写 hex」
// 的 trace-id 语法，所以派生：sha256(requestId) 前 32 位。uuid 碰撞空间下
// 全零 trace-id 不可能出现（W3C 禁止全零），不做防御检查。
//
// span-id 每次调用随机（16 位 hex）：同 run 的不同调用是不同 span，挂在同一 trace 下。
// stdio 传输没有 HTTP 头通道，traceparent 只能发给 http server；stdio 的调用
// 链路只落库 trace-id（manager.callTool 事件），两端对账靠这条记录。

import { createHash, randomBytes } from 'node:crypto'

/** 从 run 的 requestId 派生 W3C trace-id（32 位小写 hex；同一 run 恒定） */
export function w3cTraceIdFromRequestId(requestId: string): string {
  return createHash('sha256').update(requestId, 'utf8').digest('hex').slice(0, 32)
}

/**
 * 组装 `traceparent` 头值（版本 00、flags 01＝recorded）。
 * 无 run 上下文（面板试运行、启动期调用）返回 null —— 调用方按「无 trace」处理：
 * 不发头、落库 null。
 */
export function w3cTraceparent(requestId: string | null): string | null {
  if (!requestId) return null
  const traceId = w3cTraceIdFromRequestId(requestId)
  return `00-${traceId}-${randomBytes(8).toString('hex')}-01`
}

// run 级异步上下文（U-08 第一步）。
//
// 解决的问题：MCP 工具调用记录要能把"同一次 Agent run 的多次调用"串起来
// （U-08 验收 1 的 trace ID），但 requestId 到 registry.execute → mcpManager.callTool
// 隔着两层签名，逐层透传要改一串调用点。AsyncLocalStorage 让工具执行段
// （engine.executeWithTimeout 包裹处）自动携带当前 requestId，任何深度的
// await 链（含 MCP 请求）都能读回；无上下文（面板试运行、启动期调用）读出 null。
//
// 先例：dry-run-scope 与 local-slot 用同一机制限定/传递 run 级状态。
// 注意：setTimeout 裸回调不在 ALS 上下文里——工具执行都在 await 链内，不受影响。
import { AsyncLocalStorage } from 'node:async_hooks'

interface RunContextState {
  requestId: string
}

const storage = new AsyncLocalStorage<RunContextState>()

/** 在指定 run 上下文里执行；嵌套 run（委派子任务）自然覆盖为子 run 自己的 requestId */
export function withRunContext<T>(requestId: string, fn: () => T): T {
  return storage.run({ requestId }, fn)
}

/** 当前异步链所属的 run（无上下文返回 null——调用方按"无 trace"落库） */
export function currentRequestId(): string | null {
  return storage.getStore()?.requestId ?? null
}

// 渲染端冷启动打点（U-12⑤）：与主进程 boot-perf（[perf] 日志）同一报告口径。
//
// 时标起点 = 本模块求值时刻。main.tsx 把本模块放在 import 首位，
// 因此 T0 早于 App 等大模块的求值——第一个 mark 的差值即包含渲染 bundle 的模块求值耗时。
// 事件去两处：
// - performance.mark（DevTools Performance 面板可见）
// - window.pocketai.reportPerf → 主进程 recordPerf 环形缓冲（数据健康面板）；
//   label 以 boot: 开头的事件同时被 PERF_EVENT handler 写入 [perf] 日志流，
//   scripts/boot-perf-summary.mjs 汇总时与主进程打点同表输出。
import { reportIpcError } from './ipc'

const RENDERER_T0 = performance.now()

export function markRendererBoot(label: string): void {
  const ms = Math.round(performance.now() - RENDERER_T0)
  try {
    performance.mark(`boot:${label}`)
  } catch {
    /* 老内核无 performance.mark 时仅丢失 DevTools 标记，不影响上报 */
  }
  // 桥缺失（preload 未注入）时只留本地 mark，不上报；
  // 上报失败走 reportIpcError 留一条诊断（§217 闸门：catch 面不许空体咽错）
  try {
    void window.pocketai?.reportPerf(`boot:${label}`, ms)?.catch(reportIpcError(`boot.reportPerf:${label}`))
  } catch {
    /* 桥整体缺失时 catch 面不会经过，本地 mark 已留 */
  }
  // eslint-disable-next-line no-console -- 打点本身即目的：DevTools 控制台即时可见
  console.info(`[perf][renderer] ${label}: ${ms}ms`)
}

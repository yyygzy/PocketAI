// scripts/boot-perf-summary.mjs 的类型面（.mjs 不参与 tsc 检查，但用例要 import 它，
// 所以手写一份 .d.mts 让类型对得上——这份只声明解析函数，不声明 CLI 那半）。
export declare const SESSION_START_LABEL: string

export interface BootMark {
  label: string
  ms: number
}

export interface BootSession {
  /** 该会话首条打点的时间戳（日志行前缀，YYYY-MM-DD HH:mm:ss） */
  start: string
  marks: BootMark[]
}

export function parseBootSessions(lines: string[]): BootSession[]

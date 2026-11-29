// scripts/test-full.mjs 的类型面（.mjs 不参与 tsc 检查，但用例要 import 它的保留上限函数，
// 所以手写一份 .d.mts；CLI 主流程那半不声明）。
export declare const KEEP_MAX_DIRS: number

export interface PruneResult {
  kept: string[]
  removed: string[]
}

/** 清掉超过 KEEP_MAX_DIRS 的 pocketai-test-full-* 旧目录；base 可注入以便单测用隔离临时根 */
export function pruneKeptDirs(base?: string, max?: number): PruneResult

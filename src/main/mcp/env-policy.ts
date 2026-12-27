// MCP 子进程 env 合并策略（M8）
//
// 旧写法 `{ ...process.env, ...record.env }` 让用户配置覆盖了 PATH / NODE_OPTIONS /
// LD_PRELOAD 等：导入一份配置就等于改了子进程的动态链接器与命令查找路径。
// 新口径（失败关闭 + 安全值后置）：
//   1. 用户配置先写，危险键直接丢弃；
//   2. 应用侧 process.env 覆盖（应用自身环境是可信基准）；
//   3. safetyOverrides 最后写入（venv PATH / Python UTF-8 等应用侧安全值）。
// 这样 needsCmdShim 与实际 spawn 用的是同一份 PATH 判断结果。
import { isDangerousMcpEnvKey } from '../../shared/mcp-env-policy'

/** 丢弃用户配置里的危险键，保留普通业务变量 */
export function sanitizeMcpEnv(
  userEnv: Record<string, string> | null | undefined
): Record<string, string> {
  const out: Record<string, string> = Object.create(null)
  for (const [k, v] of Object.entries(userEnv ?? {})) {
    if (isDangerousMcpEnvKey(k)) continue
    out[k] = v
  }
  return out
}

/** 大小写不敏感取值（Windows 上 PATH / Path 混用） */
export function envValue(env: Record<string, string | undefined>, key: string): string | undefined {
  const target = key.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target) return v
  }
  return undefined
}

function setEnvKey(
  out: Record<string, string>,
  key: string,
  value: string,
  caseInsensitive: boolean
): void {
  if (caseInsensitive) {
    const lower = key.toLowerCase()
    for (const existing of Object.keys(out)) {
      if (existing !== key && existing.toLowerCase() === lower) delete out[existing]
    }
  }
  out[key] = value
}

/**
 * 合并 env：用户配置 → 应用环境 → 安全覆盖（后者优先）。
 * safetyOverrides 由应用侧构造，不做危险键过滤（venv 需要写 PATH）。
 *
 * V4-Iter-597：Windows 环境变量名大小写不敏感，process.env 常见 `Path` 而安全覆盖写 `PATH`，
 * 旧实现按大小写敏感对象合并会产出 `Path`+`PATH` 两个键，envValue 取到的是排在前面的系统值、
 * 实际 spawn 的环境块也取决于 libuv/Windows 去重顺序。win32 下同名（忽略大小写）只保留最后写入的键。
 */
export function mergeMcpEnv(
  userEnv: Record<string, string> | null | undefined,
  safetyOverrides: Record<string, string> = {},
  baseEnv: Record<string, string | undefined> = process.env,
  platform: string = process.platform
): Record<string, string> {
  const caseInsensitive = platform === 'win32'
  const out: Record<string, string> = Object.create(null)
  for (const [k, v] of Object.entries(sanitizeMcpEnv(userEnv))) {
    setEnvKey(out, k, v, caseInsensitive)
  }
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) setEnvKey(out, k, v, caseInsensitive)
  }
  for (const [k, v] of Object.entries(safetyOverrides)) {
    if (v !== undefined) setEnvKey(out, k, v, caseInsensitive)
  }
  return out
}

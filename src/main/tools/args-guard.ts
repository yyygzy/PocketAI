// 工具参数前置校验闸：把"枚举 / 范围 / 整数"这类纯本地约束在 execute 最前面一次拦掉。
//
// 背景：engine.ts 的 validateToolArguments 是主链统一闸，但它只按 schema 拦，且不少工具
// 的 schema 没写 minimum/maximum/enum；同时 execute 里原有的业务校验排在外部状态探测
// （Server 可用性、工作目录配置、特性开关）或重型计算（全仓扫描）之后——模型传错参数时
// 先看到"没有 Server / 未启用 / 文件不存在"，永远看不到"参数错在哪"。
//
// 这里提供 execute 入口可直接调用的最小原语：只依赖入参、不碰任何外部状态、不做静默
// 夹取或默认值扩展。非法一律抛错，文案带"收到 X / 应该是 Y"，让模型据此自行修正。
// 与 engine 闸的关系：主链调用方通常已被 engine 闸按 schema 拦过一层；这里的闸覆盖
// 直接 execute 的旁路（测试、内部调用）以及 schema 未声明约束的字段，二者不冲突。

/** 枚举：value 必须是 allowed 之一（不trim、不做大小写容错——避免悄悄替模型改主意） */
export function requireEnum(value: unknown, allowed: readonly string[], label: string): string {
  const s = value === undefined || value === null ? '' : String(value).trim()
  if (!allowed.includes(s)) {
    throw new Error(`${label} 必须是 ${allowed.join(' / ')} 之一；收到 ${JSON.stringify(value)}`)
  }
  return s
}

/** 闭区间数字：越界直接拒绝，不夹取 */
export function requireRange(
  value: unknown,
  min: number,
  max: number,
  label: string,
  opts: { integer?: boolean; optional?: boolean; default?: number } = {}
): number {
  if ((value === undefined || value === null || value === '') && opts.optional) {
    return opts.default as number
  }
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error(`${label} 必须是数字；收到 ${JSON.stringify(value)}`)
  if (opts.integer && !Number.isInteger(n)) {
    throw new Error(`${label} 必须是整数；收到 ${JSON.stringify(value)}`)
  }
  if (n < min || n > max) throw new Error(`${label} 必须在 ${min}-${max} 之间；收到 ${JSON.stringify(value)}`)
  return n
}

/** 非空字符串 */
export function requireNonEmpty(value: unknown, label: string): string {
  const s = value === undefined || value === null ? '' : String(value).trim()
  if (!s) throw new Error(`${label} 不能为空；收到 ${JSON.stringify(value)}`)
  return s
}

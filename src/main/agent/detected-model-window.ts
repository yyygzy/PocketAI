// P1-2：本地模型真实上下文窗口探测结果的同步登记表。
//
// 为什么单独一层：窗口解析（resolveContextWindow）在引擎/对话主链路上是同步的，
// 而能力探测（model-capability-cache）是异步且带 DB / 出网依赖。把「探测结果」放进
// 这个零依赖登记表，同步读的人不用把网络与仓储依赖拖进 model-window-prefs，
// 也避免测试里为了读一个窗口而被迫桩掉整条出网链。
//
// 写入方：model-capability-cache 探测成功时 setDetectedModelWindow；失效时 clear。
// 读取方：model-window-prefs.resolveContextWindow；没有值时懒触发一次后台探测。
const detected = new Map<string, number>()

type ProbeTrigger = (providerId: string, model: string) => void
let probeTrigger: ProbeTrigger | null = null

function keyOf(providerId: string, model: string): string {
  return `${providerId}::${model}`
}

/** 登记一台模型探测到的真实窗口；传 null/非法值表示清除（不留下旧证据） */
export function setDetectedModelWindow(
  providerId: string,
  model: string,
  tokens: number | null | undefined
): void {
  if (!providerId || !model) return
  const key = keyOf(providerId, model)
  if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) {
    detected.set(key, Math.floor(tokens))
  } else {
    detected.delete(key)
  }
}

/** 同步读探测到的窗口；没有探测结果返回 undefined（调用方走保守默认） */
export function getDetectedModelWindow(providerId: string, model: string): number | undefined {
  if (!providerId || !model) return undefined
  return detected.get(keyOf(providerId, model))
}

/** 能力缓存失效时同步清掉登记（带 provider 清该 provider，带 model 再收窄到一台） */
export function clearDetectedModelWindows(providerId?: string, model?: string): void {
  if (!providerId) {
    detected.clear()
    return
  }
  const prefix = `${providerId}::`
  for (const key of [...detected.keys()]) {
    if (!key.startsWith(prefix)) continue
    if (model && key !== keyOf(providerId, model)) continue
    detected.delete(key)
  }
}

/** 由 model-capability-cache 在模块加载时注册「按需探测」入口（保持本模块零依赖） */
export function registerModelWindowProbeTrigger(trigger: ProbeTrigger | null): void {
  probeTrigger = trigger
}

/**
 * 窗口解析发现本地/未知模型没有探测结果时懒触发一次后台探测。
 * 触发失败/未注册（例如只加载了窗口解析的纯单测）一律静默——本次先用保守默认。
 */
export function triggerModelWindowProbe(providerId: string, model: string): void {
  if (!providerId || !model || !probeTrigger) return
  try {
    probeTrigger(providerId, model)
  } catch {
    // 探测是纯优化，任何异常都不能打断窗口解析
  }
}

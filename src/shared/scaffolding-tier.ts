// 脚手架能力档位（阶段 1：统一判定层）
//
// 背景：产品提升路线第 ① 条要让「prompt 脚手架」随模型能力伸缩——小模型多给
// few-shot/多拆步/多兜底，大模型少给、把规划权交回。这需要一处统一的「能力档位」
// 判定，替代散落在 tool-groups（B 数）与 model-capability-cache（窗口）里的口径。
//
// 本文件只做**判定**，不含任何行为：输入能力信号，输出三档。谁消费、怎么伸缩，
// 由调用方决定（工具面在 tool-groups.ts，prompt 分级留待阶段 2）。
//
// 判据优先级（刻意固定，便于单测钉住）：
//   1. 用户显式配置 —— 最高优先，绝不自动覆盖（沿用「配过听用户」的一贯口径）；
//   2. 真实上下文窗口 —— 比名字里的 B 数可信（阶段 2+ 接入，阶段 1 调用方不传）；
//   3. 模型名里的参数量 —— 名字写明 B 数时按档；
//   4. 端点位置 —— 都认不出时的保守兜底（云端强 / 本地弱）。
//
// 阶段 1 的等价性：tool-groups 调用本函数时不传 contextTokens，于是判定回落到
// 原样的 B 数 + 端点口径，工具面行为与改造前逐字节一致（由既有
// tests/tool-groups.test.ts 的 resolveToolSurfacePlan 用例守护）。

/** 脚手架档位：strong 少给脚手架、small 多给、standard 居中。 */
export type ScaffoldingTier = 'strong' | 'standard' | 'small'

/** 与 ToolSurfaceMode 同形，但在此内联声明以免 shared 层反向依赖工具面模块。 */
export type ScaffoldingPref = 'full' | 'grouped' | null

export interface ScaffoldingTierInput {
  /** 用户显式配置：full=要全量（强档）、grouped=要收窄（弱档）、null=未配 */
  userPref: ScaffoldingPref
  /** 从模型名识别出的参数量（detectModelParamsB 的结果），认不出为 null */
  paramsB: number | null
  /**
   * 真实上下文窗口 token 数（来自 /api/show 的 modelinfo.context_length）。
   * 可选：阶段 1 的调用方不传，走 B 数 + 端点口径；阶段 2 接入后优先于 B 数。
   */
  contextTokens?: number | null
  /** 端点是否本地（回环 Ollama 等） */
  endpointLocal: boolean
}

/** 上下文窗口分大/小档的边界；中间值不直接定档，继续看 B 数。 */
const LARGE_CONTEXT_TOKENS = 32768
const SMALL_CONTEXT_TOKENS = 8192

/** 参数量分 strong/standard 的边界：≥14B 强档，9-13B 中档，≤8B 弱档。 */
const STRONG_PARAMS_B = 14
const STANDARD_PARAMS_B = 9

/**
 * 统一档位判定。纯函数：同一组入参恒得同一档，无 IO、无缓存、无副作用。
 *
 * 注意：这里的阈值是判定口径，不是安全属性。后续阶段调档时，既有用例会钉住
 * 边界值（14/13/9/8、8192/32768），改阈值必须先改用例、明确产品意图。
 */
export function resolveScaffoldingTier(input: ScaffoldingTierInput): ScaffoldingTier {
  // 1. 用户显式配置最高优先
  if (input.userPref === 'full') return 'strong'
  if (input.userPref === 'grouped') return 'small'

  // 2. 真实窗口（阶段 1 调用方不传；阶段 2+ 才生效，且优先于 B 数）
  const ctx = input.contextTokens
  if (typeof ctx === 'number' && Number.isFinite(ctx)) {
    if (ctx >= LARGE_CONTEXT_TOKENS) return 'strong'
    if (ctx < SMALL_CONTEXT_TOKENS) return 'small'
    // 中间窗口：不足以单独定档，继续看 B 数
  }

  // 3. 参数量
  const b = input.paramsB
  if (b !== null && Number.isFinite(b)) {
    if (b >= STRONG_PARAMS_B) return 'strong'
    if (b >= STANDARD_PARAMS_B) return 'standard'
    return 'small'
  }

  // 4. 端点位置兜底：云端付得起全量，本地小窗口收窄
  return input.endpointLocal ? 'small' : 'strong'
}

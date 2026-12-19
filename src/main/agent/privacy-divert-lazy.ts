// 路线④深化：隐私分流的「懒加载」入口。
//
// 为什么需要这一层：知识检索/OCR 这些模块被大量测试与启动路径直接 import，
// 而 privacy-divert 会拉进 DB（app-config）、能力缓存、model-router 整条依赖链。
// 这里保持零依赖（只有 type-only import，编译后擦除），真正用到时才动态加载；
// 任何加载/读取异常都按「不分流」返回 null，绝不影响原调用。
import type { PrivacyLocalTarget } from './model-router'
import type { PrivacyDivertRequest } from './privacy-divert'

/** 文本类调用（multi-query/hyde/rerank 等）：命中敏感内容且本地过硬门禁才返回本地目标 */
export async function tryResolvePrivacyLocalTarget(
  req: PrivacyDivertRequest
): Promise<PrivacyLocalTarget | null> {
  try {
    const m = await import('./privacy-divert')
    return m.resolvePrivacyLocalTarget(req)
  } catch {
    return null
  }
}

/** 图片类调用（OCR）：开关开启且本地 vision 过硬门禁才返回本地目标 */
export async function tryResolvePrivacyImageLocalTarget(
  currentProviderId?: string
): Promise<PrivacyLocalTarget | null> {
  try {
    const m = await import('./privacy-divert')
    return m.resolvePrivacyImageLocalTarget(currentProviderId)
  } catch {
    return null
  }
}

/**
 * 只读隐私开关（知识库 embedding 门禁用）。
 * 同样是懒加载：拿不到配置就按「关闭」处理，不改变既有检索行为。
 */
export async function tryIsPrivacyLocalEnabled(): Promise<boolean> {
  try {
    const m = await import('../db/repositories/app-config.repo')
    return m.appConfigRepo.isRoutePrivacyLocalEnabled() === true
  } catch {
    return false
  }
}

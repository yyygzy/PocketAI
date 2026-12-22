// 内置助手能力契约的运行时登记表（阶段 1 不落库）：
// builtin JSON 里可选的 capabilityManifest 经归一化后按助手 id 注册；
// 用户自定义助手、导出/导入助手没有这张表，继续走原有 systemPrompt 路径。
import {
  normalizeCapabilityManifest,
  type AgentCapabilityManifest
} from '../../shared/agent-capability'

const manifests = new Map<string, AgentCapabilityManifest>()

/** 注册/清除：raw 无效时删除旧值，避免文件改坏后残留上一版契约。 */
export function registerCapabilityManifest(id: string, raw: unknown): void {
  const manifest = normalizeCapabilityManifest(raw)
  if (manifest) manifests.set(id, manifest)
  else manifests.delete(id)
}

export function getCapabilityManifest(id: string): AgentCapabilityManifest | null {
  return manifests.get(id) ?? null
}

export function clearCapabilityManifests(): void {
  manifests.clear()
}

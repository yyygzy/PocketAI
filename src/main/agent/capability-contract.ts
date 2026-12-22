// 把内置助手登记的能力契约渲染成一段动态 system 块：
// 只列本轮真实可用的技能（已启用且绑定）与工具（本轮生效授权），不制造不存在的能力。
import { renderCapabilityContract } from '../../shared/agent-capability'
import { skillRepo } from '../db/repositories/skill.repo'
import { getCapabilityManifest } from './capability-registry'

export { getCapabilityManifest }

export function buildAssistantCapabilityBlock(
  assistantId: string,
  skillIds: string[],
  toolIds: string[]
): string | null {
  const manifest = getCapabilityManifest(assistantId)
  if (!manifest) return null

  const skills = skillRepo.listEnabledByIds(skillIds ?? [])
  const skillNames: Record<string, string> = {}
  for (const s of skills) skillNames[s.id] = s.name

  return renderCapabilityContract({
    manifest,
    availableSkillIds: new Set(skills.map((s) => s.id)),
    availableToolIds: new Set(toolIds ?? []),
    skillNames
  })
}

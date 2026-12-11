// 技能资源路径判定的唯一口径：load_skill 入口与 skill-files 真读文件共用。
// 这里只做纯字符串归一化/白名单判断，不 import 任何 IO 模块，避免被测试 mock 牵连。
import path from 'node:path'

/** 阶段 4：按需只读这两棵子树；scripts/ 等目录仍可随包保存，但不经这颗窄工具开放 */
export const SKILL_RESOURCE_PREFIXES = ['references', 'assets'] as const

/** 与 resolveSkillFilePath 共用的相对路径归一化口径 */
export function normalizeSkillRel(rel: string): string {
  const rest = String(rel ?? '').replace(/\\/g, '/')
  if (rest.includes('\0')) throw new Error('非法的技能文件路径')
  const norm = path.posix.normalize(rest).replace(/^\/+/, '')
  if (norm === '' || norm === '.' || norm.startsWith('..')) throw new Error('非法的技能文件路径')
  return norm
}

export function isReadableSkillResourcePath(rel: string): boolean {
  let norm: string
  try {
    norm = normalizeSkillRel(rel)
  } catch {
    return false
  }
  const first = norm.split('/')[0] ?? ''
  return (SKILL_RESOURCE_PREFIXES as readonly string[]).includes(first) && norm.includes('/')
}

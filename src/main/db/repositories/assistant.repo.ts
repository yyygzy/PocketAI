// Assistant 数据访问
import { randomUUID } from 'node:crypto'
import { dbService } from '../database'
import { mustGet } from '../must-get'
import { mergeBuiltinSkillIds } from '../builtin-assistant-skills'
import type { AssistantRecord } from '../../../shared/types'

interface AssistantRow {
  id: string
  name: string
  description: string | null
  avatar: string | null
  system_prompt: string | null
  default_provider_id: string | null
  default_model: string | null
  default_params: string | null
  tool_permissions: string | null
  skill_ids: string | null
  knowledge_base_ids: string | null
  welcome_message: string | null
  is_builtin: number
  is_pinned: number
  created_at: number
  /** v90：助手级 per-run 授权三态；1=允许 0=禁用 NULL=跟随全局。旧库读出 undefined 按缺省处理 */
  per_run_tool_grant?: number | null
}

export function safeArray(s: string | null): string[] {
  if (!s) return []
  try {
    const v = JSON.parse(s)
    return Array.isArray(v) ? v.map(String) : []
  } catch {
    return []
  }
}

export function safeObject(s: string | null): Record<string, unknown> | null {
  if (!s) return null
  try {
    const v = JSON.parse(s)
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
}

export function rowToRecord(row: AssistantRow): AssistantRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    avatar: row.avatar ?? '🤖',
    systemPrompt: row.system_prompt ?? '',
    defaultProviderId: row.default_provider_id,
    defaultModel: row.default_model,
    defaultParams: safeObject(row.default_params),
    toolPermissions: safeArray(row.tool_permissions),
    skillIds: safeArray(row.skill_ids),
    knowledgeBaseIds: safeArray(row.knowledge_base_ids),
    welcomeMessage: row.welcome_message ?? '',
    isBuiltin: row.is_builtin === 1,
    isPinned: row.is_pinned === 1,
    createdAt: row.created_at,
    // v90：三态映射。undefined（迁移前的旧 row 形状）与 NULL 同义 = 跟随全局
    perRunToolGrant:
      row.per_run_tool_grant === null || row.per_run_tool_grant === undefined
        ? null
        : row.per_run_tool_grant === 1
  }
}

/** 内置 JSON 文件载入后的结构 */
export type BuiltinAssistant = Omit<AssistantRecord, 'isBuiltin' | 'createdAt'>

export const assistantRepo = {
  list(): AssistantRecord[] {
    const rows = dbService
      .getHandle()
      .prepare(
        `SELECT * FROM assistants
         ORDER BY is_pinned DESC, created_at ASC, rowid ASC`
      )
      .all() as AssistantRow[]
    return rows.map(rowToRecord)
  },

  get(id: string): AssistantRecord | null {
    const row = dbService
      .getHandle()
      .prepare('SELECT * FROM assistants WHERE id=?')
      .get(id) as AssistantRow | undefined
    return row ? rowToRecord(row) : null
  },

  /** 内置助手同步：以文件为准 upsert（首次插入 / 后续更新内容，不改用户自定义） */
  upsertBuiltin(a: BuiltinAssistant): void {
    const db = dbService.getHandle()
    const existing = this.get(a.id)
    const params = JSON.stringify(a.defaultParams)
    const tools = JSON.stringify(a.toolPermissions)
    const skills = JSON.stringify(a.skillIds)
    const kbIds = JSON.stringify(a.knowledgeBaseIds ?? [])

    if (existing) {
      // 内置同步：只更新非用户可配置字段，保留用户对 tool_permissions /
      // knowledge_base_ids / default_provider_id / default_model / default_params 的修改
      db.prepare(
        `UPDATE assistants SET
           name=?, description=?, avatar=?, system_prompt=?,
           welcome_message=?, is_builtin=1
         WHERE id=?`
      ).run(
        a.name, a.description, a.avatar, a.systemPrompt,
        a.welcomeMessage, a.id
      )
    } else {
      db.prepare(
        `INSERT INTO assistants
           (id, name, description, avatar, system_prompt, default_provider_id, default_model,
            default_params, tool_permissions, skill_ids, knowledge_base_ids, welcome_message, is_builtin, is_pinned, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      ).run(
        a.id, a.name, a.description, a.avatar, a.systemPrompt,
        a.defaultProviderId, a.defaultModel, params, tools, skills, kbIds, a.welcomeMessage,
        a.isPinned ? 1 : 0, Date.now()
      )
    }
  },

  /**
   * 受限写（v56）：给内置助手补初始技能绑定。
   *
   * `save()` 对 `isBuiltin` 直接抛「内置助手不可编辑」是对的，不应为迁移放开那道闸门；
   * 这里只放行一件事——**向 `is_builtin=1` 的行并集写入 `skill_ids`**。
   * 不写 enabled、不写任何其它列、不碰 `is_builtin=0` 的用户助手；
   * 已有 id 原顺序保留，只追加缺失项（用户手工加过的不会被覆盖），重复执行幂等。
   * 实现见 `db/builtin-assistant-skills.ts`，迁移 v56 用的是同一个函数。
   */
  mergeBuiltinSkillIds(id: string, addIds: readonly string[]): number {
    return mergeBuiltinSkillIds(dbService.getHandle(), id, addIds)
  },

  /** 新建（自定义助手）或保存对自定义助手的编辑 */
  save(input: Partial<AssistantRecord> & { name: string }): AssistantRecord {
    const db = dbService.getHandle()
    const id = input.id && this.get(input.id) ? input.id : randomUUID()
    const existing = this.get(id)
    if (existing?.isBuiltin) throw new Error('内置助手不可编辑，请先复制为我的助手')

    const record: AssistantRecord = {
      id,
      name: input.name,
      description: input.description ?? '',
      avatar: input.avatar ?? '🤖',
      systemPrompt: input.systemPrompt ?? '',
      defaultProviderId: input.defaultProviderId ?? null,
      defaultModel: input.defaultModel ?? null,
      defaultParams: input.defaultParams ?? null,
      toolPermissions: input.toolPermissions ?? [],
      skillIds: input.skillIds ?? [],
      knowledgeBaseIds: input.knowledgeBaseIds ?? existing?.knowledgeBaseIds ?? [],
      welcomeMessage: input.welcomeMessage ?? '',
      isBuiltin: false,
      isPinned: input.isPinned ?? existing?.isPinned ?? false,
      createdAt: existing?.createdAt ?? Date.now(),
      // v90：**未传（undefined）保持原值**（编辑器不摆这个开关时不应悄悄改行为）；
      // 显式 null 是"重置为跟随全局"，必须落得住——不能用 ?? 链（它会把 null 当空值跳过）
      perRunToolGrant:
        input.perRunToolGrant !== undefined ? input.perRunToolGrant : (existing?.perRunToolGrant ?? null)
    }

    if (existing) {
      db.prepare(
        `UPDATE assistants SET name=?, description=?, avatar=?, system_prompt=?,
           default_provider_id=?, default_model=?, default_params=?, tool_permissions=?,
           skill_ids=?, knowledge_base_ids=?, welcome_message=?, is_pinned=?, per_run_tool_grant=? WHERE id=?`
      ).run(
        record.name, record.description, record.avatar, record.systemPrompt,
        record.defaultProviderId, record.defaultModel, JSON.stringify(record.defaultParams),
        JSON.stringify(record.toolPermissions), JSON.stringify(record.skillIds),
        JSON.stringify(record.knowledgeBaseIds), record.welcomeMessage, record.isPinned ? 1 : 0,
        record.perRunToolGrant === null ? null : record.perRunToolGrant ? 1 : 0, id
      )
    } else {
      db.prepare(
        `INSERT INTO assistants
           (id, name, description, avatar, system_prompt, default_provider_id, default_model,
            default_params, tool_permissions, skill_ids, knowledge_base_ids, welcome_message, is_builtin, is_pinned, created_at, per_run_tool_grant)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
      ).run(
        id, record.name, record.description, record.avatar, record.systemPrompt,
        record.defaultProviderId, record.defaultModel, JSON.stringify(record.defaultParams),
        JSON.stringify(record.toolPermissions), JSON.stringify(record.skillIds),
        JSON.stringify(record.knowledgeBaseIds), record.welcomeMessage,
        record.isPinned ? 1 : 0, record.createdAt,
        record.perRunToolGrant === null ? null : record.perRunToolGrant ? 1 : 0
      )
    }
    return mustGet(() => this.get(id), '助手')
  },

  /**
   * 复制任意助手为「我的助手」。
   * §281：渲染层传可见名（已本地化＋已加"副本"后缀），命中内置助手时不再落 DB 里的中文原始串；
   * 未传时回落到旧行为（`${src.name} 副本`），保证旧调用点与 PopupApp 那类不感知语言的入口不破。
   * `overrides` 只用于复制时清掉已失效的技能/知识库引用（主进程在落库前过滤）。
   */
  duplicate(
    sourceId: string,
    displayName?: string,
    overrides?: { skillIds?: string[]; knowledgeBaseIds?: string[] }
  ): AssistantRecord {
    const src = this.get(sourceId)
    if (!src) throw new Error('助手不存在')
    return this.save({
      name: displayName?.trim() || `${src.name} 副本`,
      description: src.description,
      avatar: src.avatar,
      systemPrompt: src.systemPrompt,
      defaultProviderId: src.defaultProviderId,
      defaultModel: src.defaultModel,
      defaultParams: src.defaultParams,
      toolPermissions: src.toolPermissions,
      skillIds: overrides?.skillIds ?? src.skillIds,
      knowledgeBaseIds: overrides?.knowledgeBaseIds ?? src.knowledgeBaseIds,
      welcomeMessage: src.welcomeMessage,
      isPinned: false,
      // v90：复制语义与 toolPermissions 一致——副本带着同样的授权偏好
      perRunToolGrant: src.perRunToolGrant
    })
  },

  setPinned(id: string, pinned: boolean): void {
    dbService
      .getHandle()
      .prepare('UPDATE assistants SET is_pinned=? WHERE id=?')
      .run(pinned ? 1 : 0, id)
  },

  /**
   * 删除助手 = 只删这个配置项，**不动用户对话**（与 am.deleteConfirm「其历史会话仍会保留」一致）。
   * 该助手下的会话回落到自由会话（assistant_id=NULL，与「asst-default」同列表可见），
   * 并必须一起清 group_id：分组按 assistant_id 过滤，留着旧组会让会话落进
   * 新归属永远渲染不到的文件夹里（ConversationList 的 groupViews 只画当前助手的组）。
   */
  delete(id: string): void {
    const existing = this.get(id)
    if (!existing) return
    if (existing.isBuiltin) throw new Error('内置助手不可删除')
    const db = dbService.getHandle()
    const tx = db.transaction(() => {
      db.prepare('UPDATE conversations SET assistant_id=NULL, group_id=NULL WHERE assistant_id=?').run(id)
      db.prepare('DELETE FROM conversation_groups WHERE assistant_id=?').run(id)
      db.prepare('DELETE FROM assistants WHERE id=?').run(id)
    })
    tx()
  }
}

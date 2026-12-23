// Conversation 数据访问
import { randomUUID } from 'node:crypto'
import { dbService } from '../database'
import { mustGet } from '../must-get'
import type { ConversationRecord } from '../../../shared/types'

interface ConversationRow {
  id: string
  assistant_id: string | null
  title: string | null
  model: string | null
  /** v93：用户手选目标；NULL=老会话，回退用 model */
  selected_model_label?: string | null
  params: string | null
  status: string | null
  created_at: number
  updated_at: number
  pinned?: number
  archived?: number
  archived_at?: number | null
  title_default?: number
  /** 列表预览列（仅 list 查询带出）：最新一条消息内容截断 */
  last_preview?: string | null
  /** 列表预览列（仅 list 查询带出）：是否有未发送草稿 */
  has_draft?: number
  /** v37：所属分组文件夹 id；NULL=未分组 */
  group_id?: string | null
  /** v38：会话备注；NULL=无备注 */
  note?: string | null
  /** v39：系统提示词覆盖；NULL=使用助手默认 */
  system_prompt_override?: string | null
  /** v48：子代理会话的父会话 id；NULL=用户自己的会话 */
  parent_conversation_id?: string | null
  /** v48：本会话承担的角色；NULL=无角色（用户会话） */
  role_key?: string | null
  /** v57：本会话的 Agent 模式开关（0/1；老会话迁移后为 0＝关闭） */
  agent_mode?: number
  /** v101：手动压缩上下文的摘要正文；NULL=未压缩 */
  context_summary?: string | null
  /** v101：被摘要覆盖的消息 id（JSON 数组）；NULL=未压缩 */
  context_summary_covered_ids?: string | null
  /** v101：最近一次手动压缩时间；NULL=未压缩 */
  context_summary_updated_at?: number | null
}

export function rowToRecord(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    assistantId: row.assistant_id,
    title: row.title ?? '新对话',
    modelLabel: row.model,
    selectedModelLabel: row.selected_model_label ?? null,
    status: row.status ?? 'idle',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    pinned: !!row.pinned,
    archived: !!row.archived,
    archivedAt: row.archived_at ?? null,
    titleDefault: row.title_default !== 0,
    lastMessagePreview: row.last_preview ?? null,
    hasDraft: !!row.has_draft,
    groupId: row.group_id ?? null,
    note: row.note ?? null,
    systemPromptOverride: row.system_prompt_override ?? null,
    parentConversationId: row.parent_conversation_id ?? null,
    roleKey: row.role_key ?? null,
    agentMode: row.agent_mode === 1,
    contextSummary: row.context_summary ?? null,
    contextSummaryCoveredIds: parseCoveredIds(row.context_summary_covered_ids),
    contextSummaryUpdatedAt: row.context_summary_updated_at ?? null
  }
}

/** 解析被摘要覆盖的消息 id 列表；坏 JSON/非数组按未压缩处理（不让一条脏数据拖垮会话读取） */
function parseCoveredIds(raw: string | null | undefined): string[] | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed.filter((v): v is string => typeof v === 'string' && v.length > 0)
  } catch {
    return null
  }
}

/** list 查询条件拼装（纯函数，便于单测） */
export interface ConvListArgs {
  assistantId?: string
  isAgent?: boolean
  /** true=只取归档；false/undefined=只取活跃（默认） */
  archivedOnly?: boolean
  /**
   * 是否带出子代理会话（144：委派出去的子 run 各占一条独立会话）。
   * **默认 false**：委派一跑就多出几条机器会话，用户的会话列表会被灌满；
   * 需要看子会话时显式传 true（或按 id 直取 `get()`，那条不受这里影响）。
   */
  includeSubSessions?: boolean
}

export function buildConvListQuery(args: ConvListArgs): { where: string; vals: unknown[]; orderBy: string } {
  const conds: string[] = []
  const vals: unknown[] = []
  conds.push(args.archivedOnly ? 'archived = 1' : 'archived = 0')
  if (!args.includeSubSessions) conds.push('parent_conversation_id IS NULL')
  if (args.assistantId === 'asst-default') {
    conds.push("(assistant_id = 'asst-default' OR assistant_id IS NULL)")
  } else if (args.assistantId) {
    conds.push('assistant_id = ?')
    vals.push(args.assistantId)
  }
  if (args.isAgent === true) {
    // v2 P0：Agent 侧的归集口径是会话能力列，不再是 `model` 前缀（迁移 v59 已把历史前缀清掉）。
    conds.push('agent_mode = 1')
  }
  // isAgent=false/undefined 不做类型过滤，保持「对话侧栏=所有会话」口径：
  // 能力开关不是身份，允许调用工具的会话同样属于对话列表。P1 才在渲染层加徽标与筛选。
  // 绝不能改成 `agent_mode = 0` 反选——那会重演 440 的"跑一轮就从对话列表消失"。
  // 子会话仍由上面 includeSubSessions 统一排除。
  const orderBy = args.archivedOnly
    ? 'pinned DESC, archived_at DESC, updated_at DESC'
    : 'pinned DESC, updated_at DESC'
  return { where: ' WHERE ' + conds.join(' AND '), vals, orderBy }
}

export const conversationRepo = {
  /** 列出会话；assistantId 给定时按助手归集；isAgent 控制是否只列 Agent 会话；archivedOnly 切换归档区；
   *  includeSubSessions 默认 false ⇒ 子代理会话不进列表（见 ConvListArgs 上的说明）。
   *  单条 SQL 关联子查询带出最新一条消息预览（80 字符、换行折叠为空格），避免逐会话 N+1 查询 */
  list(
    assistantId?: string,
    isAgent?: boolean,
    opts: { archivedOnly?: boolean; includeSubSessions?: boolean } = {}
  ): ConversationRecord[] {
    const { where, vals, orderBy } = buildConvListQuery({
      assistantId,
      isAgent,
      archivedOnly: opts.archivedOnly,
      includeSubSessions: opts.includeSubSessions
    })
    const rows = dbService
      .getHandle()
      .prepare(
        `SELECT c.*, (
           SELECT substr(replace(replace(m.content, char(13), ' '), char(10), ' '), 1, 80)
           FROM messages m
           WHERE m.conversation_id = c.id
           ORDER BY m.created_at DESC, m.rowid DESC
           LIMIT 1
         ) AS last_preview,
         EXISTS(SELECT 1 FROM conversation_drafts d WHERE d.conversation_id = c.id) AS has_draft
         FROM conversations c${where} ORDER BY ${orderBy}`
      )
      .all(...vals) as ConversationRow[]
    return rows.map(rowToRecord)
  },

  get(id: string): ConversationRecord | null {
    const row = dbService
      .getHandle()
      .prepare('SELECT * FROM conversations WHERE id = ?')
      .get(id) as ConversationRow | undefined
    return row ? rowToRecord(row) : null
  },

  create(
    input: {
      assistantId?: string | null
      title?: string
      modelLabel?: string
      /** v93：导入时还原用户手选目标；正常新建不传，发送时由 setRunState 写入 */
      selectedModelLabel?: string
      titleDefault?: boolean
      /** 144：子代理会话的父会话 id；空串按"没有父"处理（存出空串会永远匹配不上） */
      parentConversationId?: string | null
      /** 144：子代理角色（researcher/writer/reviewer…）；用户自己的会话不传 */
      roleKey?: string | null
    } = {}
  ): ConversationRecord {
    const now = Date.now()
    const id = randomUUID()
    // 新建会话默认标题仍是占位（titleDefault=1）；导入/恢复的会话传 false 视为已定稿
    const titleDefault = input.titleDefault === false ? 0 : 1
    const parent = input.parentConversationId?.trim() || null
    const role = input.roleKey?.trim() || null
    dbService
      .getHandle()
      .prepare(
        // conversations.status 已停写（v60 起运行态只认 runtime-registry / conversation_runs）；
        // 新行留 NULL，读出来由 rowToRecord 兜成 'idle'，外部读到的记录形状不变
        `INSERT INTO conversations (id, assistant_id, title, model, selected_model_label, params, created_at, updated_at, title_default, parent_conversation_id, role_key)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.assistantId ?? null,
        input.title ?? '新对话',
        input.modelLabel ?? null,
        input.selectedModelLabel ?? null,
        now,
        now,
        titleDefault,
        parent,
        role
      )
    return mustGet(() => this.get(id), '会话')
  },

  /** 直接子会话 id（144：删父前用它的条数写确认文案，级联删除也走它） */
  childIds(parentId: string): string[] {
    return (
      dbService
        .getHandle()
        .prepare('SELECT id FROM conversations WHERE parent_conversation_id=?')
        .all(parentId) as Array<{ id: string }>
    ).map((r) => r.id)
  },

  /**
   * 直接子会话的整条记录（按创建先后）。§235：界面要把"委派出去了哪几趟"列出来并打开其中一趟。
   * 只取**直接**子级，不拉整棵树：孙级在子会话视图里用同一个入口再展开一层，
   * 这样每一层看到的都是"我自己派出去的那几趟"，而不是被拍平的一堆。
   * 空串父 id 返回空表（`create` 把空串归一成 NULL，所以它永远匹配不上任何行）——不是"列出所有顶层会话"。
   */
  listChildren(parentId: string): ConversationRecord[] {
    const rows = dbService
      .getHandle()
      .prepare(
        'SELECT * FROM conversations WHERE parent_conversation_id = ? ORDER BY created_at ASC, rowid ASC'
      )
      .all(parentId) as ConversationRow[]
    return rows.map(rowToRecord)
  },

  /**
   * 整棵子树的会话 id（不含自己）。逐层展开而不是递归 CTE：委派树最多两三层，
   * 而循环里每层一次查询在 SQLite 侧更好核对（也避免旧版 SQLite 不支持 WITH RECURSIVE 的坑）。
   */
  descendantIds(rootId: string): string[] {
    const out: string[] = []
    // 已见集合兜底：parent_conversation_id 若被脏数据连成环，没有它这里会无限展开
    const seen = new Set<string>([rootId])
    let frontier = this.childIds(rootId).filter((id) => !seen.has(id))
    while (frontier.length > 0) {
      out.push(...frontier)
      for (const id of frontier) seen.add(id)
      const next: string[] = []
      for (const id of frontier) {
        for (const child of this.childIds(id)) {
          if (!seen.has(child)) next.push(child)
        }
      }
      frontier = next
    }
    return out
  },

  /**
   * 改归属助手（assistantId=null=自由会话）。分组按助手维度过滤，跨助手移动必须清 group_id，
   * 否则会话会挂在原助手的文件夹里、在新助手下列表看不见。不改标题/时间以外的内容字段。
   */
  setAssistant(id: string, assistantId: string | null): boolean {
    const info = dbService
      .getHandle()
      .prepare('UPDATE conversations SET assistant_id=?, group_id=NULL, updated_at=? WHERE id=?')
      .run(assistantId, Date.now(), id)
    return info.changes > 0
  },

  /** 重命名标题同时视为定稿，后续不再自动命名 */
  rename(id: string, title: string): void {
    dbService
      .getHandle()
      .prepare('UPDATE conversations SET title=?, title_default=0, updated_at=? WHERE id=?')
      .run(title, Date.now(), id)
  },

  /** 仅消费「占位标题」标记（不改标题）：开关关闭且占位标题不是「新对话」时使用 */
  setTitleDefault(id: string, isDefault: boolean): void {
    dbService
      .getHandle()
      .prepare('UPDATE conversations SET title_default=? WHERE id=?')
      .run(isDefault ? 1 : 0, id)
  },

  setPinned(id: string, pinned: boolean): void {
    dbService
      .getHandle()
      .prepare('UPDATE conversations SET pinned=? WHERE id=?')
      .run(pinned ? 1 : 0, id)
  },

  /**
   * B-4：标未读。守卫 `unread=0` 让重复调用不产生写（返回是否真的改了行）；
   * 刻意不动 `updated_at`——未读不是「有新活动」，不能借机把会话顶到列表最前。
   */
  markUnread(id: string): boolean {
    const info = dbService
      .getHandle()
      .prepare('UPDATE conversations SET unread=1 WHERE id=? AND unread=0')
      .run(id)
    return info.changes > 0
  },

  /** B-4：清未读。同样带守卫：重复聚焦/重复上报不产生写放大。 */
  clearUnread(id: string): boolean {
    const info = dbService
      .getHandle()
      .prepare('UPDATE conversations SET unread=0 WHERE id=? AND unread=1')
      .run(id)
    return info.changes > 0
  },

  /** B-4：读态上报的返回（渲染端拿它对齐镜像，避免与快照赛跑） */
  isUnread(id: string): boolean {
    const row = dbService
      .getHandle()
      .prepare('SELECT unread FROM conversations WHERE id=?')
      .get(id) as { unread?: number } | undefined
    return !!row?.unread
  },

  /** B-4：所有未读的**顶层**会话（子会话不参与侧栏未读）。快照/重启恢复用 */
  listUnreadIds(): string[] {
    return (
      dbService
        .getHandle()
        .prepare('SELECT id FROM conversations WHERE unread=1 AND parent_conversation_id IS NULL')
        .all() as Array<{ id: string }>
    ).map((r) => r.id)
  },

  /** 备注：trim 后空串存 NULL；不动 updated_at（备注不改变活跃排序） */
  setNote(id: string, note: string | null): void {
    const v = note?.trim() || null
    dbService
      .getHandle()
      .prepare('UPDATE conversations SET note=? WHERE id=?')
      .run(v, id)
  },

  /**
   * 手动压缩上下文：写入摘要与被覆盖消息 id 列表（JSON）。
   * 不动 updated_at：压缩是上下文配置动作，不改变会话活跃排序。
   */
  setContextSummary(id: string, summary: string, coveredIds: string[]): void {
    dbService
      .getHandle()
      .prepare(
        'UPDATE conversations SET context_summary=?, context_summary_covered_ids=?, context_summary_updated_at=? WHERE id=?'
      )
      .run(summary, JSON.stringify(coveredIds), Date.now(), id)
  },

  /** 取消手动压缩 / 清空对话时清掉摘要三列（恢复完整历史进上下文） */
  clearContextSummary(id: string): void {
    dbService
      .getHandle()
      .prepare(
        'UPDATE conversations SET context_summary=NULL, context_summary_covered_ids=NULL, context_summary_updated_at=NULL WHERE id=?'
      )
      .run(id)
  },

  /** 系统提示词覆盖：trim 后空串存 NULL（恢复默认）；不动 updated_at（不改变活跃排序） */
  setSystemPromptOverride(id: string, text: string | null): void {
    const v = text?.trim() || null
    dbService
      .getHandle()
      .prepare('UPDATE conversations SET system_prompt_override=? WHERE id=?')
      .run(v, id)
  },

  /**
   * v57：Agent 模式开关（按会话各自记住）。
   * 不动 updated_at：切个开关不该把会话顶到列表最前。返回有没有命中这一行——
   * 会话不存在时上层要能说"没记住"，而不是静默成功。
   */
  setAgentMode(id: string, on: boolean): boolean {
    const info = dbService
      .getHandle()
      .prepare('UPDATE conversations SET agent_mode=? WHERE id=?')
      .run(on ? 1 : 0, id)
    return info.changes > 0
  },

  /** 归档写 archived_at；取消归档清空。不动 pinned（恢复后保持原置顶态） */
  setArchived(id: string, archived: boolean): void {
    dbService
      .getHandle()
      .prepare('UPDATE conversations SET archived=?, archived_at=? WHERE id=?')
      .run(archived ? 1 : 0, archived ? Date.now() : null, id)
  },

  /**
   * 会话元信息写入：只更新 model / agent_mode，**不碰 updated_at、不取消归档**。
   *
   * 与 `touch()` 的分工：`touch()` 代表「用户可见消息活动」，会置顶并让归档会话回到列表；
   * 换模型/切模式属于会话配置变化，不应改变侧栏排序，也不应把后台 run 的归档会话顶回来（D5）。
   *
   * `conversations.status` 自 v60 起**停写**：运行态的唯一事实源是 runtime-registry
   * + `conversation_runs`（内存/持久各一份），这里再写一遍只会产生第二套事实源并与之分叉。
   * 保留这一列与 `rowToRecord` 的映射仅作历史兼容透传，任何判断都不得读它。
   */
  setRunState(
    id: string,
    patch: { modelLabel?: string; selectedModelLabel?: string | null; agentMode?: boolean } = {}
  ): void {
    const sets: string[] = []
    const vals: unknown[] = []
    if (patch.modelLabel !== undefined) {
      sets.push('model=?')
      vals.push(patch.modelLabel)
    }
    if (patch.selectedModelLabel !== undefined) {
      sets.push('selected_model_label=?')
      vals.push(patch.selectedModelLabel)
    }
    if (patch.agentMode !== undefined) {
      sets.push('agent_mode=?')
      vals.push(patch.agentMode ? 1 : 0)
    }
    if (sets.length === 0) return
    vals.push(id)
    dbService
      .getHandle()
      .prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id=?`)
      .run(...vals)
  },

  touch(id: string, patch: { modelLabel?: string; selectedModelLabel?: string; agentMode?: boolean } = {}): void {
    // 用户可见消息活动：置顶并让归档会话回到主列表；会话配置变化请用 setRunState
    const sets = ['updated_at=?', 'archived=0', 'archived_at=NULL']
    const vals: unknown[] = [Date.now()]
    if (patch.modelLabel !== undefined) {
      sets.push('model=?')
      vals.push(patch.modelLabel)
    }
    if (patch.selectedModelLabel !== undefined) {
      sets.push('selected_model_label=?')
      vals.push(patch.selectedModelLabel)
    }
    if (patch.agentMode !== undefined) {
      sets.push('agent_mode=?')
      vals.push(patch.agentMode ? 1 : 0)
    }
    vals.push(id)
    dbService
      .getHandle()
      .prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id=?`)
      .run(...vals)
  },

  /**
   * 删除会话（含委派子会话）。**只删库，不删盘**——冷数据目录的清理由调用方
   * （IPC 层）拿这里返回的 id 清单交给 `agent/cold-data.ts`，仓储不依赖文件系统。
   *
   * @returns 本次真正删掉的会话 id（含全部子会话），供上层级联清理文件
   */
  delete(id: string): string[] {
    const db = dbService.getHandle()
    // 先取子树：删掉父会话时，委派出去的子代理会话不能变成孤儿（它们不在列表里，
    // 留着的后果是"看不见却占着库、还计入会话统计"）。级联口径已在方案 §144 记档。
    const doomed = [id, ...this.descendantIds(id)]
    const tx = db.transaction(() => {
      for (const cid of doomed) {
        // 级联删除消息（FTS 触发器自动同步）
        db.prepare('DELETE FROM messages WHERE conversation_id=?').run(cid)
        db.prepare('DELETE FROM messages_fts WHERE conversation_id=?').run(cid)
        // 级联删除未发送草稿
        db.prepare('DELETE FROM conversation_drafts WHERE conversation_id=?').run(cid)
        // 级联删除分步明细（V4-Iter-166）：`agent_traces` 没有指向 conversations 的外键，
        // 以前删完会话它的行还在，`getLatestRunTraces(已删会话 id)` 照样读得出来——
        // 正是上面那句注释要避免的"看不见却占着库"，只是当时只数了子会话，没数到 trace 这一层。
        // 用量明细不用管：它本来就是 `messages JOIN conversations` 的派生视图，消息没了它就没了。
        db.prepare('DELETE FROM agent_traces WHERE conversation_id=?').run(cid)
        // 审批审计账本（P0-2c-1）：隐私优先，会话删除时级联删除；
        // 产品口径是「会话存在期间可回溯」，不做跨会话永久留存。
        db.prepare('DELETE FROM approval_events WHERE conversation_id=?').run(cid)
        // v60：运行态行跟着会话走，否则删完会话还留着「看不见却在跑」的 run 记录
        db.prepare('DELETE FROM conversation_runs WHERE conversation_id=?').run(cid)
        // v102：窗口摘要缓存跟着会话走，避免残留无主摘要行
        db.prepare('DELETE FROM history_summaries WHERE conversation_id=?').run(cid)
        db.prepare('DELETE FROM conversations WHERE id=?').run(cid)
      }
    })
    tx()
    return doomed
  },

  /** 读取会话未发送草稿；无草稿返回空串 */
  getDraft(id: string): string {
    const row = dbService
      .getHandle()
      .prepare('SELECT draft FROM conversation_drafts WHERE conversation_id=?')
      .get(id) as { draft: string } | undefined
    return row?.draft ?? ''
  },

  /** 保存草稿（UPSERT）；空串删除草稿行（发送后/手动清空） */
  setDraft(id: string, text: string): void {
    const handle = dbService.getHandle()
    if (!text) {
      handle.prepare('DELETE FROM conversation_drafts WHERE conversation_id=?').run(id)
      return
    }
    handle
      .prepare(
        `INSERT INTO conversation_drafts (conversation_id, draft, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET draft = excluded.draft, updated_at = excluded.updated_at`
      )
      .run(id, text, Date.now())
  },

  /**
   * 空会话守卫删除：仅删除「自动标题 + 未置顶 + 0 消息 + 0 草稿 + 0 分步明细」的行。
   * 守卫保证无消息/无草稿，无需走 delete() 的事务级联；返回是否真的删到。
   * 切会话时由渲染端对前一个会话调用，防止点「新对话」未发消息即切走堆积空壳。
   *
   * 166 多加一条 `0 分步明细`：把消息逐条删光的 Agent 会话也是"0 消息"，但它有过真实编排，
   * 让自动清扫顺手带走就会又留一批没人认领的 trace（这条路径没有 doomed 列表可级联）。
   * 有历史的交给界面上的显式删除（那条走 delete()，会连带 trace）。
   */
  deleteIfEmpty(id: string): boolean {
    const res = dbService
      .getHandle()
      .prepare(
        `DELETE FROM conversations
         WHERE id=? AND title_default=1 AND pinned=0
           AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = conversations.id)
           AND NOT EXISTS (SELECT 1 FROM conversation_drafts WHERE conversation_id = conversations.id)
           AND NOT EXISTS (SELECT 1 FROM agent_traces WHERE conversation_id = conversations.id)
           AND NOT EXISTS (SELECT 1 FROM approval_events WHERE conversation_id = conversations.id)
           AND NOT EXISTS (SELECT 1 FROM conversation_runs WHERE conversation_id = conversations.id)
           AND NOT EXISTS (SELECT 1 FROM history_summaries WHERE conversation_id = conversations.id)`
      ).run(id) as { changes: number }
    return res.changes > 0
  },

  /**
   * 全局清扫空会话（启动时调用）：活跃/归档区一并清理——
   * 0 内容 + 自动标题 + 未置顶的归档空行同样是垃圾；返回删除条数。
   * 与 `deleteIfEmpty` 同一道守卫（含 `0 分步明细`），两条路径的口径不许漂。
   */
  cleanupEmptyConversations(): number {
    const res = dbService
      .getHandle()
      .prepare(
        `DELETE FROM conversations
         WHERE title_default=1 AND pinned=0
           AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = conversations.id)
           AND NOT EXISTS (SELECT 1 FROM conversation_drafts WHERE conversation_id = conversations.id)
           AND NOT EXISTS (SELECT 1 FROM agent_traces WHERE conversation_id = conversations.id)
           AND NOT EXISTS (SELECT 1 FROM approval_events WHERE conversation_id = conversations.id)
           AND NOT EXISTS (SELECT 1 FROM conversation_runs WHERE conversation_id = conversations.id)
           AND NOT EXISTS (SELECT 1 FROM history_summaries WHERE conversation_id = conversations.id)`
      ).run() as { changes: number }
    return res.changes
  }
}

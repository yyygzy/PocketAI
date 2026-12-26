// 会话管理 IPC：增删改查 / 导出（JSON / Markdown / 加密包）/ 导入 / Fork
import { BrowserWindow, dialog, ipcMain, nativeImage } from 'electron'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { IPC, type ConversationExportPayload } from '../../../shared/types'
import {
  detectExternalFormat,
  emptyDroppedMessages,
  parseChatGptExport,
  parseClaudeJsonl,
  type ExternalWarning
} from '../../../shared/conversation-import-external'
import { buildConversationMarkdown, safeFileName, dedupeFileNames } from '../../../shared/export-markdown'
import { dbService } from '../../db/database'
import { lockService } from '../../lock/lock'
import { conversationRepo } from '../../db/repositories/conversation.repo'
import { conversationGroupRepo } from '../../db/repositories/conversation-group.repo'
import { messageRepo } from '../../db/repositories/message.repo'
import { assistantRepo } from '../../db/repositories/assistant.repo'
import { agentTraceRepo } from '../../db/repositories/agent-trace.repo'
import { setProtectedColdRefsProvider } from '../../agent/tool-output-offload'
import { deleteMessageAttachmentDocs } from '../../attachment/attachment-ingestion'
import { encryptWithPassword, decryptWithPassword } from '../../crypto/portable-crypto'
import { htmlToPdf } from '../../export/pdf'
import { writeFileAtomicSync } from '../../files/atomic-write'
import { errMsg } from '../../error'
import { safeHandle, argsSchema, z } from '../safe-handle'
import { clearSessionAllow } from '../../agent/tool-approval'
import { purgeConversationColdData } from '../../agent/cold-data'
import {
  conversationExportPayloadSchema,
  conversationImportDataSchema,
  conversationImportExternalArgsSchema,
  conversationListArgsSchema,
  conversationSetAssistantArgsSchema,
  conversationCreateArgsSchema,
  CONVERSATION_IMPORT_MAX_FILE_BYTES
} from '../../../shared/schemas/conversations'
import { idSchema } from '../../../shared/schemas/providers'
import { isSmartTitleEnabled, setSmartTitleEnabled } from '../../conversation/title-config'
import { cleanupDragTempDir, writeDragTempFile, isDragTempPath, DRAG_CONTENT_MAX_CHARS } from '../../export/drag-temp'

/** 拖拽图标（Windows startDrag 要求非空 icon）：内置 1×1 透明 PNG */
function dragIcon(): Electron.NativeImage {
  return nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
  )
}

/** 与 message.repo 的 MAX_MESSAGE_CONTENT_CHARS 同口径：外部文件解析不设单条上限，落库前截断 */
const IMPORT_MESSAGE_CONTENT_MAX_CHARS = 1_000_000

/** 导入归属助手口径（外部/JSON/加密三条导入路径共用）：
 * id 无效或助手已删除 → 静默回落 null（自由会话），不阻断导入；
 * assistantRepo.get 覆盖内置助手，合法 id 原样保留 */
function resolveImportOwnerId(assistantId: string | null | undefined): string | null {
  return assistantId && assistantRepo.get(assistantId) ? assistantId : null
}

/**
 * 导入消息的状态归一：导出文件可能截在流式中，带着 status='streaming'。
 * 这种消息写进库后再没有运行会去推进它，界面会永远显示「生成中」，按已完成收下。
 */
function normalizeImportedStatus(status: string | null | undefined): string {
  if (!status || status === 'streaming') return 'done'
  return status
}

/**
 * 删除会话前清理其消息关联的附件 KB 文档（含子会话）。
 * conversationRepo.delete 会级联删整棵子树，只清根会话会漏掉子会话消息的向量副本，仍被检索命中。
 * 返回本次将删除的会话 id 列表（根 + 全部后代）。
 */
function purgeConversationAttachments(rootId: string): string[] {
  const doomed = [rootId, ...conversationRepo.descendantIds(rootId)]
  for (const cid of doomed) {
    for (const m of messageRepo.listByConversation(cid)) {
      deleteMessageAttachmentDocs(m.id)
    }
  }
  return doomed
}

export function registerConversationHandlers(): void {
  // 冷 blob 淘汰器只认文件系统；活跃引用（trace + messages 双在）在这里注入。
  setProtectedColdRefsProvider(() => agentTraceRepo.listLiveColdRefs())
  safeHandle(IPC.CONVERSATION_LIST, (_e, assistantId?: string, isAgent?: boolean, archivedOnly?: boolean) =>
    conversationRepo.list(assistantId, isAgent, { archivedOnly }),
  conversationListArgsSchema)
  // §235：两条只读通道。渲染层不能靠「这条会话在不在列表里」推身份（列表按构造就滤掉子会话），
  // 也不能靠「用户是怎么点进来的」——命令面板那条路会绕过一切导航状态，只读判据得来自数据本身。
  safeHandle(IPC.CONVERSATION_GET, (_e, id: string) => conversationRepo.get(String(id ?? '')), argsSchema(idSchema))
  safeHandle(IPC.CONVERSATION_LIST_CHILDREN, (_e, id: string) => conversationRepo.listChildren(String(id ?? '')), argsSchema(idSchema))
  safeHandle(IPC.CONVERSATION_SET_PINNED, (_e, id: string, pinned: boolean) => {
    conversationRepo.setPinned(String(id ?? ''), pinned)
    return { ok: true }
  }, argsSchema(idSchema, z.boolean()))
  safeHandle(IPC.CONVERSATION_SET_ARCHIVED, (_e, id: string, archived: boolean) => {
    conversationRepo.setArchived(String(id ?? ''), archived)
    return { ok: true }
  }, argsSchema(idSchema, z.boolean()))
  safeHandle(IPC.CONVERSATION_CREATE, (_e, assistantId?: string | null, title?: string) =>
    conversationRepo.create({ assistantId, title }),
  conversationCreateArgsSchema)
  safeHandle(IPC.CONVERSATION_DELETE, (_e, id: string) => {
    // 先清理该会话（含子会话）消息关联的附件文档（KB 向量索引），再删会话
    purgeConversationAttachments(id)
    // 仓储只删行；磁盘上的冷数据目录由这里按「本次删掉的会话 id（含子会话）」级联清理
    const removed = conversationRepo.delete(id)
    purgeConversationColdData(removed)
    // 清会话级工具「总是允许」白名单：子会话各有自己的条目，一并清掉
    for (const cid of removed) clearSessionAllow(cid)
    return { ok: true }
  }, argsSchema(idSchema))
  // 批量删除会话：事务内逐个删（含消息/向量 FK 级联 + 工具白名单清理），单条失败不中断
  safeHandle(IPC.CONVERSATION_BATCH_DELETE, (_e, ids: string[]) => {
    const safe = ids.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, 500)
    let ok = 0
    for (const id of safe) {
      try {
        purgeConversationAttachments(id)
        const removed = conversationRepo.delete(id)
        purgeConversationColdData(removed)
        for (const cid of removed) clearSessionAllow(cid)
        ok++
      } catch {
        // 单条失败跳过，继续删其余
      }
    }
    return { ok: true, deleted: ok }
  }, argsSchema(z.array(idSchema).max(500)))
  safeHandle(IPC.CONVERSATION_RENAME, (_e, id: string, title: string) => {
    conversationRepo.rename(id, title)
    return { ok: true }
  }, argsSchema(idSchema, z.string()))
  safeHandle(IPC.CONVERSATION_SMART_TITLE_GET, () => isSmartTitleEnabled())
  safeHandle(IPC.CONVERSATION_SMART_TITLE_SET, (_e, enabled: boolean) => {
    setSmartTitleEnabled(enabled)
    return { ok: true }
  }, argsSchema(z.boolean()))

  // 输入草稿：读取/保存（空串清除）；上限 100k 与消息正文一致
  safeHandle(IPC.CONVERSATION_DRAFT_GET, (_e, id: string) => conversationRepo.getDraft(id),
    argsSchema(idSchema))
  safeHandle(IPC.CONVERSATION_DRAFT_SET, (_e, id: string, draft: string) => {
    conversationRepo.setDraft(id, draft)
    return { ok: true }
  }, argsSchema(idSchema, z.string().max(100_000)))

  // 空会话守卫删除（切会话时对前一个会话调用）；命中删除才清工具白名单
  safeHandle(IPC.CONVERSATION_DELETE_IF_EMPTY, (_e, id: string) => {
    const deleted = conversationRepo.deleteIfEmpty(id)
    if (deleted) clearSessionAllow(id)
    return { deleted }
  }, argsSchema(idSchema))
  // 启动全局清扫历史遗留空壳（0 消息/0 草稿/自动标题/未置顶）
  safeHandle(IPC.CONVERSATION_CLEANUP_EMPTY, () => ({ deleted: conversationRepo.cleanupEmptyConversations() }))

  // 会话分组文件夹：列表/新建/重命名/解散（解散只解绑会话不删内容）/移动会话
  safeHandle(IPC.CONVERSATION_GROUP_LIST, (_e, assistantId?: string | null) =>
    conversationGroupRepo.list(assistantId ?? undefined),
    argsSchema(z.string().max(64).nullable().optional()))
  safeHandle(IPC.CONVERSATION_GROUP_CREATE, (_e, assistantId: string | null, name: string) =>
    conversationGroupRepo.create({ assistantId, name: name.trim() }),
    argsSchema(z.string().max(64).nullable(), z.string().trim().min(1).max(40)))
  safeHandle(IPC.CONVERSATION_GROUP_RENAME, (_e, id: string, name: string) => {
    conversationGroupRepo.rename(id, name.trim())
    return { ok: true }
  }, argsSchema(idSchema, z.string().trim().min(1).max(40)))
  safeHandle(IPC.CONVERSATION_GROUP_DELETE, (_e, id: string) => {
    conversationGroupRepo.delete(id)
    return { ok: true }
  }, argsSchema(idSchema))
  // 改归属助手：目标必须是真实存在的助手（内置助手也算），null=自由会话。
  // 静默回落会把“选错助手”变成“会话凭空消失”，这里宁可报错。
  safeHandle(
    IPC.CONVERSATION_SET_ASSISTANT,
    (_e, arg: z.infer<typeof conversationSetAssistantArgsSchema>) => {
      if (!conversationRepo.get(arg.id)) return { ok: false, error: '会话不存在' }
      if (arg.assistantId !== null && !assistantRepo.get(arg.assistantId)) {
        return { ok: false, error: '目标助手不存在' }
      }
      return { ok: conversationRepo.setAssistant(arg.id, arg.assistantId) }
    },
    argsSchema(conversationSetAssistantArgsSchema)
  )
  // V4-Iter-609：分组按助手维度过滤，绑到别的助手的组或不存在的组会让会话从视图中消失；
  // 与 CONVERSATION_SET_ASSISTANT 同口径，错配宁可报错（groupId=null 是清分组，直接放行）
  safeHandle(IPC.CONVERSATION_SET_GROUP, (_e, convId: string, groupId: string | null) => {
    const conv = conversationRepo.get(convId)
    if (!conv) return { ok: false, error: '会话不存在' }
    if (groupId !== null) {
      // 与 buildGroupListWhere 同口径：asst-default 与 null 视为同一默认助手域
      const convOwner = conv.assistantId ?? 'asst-default'
      const group = conversationGroupRepo.list().find((g) => g.id === groupId)
      if (!group) return { ok: false, error: '目标分组不存在' }
      if ((group.assistantId ?? 'asst-default') !== convOwner) {
        return { ok: false, error: '不能把会话移动到其他助手的分组' }
      }
    }
    conversationGroupRepo.setConversationGroup(convId, groupId)
    return { ok: true }
  }, argsSchema(idSchema, z.string().max(64).nullable()))
  safeHandle(IPC.CONVERSATION_SET_NOTE, (_e, convId: string, note: string | null) => {
    conversationRepo.setNote(convId, note)
    return { ok: true }
  }, argsSchema(idSchema, z.string().max(200).nullable()))
  safeHandle(IPC.CONVERSATION_SET_SYSTEM_PROMPT_OVERRIDE, (_e, convId: string, text: string | null) => {
    conversationRepo.setSystemPromptOverride(convId, text)
    return { ok: true }
  }, argsSchema(idSchema, z.string().max(100_000).nullable()))
  // v57：Agent 模式开关按会话落库。会话不存在时返回 ok:false（不静默成功，否则"记住了"是假的）
  safeHandle(IPC.CONVERSATION_SET_AGENT_MODE, (_e, convId: string, on: boolean) =>
    ({ ok: conversationRepo.setAgentMode(String(convId ?? ''), on) }),
  argsSchema(idSchema, z.boolean()))
  // v93：顶部手选目标选了即存。null 清空，回退到 modelLabel（老会话/无手选的语义）。
  safeHandle(IPC.CONVERSATION_SET_SELECTED_MODEL, (_e, convId: string, label: string | null) => {
    const id = String(convId ?? '')
    // 与 SET_AGENT_MODE 同口径：会话不存在时不能静默成功，否则「记住了」是假的
    if (!conversationRepo.get(id)) return { ok: false }
    conversationRepo.setRunState(id, { selectedModelLabel: label })
    return { ok: true }
  }, argsSchema(idSchema, z.string().max(200).nullable()))
  safeHandle(IPC.CONVERSATION_EXPORT_MD, async (e, id: string) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: '窗口不可用' }
    const conv = conversationRepo.get(String(id ?? ''))
    if (!conv) return { ok: false, error: '会话不存在' }
    const messages = messageRepo.listByConversation(String(id ?? ''))
    const assistant = conv.assistantId ? assistantRepo.get(conv.assistantId) ?? null : null

    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `${safeFileName(conv.title)}.md`,
      filters: [
        { name: 'Markdown', extensions: ['md'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || !filePath) return { ok: true, canceled: true }
    // 原生对话框期间可能触发自动锁屏：锁态下不写明文会话
    if (lockService.getStatus().state === 'locked') return { ok: false, error: '应用已锁定，请解锁后重试' }

    const md = buildConversationMarkdown(conv, messages, assistant?.name ?? null)
    // 原子写：磁盘满/崩溃不会在用户选的位置留下半份 .md（§477）
    writeFileAtomicSync(filePath, md)
    return { ok: true, path: filePath }
  }, argsSchema(idSchema))

  // HTML 内容由渲染端生成（复用应用内 Markdown 管线，零新依赖），主进程只负责选路径存盘
  safeHandle(IPC.CONVERSATION_EXPORT_HTML, async (e, id: string, html: string) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: '窗口不可用' }
    const conv = conversationRepo.get(String(id ?? ''))
    if (!conv) return { ok: false, error: '会话不存在' }

    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `${safeFileName(conv.title)}.html`,
      filters: [
        { name: 'HTML 网页', extensions: ['html'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || !filePath) return { ok: true, canceled: true }
    if (lockService.getStatus().state === 'locked') return { ok: false, error: '应用已锁定，请解锁后重试' }

    writeFileAtomicSync(filePath, html)
    return { ok: true, path: filePath }
  }, argsSchema(idSchema, z.string().min(1).max(50 * 1024 * 1024)))

  // 批量导出：渲染端生成全部文件内容，主进程选目录统一写入（重名自动加序号）
  safeHandle(IPC.CONVERSATION_EXPORT_BATCH, async (e, files: Array<{ name: string; content: string }>) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: '窗口不可用' }
    if (!Array.isArray(files) || files.length === 0) return { ok: false, error: '没有可导出的会话' }

    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory']
    })
    if (canceled || !filePaths?.[0]) return { ok: true, canceled: true }
    if (lockService.getStatus().state === 'locked') return { ok: false, error: '应用已锁定，请解锁后重试' }
    const dir = filePaths[0]

    const finalNames = dedupeFileNames(files.map((f) => safeFileName(f.name)))
    let count = 0
    const failed: string[] = []
    files.forEach((f, i) => {
      try {
        // 逐份原子写：500 份里第 N 份失败时，前 N-1 份是完整文件，失败那份不留半截
        writeFileAtomicSync(path.join(dir, finalNames[i]!), f.content)
        count++
      } catch {
        failed.push(f.name)
      }
    })
    return { ok: true, count, dir, failed }
  }, argsSchema(z.array(z.object({
    name: z.string().min(1).max(200),
    content: z.string().max(50 * 1024 * 1024)
  })).min(1).max(500)))

  // 多选消息子集导出：渲染端已构建好 Markdown，主进程只负责选路径写单文件
  safeHandle(IPC.CONVERSATION_EXPORT_MESSAGES, async (e, payload: { defaultName: string; content: string }) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: '窗口不可用' }
    const baseName = safeFileName(payload.defaultName.replace(/\.md$/i, '') || 'messages')

    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `${baseName}.md`,
      filters: [
        { name: 'Markdown', extensions: ['md'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || !filePath) return { ok: true, canceled: true }
    if (lockService.getStatus().state === 'locked') return { ok: false, error: '应用已锁定，请解锁后重试' }

    writeFileAtomicSync(filePath, payload.content)
    return { ok: true, path: filePath }
  }, argsSchema(z.object({
    defaultName: z.string().min(1).max(200),
    // 与拖出那一路同闸（原先这里是 5MB 字面量、拖拽那路 10MB ⇒ 同一份 Markdown 拖得出去、点必失败）
    content: z.string().min(1).max(DRAG_CONTENT_MAX_CHARS)
  })))

  // 导出拖拽到桌面（Electron 文件拖出）：
  // prepare-drag（invoke，pointerdown 预调）：内容写到 os.tmpdir()/pocketai-export/ 下，返回路径
  // start-drag（send，dragstart 同步调）：校验路径归属后 webContents.startDrag
  safeHandle(IPC.EXPORT_PREPARE_DRAG, (_e, payload: { defaultName: string; ext: 'md' | 'png'; content: string }) => {
    try {
      // 每次准备时顺手清理过期临时文件（惰性清理，无需定时器）
      cleanupDragTempDir()
      const filePath = writeDragTempFile(payload.defaultName, payload.ext, payload.content)
      return { ok: true as const, path: filePath }
    } catch (err) {
      return { ok: false as const, error: errMsg(err) }
    }
  }, argsSchema(z.object({
    defaultName: z.string().min(1).max(200),
    ext: z.enum(['md', 'png']),
    content: z.string().min(1).max(DRAG_CONTENT_MAX_CHARS)
  })))

  // dragstart 是同步事件，只能走 send（不能用 invoke 等待返回值）；
  // 安全关键：渲染端可传任意路径，必须校验归属拖拽临时目录，否则等于任意文件拖出泄露。
  // SEC-22：锁网关只包装 ipcMain.handle，send 通道不在其覆盖内——这里显式补一道锁检查，
  // 否则锁屏期仍能把先前生成的临时导出文件拖出去（内容含会话正文）。
  ipcMain.on(IPC.EXPORT_START_DRAG, (e, payload: unknown) => {
    if (lockService.getStatus().state === 'locked') return
    const p = payload as { path?: unknown }
    if (typeof p?.path !== 'string' || !isDragTempPath(p.path)) return
    if (!fs.existsSync(p.path)) return
    e.sender.startDrag({ file: p.path, icon: dragIcon() })
  })

  // 单条导出 PDF：渲染端生成自包含 HTML，主进程隐藏窗口 printToPDF 后存盘（见 export/pdf.ts）
  safeHandle(IPC.CONVERSATION_EXPORT_PDF, async (e, id: string, html: string) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: '窗口不可用' }
    const conv = conversationRepo.get(String(id ?? ''))
    if (!conv) return { ok: false, error: '会话不存在' }

    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `${safeFileName(conv.title)}.pdf`,
      filters: [
        { name: 'PDF 文档', extensions: ['pdf'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || !filePath) return { ok: true, canceled: true }
    if (lockService.getStatus().state === 'locked') return { ok: false, error: '应用已锁定，请解锁后重试' }

    try {
      const pdf = await htmlToPdf(html)
      if (lockService.getStatus().state === 'locked') return { ok: false, error: '应用已锁定，请解锁后重试' }
      writeFileAtomicSync(filePath, Buffer.from(pdf))
      return { ok: true, path: filePath }
    } catch (err) {
      return { ok: false, error: errMsg(err) }
    }
  }, argsSchema(idSchema, z.string().min(1).max(50 * 1024 * 1024)))

  // 批量导出 PDF：同 EXPORT_BATCH 模式（选目录/重名加序号/单文件失败计 failed），
  // 但逐会话 printToPDF 耗时 ~1s/个，数组上限收紧到 50（渲染端多选通道同限）
  safeHandle(IPC.CONVERSATION_EXPORT_PDF_BATCH, async (e, files: Array<{ name: string; content: string }>) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: '窗口不可用' }
    if (!Array.isArray(files) || files.length === 0) return { ok: false, error: '没有可导出的会话' }

    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory']
    })
    if (canceled || !filePaths?.[0]) return { ok: true, canceled: true }
    if (lockService.getStatus().state === 'locked') return { ok: false, error: '应用已锁定，请解锁后重试' }
    const dir = filePaths[0]

    const finalNames = dedupeFileNames(files.map((f) => safeFileName(f.name)))
    let count = 0
    const failed: string[] = []
    // 串行转换：隐藏窗口单例 + 队列在 htmlToPdf 内部，这里顺序 await 即可
    for (let i = 0; i < files.length; i++) {
      try {
        const pdf = await htmlToPdf(files[i]!.content)
        if (lockService.getStatus().state === 'locked') return { ok: false, error: '应用已锁定，请解锁后重试' }
        writeFileAtomicSync(path.join(dir, finalNames[i]!), Buffer.from(pdf))
        count++
      } catch {
        failed.push(files[i]!.name)
      }
    }
    return { ok: true, count, dir, failed }
  }, argsSchema(z.array(z.object({
    name: z.string().min(1).max(200),
    content: z.string().min(1).max(50 * 1024 * 1024)
  })).min(1).max(50)))

  safeHandle(IPC.CONVERSATION_EXPORT_ENCRYPTED, async (e, id: string, password: string) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: '窗口不可用' }
    const conv = conversationRepo.get(String(id ?? ''))
    if (!conv) return { ok: false, error: '会话不存在' }
    const messages = messageRepo.listByConversation(String(id ?? ''))
    const assistant = conv.assistantId ? assistantRepo.get(conv.assistantId) ?? null : null

    const payload = {
      version: 1,
      exportedAt: Date.now(),
      conversation: conv,
      messages,
      assistant
    }
    const safeName = safeFileName(conv.title)
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `${safeName}.moxia`,
      filters: [
        { name: 'Moxia 加密文件', extensions: ['moxia'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || !filePath) return { ok: true, canceled: true }

    // KDF 排在保存对话框之后（V4-Iter-330）：改前点完导出要先等一轮 PBKDF2 才弹框，
    // 用户在框里取消时那一轮纯白跑
    const encrypted = encryptWithPassword(password, JSON.stringify(payload))
    writeFileAtomicSync(filePath, encrypted)
    return { ok: true, path: filePath }
  }, argsSchema(idSchema, z.string().min(1)))
  safeHandle(IPC.CONVERSATION_IMPORT_ENCRYPTED, async (e, password: string) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: '窗口不可用' }
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [
        { name: 'Moxia 加密文件', extensions: ['moxia'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || !filePaths?.length) return { ok: true, canceled: true }

    // 文件大小预检：解密需要完整载入内存，先挡掉数 GB 的伪造文件
    let stat: fs.Stats
    try {
      stat = fs.statSync(filePaths[0]!)
    } catch {
      return { ok: false, error: '无法读取所选文件' }
    }
    if (!stat.isFile() || stat.size > CONVERSATION_IMPORT_MAX_FILE_BYTES) {
      return {
        ok: false,
        error: `文件过大或不是有效文件（上限 ${Math.floor(CONVERSATION_IMPORT_MAX_FILE_BYTES / 1024 / 1024)}MB）`
      }
    }

    const blob = fs.readFileSync(filePaths[0]!)
    const plaintext = decryptWithPassword(password, blob)
    let raw: unknown
    try {
      raw = JSON.parse(plaintext)
    } catch {
      return { ok: false, error: '文件已损坏（解密成功但内容不是有效 JSON）' }
    }

    // 解密只保证密文真实性，不保证内容善意：按导入边界 schema 逐字段校验
    const parsed = conversationImportDataSchema.safeParse(raw)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const path = issue?.path?.join('.') || '内容'
      return { ok: false, error: `无效的加密文件内容：${path} ${issue?.message ?? '校验失败'}` }
    }
    const payload = parsed.data
    const c = payload.conversation
    const newConv = conversationRepo.create({
      assistantId: resolveImportOwnerId(c.assistantId),
      title: (c.title ?? '导入的会话') + ' (加密导入)',
      modelLabel: c.modelLabel ?? undefined,
      selectedModelLabel: c.selectedModelLabel ?? undefined,
      titleDefault: false
    })

    // 事务原子写入：中途失败回滚，不留下半个导入会话
    const handle = dbService.getHandle()
    let count = 0
    const tx = handle.transaction((msgs: typeof payload.messages) => {
      for (const m of msgs) {
        handle.prepare(
          `INSERT INTO messages (id, conversation_id, role, content, provider, model, status, parent_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          randomUUID(),
          newConv.id,
          m.role,
          m.content ?? '',
          m.provider ?? null,
          m.model ?? null,
          normalizeImportedStatus(m.status),
          null,
          m.createdAt ?? Date.now()
        )
        count++
      }
    })
    try {
      tx(payload.messages)
    } catch (e) {
      conversationRepo.delete(newConv.id)
      return { ok: false, error: `导入写入失败，已回滚：${errMsg(e)}` }
    }
    return { ok: true, conversationId: newConv.id, messageCount: count }
  }, argsSchema(z.string().min(1)))
  safeHandle(IPC.CONVERSATION_IMPORT, (_e, payload: ConversationExportPayload) => {
    if (!payload?.conversation || !Array.isArray(payload.messages)) {
      return { ok: false, error: '无效的导出格式' }
    }
    const c = payload.conversation
    const newConv = conversationRepo.create({
      assistantId: resolveImportOwnerId(c.assistantId),
      title: (c.title ?? '导入的会话') + ' (导入)',
      modelLabel: c.modelLabel ?? undefined,
      selectedModelLabel: c.selectedModelLabel ?? undefined,
      titleDefault: false
    })
    // 为每条消息生成新 UUID + 构建 oldId→newId 映射（处理 parentId 链）
    const idMap = new Map<string, string>()
    for (const m of payload.messages) {
      const oldId: string = m.id
      if (oldId) idMap.set(oldId, randomUUID())
    }
    const handle = dbService.getHandle()
    const tx = handle.transaction((msgs: ConversationExportPayload['messages']) => {
      for (const m of msgs) {
        const newId = idMap.get(m.id) ?? randomUUID()
        const newParent = m.parentId ? idMap.get(m.parentId) ?? null : null
        handle.prepare(
          `INSERT INTO messages (id, conversation_id, role, content, provider, model, status, parent_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          newId,
          newConv.id,
          m.role,
          m.content ?? '',
          m.provider ?? null,
          m.model ?? null,
          normalizeImportedStatus(m.status),
          newParent,
          m.createdAt ?? Date.now()
        )
      }
    })
    // 与加密导入同一口径：消息事务回滚后，事务外已创建的会话也要删掉，
    // 否则会留下一条 0 消息的空会话脏数据
    try {
      tx(payload.messages)
    } catch (e) {
      conversationRepo.delete(newConv.id)
      return { ok: false, error: `导入写入失败，已回滚：${errMsg(e)}` }
    }
    return { ok: true, conversationId: newConv.id, messageCount: payload.messages.length }
  }, argsSchema(conversationExportPayloadSchema))

  // ---------- 外部平台记录导入（ChatGPT conversations.json / Claude JSONL）----------
  // 渲染端读好文本传入；格式不明/单会话失败均不阻断其余文件与会话。
  safeHandle(
    IPC.CONVERSATION_IMPORT_EXTERNAL,
    async (
      _e,
      arg: z.infer<typeof conversationImportExternalArgsSchema>
    ) => {
      const conversationCount = { n: 0 }
      const messageCount = { n: 0 }
      let skippedConversationCount = 0
      const warnings: ExternalWarning[] = []
      const addWarning = (w: ExternalWarning) => {
        if (warnings.length < 5) warnings.push(w)
      }
      // 消息级丢弃的四类计数跨文件累加。屏上那句「导入 m 条消息」只数**收下的**，
      // 少掉的那部分过去没有任何地方会说（V4-Iter-370）
      const dropped = emptyDroppedMessages()
      const handle = dbService.getHandle()
      // 归属助手：一次判定；id 无效/助手已删除静默回落自由会话，不阻断导入
      const ownerId = resolveImportOwnerId(arg.assistantId)

      for (const file of arg.files) {
        const format = detectExternalFormat(file.text)
        if (!format) {
          skippedConversationCount++
          addWarning({ code: 'IMPORT_UNKNOWN_FORMAT', where: file.name })
          continue
        }
        const baseName = file.name.replace(/\.[^.]+$/, '')
        const parsed =
          format === 'chatgpt'
            ? parseChatGptExport(file.text)
            : parseClaudeJsonl(file.text, baseName)
        skippedConversationCount += parsed.skippedConversationCount
        dropped.badJson += parsed.droppedMessages.badJson
        dropped.notEvent += parsed.droppedMessages.notEvent
        dropped.nonText += parsed.droppedMessages.nonText
        dropped.emptyText += parsed.droppedMessages.emptyText
        // 告警的"出处"用文件名（用户数据），句子本身由渲染层按码取四语
        parsed.warnings.slice(0, 5).forEach((w) => addWarning({ ...w, where: w.where ?? file.name }))

        for (const conv of parsed.conversations) {
          const suffix = conv.source === 'chatgpt' ? ' (ChatGPT 导入)' : ' (Claude 导入)'
          try {
            // 事务内建会话+写消息：失败整体回滚（better-sqlite3 transaction 抛错即 ROLLBACK），不留残会话
            const result = handle.transaction(() => {
              const newConv = conversationRepo.create({
                assistantId: ownerId,
                title: conv.title + suffix,
                titleDefault: false
              })
              const base = conv.createdAt ?? Date.now()
              conv.messages.forEach((m, i) => {
                handle.prepare(
                  `INSERT INTO messages (id, conversation_id, role, content, provider, model, status, parent_id, created_at)
                   VALUES (?, ?, ?, ?, NULL, ?, 'done', NULL, ?)`
                ).run(
                  randomUUID(),
                  newConv.id,
                  m.role,
                  // 外部文件解析不设单条正文上限，落库前按消息正文上限截断，避免单条几十 MB 撑爆库
                  m.content.slice(0, IMPORT_MESSAGE_CONTENT_MAX_CHARS),
                  m.model ?? null,
                  m.createdAt ?? base + i
                )
              })
              return conv.messages.length
            })()
            conversationCount.n++
            messageCount.n += result
          } catch (e) {
            skippedConversationCount++
            addWarning({ code: 'IMPORT_WRITE_FAILED', args: { err: errMsg(e) }, where: conv.title })
          }
        }
      }

      return {
        ok: conversationCount.n > 0,
        conversationCount: conversationCount.n,
        messageCount: messageCount.n,
        skippedConversationCount,
        // 消息级丢弃的分类计数（跨文件累加）；屏上那句「导入 m 条消息」不含这部分
        droppedMessages: dropped,
        warnings
      }
    },
    argsSchema(conversationImportExternalArgsSchema)
  )
}


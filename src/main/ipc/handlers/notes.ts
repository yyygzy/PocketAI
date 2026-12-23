// 笔记 IPC
import { dialog, BrowserWindow } from 'electron'
import { IPC } from '../../../shared/types'
import type { Note } from '../../../shared/types'
import { noteRepo } from '../../db/repositories/note.repo'
import { safeHandle, argsSchema, z } from '../safe-handle'
import {
  notesCreateSchema,
  notesUpdatePatchSchema
} from '../../../shared/schemas/notes'
import { idSchema } from '../../../shared/schemas/providers'
import { writeFileAtomicSync } from '../../files/atomic-write'
import { safeFileName } from '../../../shared/export-markdown'

export function registerNoteHandlers(): void {
  safeHandle(IPC.NOTES_LIST, () => noteRepo.list())
  safeHandle(IPC.NOTES_GET, (_e, id: string) => noteRepo.get(id), argsSchema(idSchema))
  safeHandle(
    IPC.NOTES_CREATE,
    (_e, input: { title?: string; content?: string; tags?: string[] }) => noteRepo.create(input ?? {}),
    argsSchema(notesCreateSchema)
  )
  safeHandle(
    IPC.NOTES_UPDATE,
    (
      _e,
      id: string,
      patch: Partial<Pick<Note, 'title' | 'content' | 'pinned'>> & {
        tags?: string[]
        expectedUpdatedAt?: number
      }
    ) => noteRepo.update(id, patch ?? {}),
    argsSchema(idSchema, notesUpdatePatchSchema)
  )
  safeHandle(IPC.NOTES_DELETE, (_e, id: string) => {
    noteRepo.delete(id)
    return { ok: true }
  }, argsSchema(idSchema))
  safeHandle(IPC.NOTES_SEARCH, (_e, keyword: string) => noteRepo.search(keyword ?? ''), argsSchema(z.string()))

  // 导出单条笔记为 .md：主进程弹保存框 → 原子写入
  safeHandle(IPC.NOTES_EXPORT, async (e, id: string) => {
    const note = noteRepo.get(id)
    if (!note) return { ok: false, error: '这条笔记已经不在了' }
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: '窗口不可用' }
    const base = safeFileName(note.title.trim() || 'note')
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `${base}.md`,
      filters: [
        { name: 'Markdown', extensions: ['md'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (canceled || !filePath) return { ok: true, canceled: true }
    const body = note.title.trim() ? `# ${note.title.trim()}\n\n${note.content}` : note.content
    writeFileAtomicSync(filePath, body)
    return { ok: true, path: filePath }
  }, argsSchema(idSchema))
}

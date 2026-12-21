// 翻译 IPC：流式翻译 / 中止 / 历史记录 / 术语表
import { dialog, BrowserWindow } from 'electron'
import { IPC } from '../../../shared/types'
import type { TranslateLang, TranslateRequestPayload } from '../../../shared/types'
import { runTranslate, abortTranslate } from '../../translate/translate-service'
import { translationRepo } from '../../db/repositories/translation.repo'
import { broadcast } from '../broadcast'
import { safeHandle, argsSchema, z } from '../safe-handle'
import { translateRequestSchema, glossarySaveSchema } from '../../../shared/schemas/translate'
import { idSchema } from '../../../shared/schemas/providers'

export function registerTranslateHandlers(): void {
  // 发起翻译：delta 经 TRANSLATE_CHUNK_EVENT 广播，最终结果作为 invoke 返回值
  safeHandle(IPC.TRANSLATE_RUN, async (_e, payload: TranslateRequestPayload) => {
    if (!payload || typeof payload.requestId !== 'string' || !payload.requestId) {
      return { ok: false, aborted: false, error: 'INVALID_REQUEST' }
    }
    if (typeof payload.text !== 'string' || !payload.text.trim()) {
      return { ok: false, aborted: false, error: 'EMPTY_TEXT' }
    }
    if (!payload.providerId || !payload.model) {
      return { ok: false, aborted: false, error: 'MISSING_CONFIG' }
    }
    // 渲染端类型已排除 auto，这里仅防异常入参
    if ((payload as { targetLang?: string }).targetLang === 'auto') {
      return { ok: false, aborted: false, error: 'INVALID_TARGET_LANG' }
    }
    return runTranslate(payload, (requestId, delta) =>
      broadcast(IPC.TRANSLATE_CHUNK_EVENT, { requestId, delta })
    )
  }, argsSchema(translateRequestSchema))
  safeHandle(IPC.TRANSLATE_ABORT, (_e, requestId: string) => {
    if (typeof requestId === 'string') abortTranslate(requestId)
    return { ok: true }
  }, argsSchema(z.string()))
  safeHandle(IPC.TRANSLATION_LIST, () => translationRepo.historyList())
  safeHandle(IPC.TRANSLATION_DELETE, (_e, id: string) => {
    if (typeof id === 'string') translationRepo.historyDelete(id)
    return { ok: true }
  }, argsSchema(idSchema))
  // 体检第三批 E3：清空历史是不可撤销的批量删除，渲染端那道 confirm 只是体验层，
  // 被注入的渲染进程可直接调 IPC 绕过。主进程自己再弹一次原生确认（与 TRANSLATION_DELETE
  // 单条删除不同，这里一次性清空整个表，值得再问一道）。
  safeHandle(IPC.TRANSLATION_CLEAR, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      buttons: ['取消', '确认清空'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: '清空翻译历史',
      message: '确定要清空全部翻译历史吗？',
      detail: '此操作不可撤销。'
    }
    const { response } = win
      ? await dialog.showMessageBox(win, options)
      : await dialog.showMessageBox(options)
    if (response !== 1) return { ok: false as const, canceled: true as const, error: '已取消' }
    translationRepo.historyClear()
    return { ok: true }
  })
  safeHandle(IPC.GLOSSARY_LIST, () => translationRepo.glossaryList())
  safeHandle(
    IPC.GLOSSARY_SAVE,
    (_e, input: { sourceTerm?: string; targetTerm?: string; sourceLang?: string; targetLang?: string }) => {
      const sourceTerm = String(input?.sourceTerm ?? '').trim()
      const targetTerm = String(input?.targetTerm ?? '').trim()
      if (!sourceTerm || !targetTerm) throw new Error('GLOSSARY_TERM_EMPTY:术语表词条不能为空')
      const rawSourceLang = String(input?.sourceLang ?? '')
      const rawTargetLang = String(input?.targetLang ?? '')
      if (!rawSourceLang || rawSourceLang === 'auto' || !rawTargetLang || rawTargetLang === 'auto') {
        throw new Error('GLOSSARY_LANG_INVALID:术语表必须指定源语言与目标语言')
      }
      return translationRepo.glossaryAdd({
        sourceTerm,
        targetTerm,
        sourceLang: rawSourceLang as Exclude<TranslateLang, 'auto'>,
        targetLang: rawTargetLang as Exclude<TranslateLang, 'auto'>
      })
    },
    argsSchema(glossarySaveSchema)
  )
  safeHandle(IPC.GLOSSARY_DELETE, (_e, id: string) => {
    if (typeof id === 'string') translationRepo.glossaryDelete(id)
    return { ok: true }
  }, argsSchema(idSchema))
}

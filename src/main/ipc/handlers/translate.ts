// 翻译 IPC：流式翻译 / 中止 / 历史记录 / 术语表
import { app, dialog, BrowserWindow } from 'electron'
import fs from 'node:fs'
import { IPC } from '../../../shared/types'
import type { TranslateLang, TranslateRequestPayload } from '../../../shared/types'
import { runTranslate, abortTranslate } from '../../translate/translate-service'
import { translationRepo } from '../../db/repositories/translation.repo'
import { writeFileAtomicSync } from '../../files/atomic-write'
import { broadcast } from '../broadcast'
import { safeHandle, argsSchema, z } from '../safe-handle'
import {
  translateRequestSchema,
  glossarySaveSchema,
  glossaryImportFileSchema,
  glossaryImportItemSchema,
  bilingualExportSchema,
  TRANSLATE_MAX_TEXT_CHARS
} from '../../../shared/schemas/translate'
import { idSchema } from '../../../shared/schemas/providers'

type DialogLang = 'zh' | 'en' | 'ja' | 'ko'

interface ClearDialogText {
  title: string
  message: string
  detail: string
  cancel: string
  confirm: string
}

/** 清空翻译历史原生确认框四语文案（主进程没有 i18n 字典，单独维护这一份） */
const CLEAR_DIALOG_TEXT: Record<DialogLang, ClearDialogText> = {
  zh: {
    title: '清空翻译历史',
    message: '确定要清空全部翻译历史吗？',
    detail: '此操作不可撤销。',
    cancel: '取消',
    confirm: '确认清空'
  },
  en: {
    title: 'Clear translation history',
    message: 'Clear all translation history?',
    detail: 'This action cannot be undone.',
    cancel: 'Cancel',
    confirm: 'Clear'
  },
  ja: {
    title: '翻訳履歴を消去',
    message: '翻訳履歴をすべて消去しますか？',
    detail: 'この操作は取り消せません。',
    cancel: 'キャンセル',
    confirm: '消去する'
  },
  ko: {
    title: '번역 기록 지우기',
    message: '모든 번역 기록을 지우시겠습니까?',
    detail: '이 작업은 되돌릴 수 없습니다.',
    cancel: '취소',
    confirm: '지우기'
  }
}

function normalizeDialogLang(v: unknown): DialogLang | null {
  return v === 'zh' || v === 'en' || v === 'ja' || v === 'ko' ? v : null
}

/** 界面语言归一：显式传入优先，否则按系统语言推断，缺省沿用界面默认中文 */
function resolveDialogLang(lang?: unknown, osLocale?: string): DialogLang {
  const explicit = normalizeDialogLang(lang)
  if (explicit) return explicit
  const loc = String(osLocale ?? '').toLowerCase()
  if (loc.startsWith('ja')) return 'ja'
  if (loc.startsWith('ko')) return 'ko'
  return 'zh'
}

/**
 * 选择清空确认框文案语言：优先用渲染端传入的当前界面语言；
 * 缺省/非法时按系统语言推断，推断不出沿用界面默认中文（与渲染端 readInitialLang 同口径）。
 */
export function resolveClearDialogText(lang?: unknown, osLocale?: string): ClearDialogText {
  return CLEAR_DIALOG_TEXT[resolveDialogLang(lang, osLocale)]
}

interface BilingualText {
  title: string
  source: string
  translation: string
}

/** 双语稿导出文件内标题四语文案（主进程没有 i18n 字典，单独维护这一份） */
const BILINGUAL_TEXT: Record<DialogLang, BilingualText> = {
  zh: { title: '双语对照稿', source: '原文', translation: '译文' },
  en: { title: 'Bilingual Draft', source: 'Source', translation: 'Translation' },
  ja: { title: '対訳ドラフト', source: '原文', translation: '訳文' },
  ko: { title: '이중 언어 대조본', source: '원문', translation: '번역문' }
}

/** 按空行切分段落（统一换行符并去掉空段） */
function splitParagraphs(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
}

/**
 * 生成双语稿 Markdown：原文与译文段落数一致时逐段对照，
 * 否则退回「原文 / 译文」两段式，避免错位配对。
 */
export function buildBilingualMarkdown(
  payload: {
    sourceText: string
    targetText: string
    sourceLang: string
    targetLang: string
    style: string
    lang?: string
  },
  osLocale?: string
): string {
  const text = BILINGUAL_TEXT[resolveDialogLang(payload.lang, osLocale)]
  const head = `# ${text.title}\n\n> ${payload.sourceLang} → ${payload.targetLang} · ${payload.style}\n\n`
  const src = splitParagraphs(payload.sourceText)
  const tgt = splitParagraphs(payload.targetText)
  if (src.length > 0 && src.length === tgt.length) {
    const body = src
      .map((s, i) => `## ${text.source}\n\n${s}\n\n## ${text.translation}\n\n${tgt[i]}`)
      .join('\n\n---\n\n')
    return `${head}${body}\n`
  }
  return `${head}## ${text.source}\n\n${payload.sourceText.trim()}\n\n## ${text.translation}\n\n${payload.targetText.trim()}\n`
}

/** 术语表去重键：同语向 + 源词（去空白、忽略大小写）视为同一条 */
function glossaryDupKey(sourceTerm: string, sourceLang: string, targetLang: string): string {
  return `${sourceLang}\u0000${targetLang}\u0000${sourceTerm.trim().toLowerCase()}`
}

function assertGlossaryUnique(
  sourceTerm: string,
  sourceLang: string,
  targetLang: string,
  excludeId?: string
): void {
  const key = glossaryDupKey(sourceTerm, sourceLang, targetLang)
  const dup = translationRepo
    .glossaryList()
    .some((g) => g.id !== excludeId && glossaryDupKey(g.sourceTerm, g.sourceLang, g.targetLang) === key)
  if (dup) throw new Error('GLOSSARY_DUPLICATE:术语已存在')
}

function validateGlossaryInput(input: {
  sourceTerm?: string
  targetTerm?: string
  sourceLang?: string
  targetLang?: string
}): {
  sourceTerm: string
  targetTerm: string
  sourceLang: Exclude<TranslateLang, 'auto'>
  targetLang: Exclude<TranslateLang, 'auto'>
} {
  const sourceTerm = String(input?.sourceTerm ?? '').trim()
  const targetTerm = String(input?.targetTerm ?? '').trim()
  if (!sourceTerm || !targetTerm) throw new Error('GLOSSARY_TERM_EMPTY:术语表词条不能为空')
  const rawSourceLang = String(input?.sourceLang ?? '')
  const rawTargetLang = String(input?.targetLang ?? '')
  if (!rawSourceLang || rawSourceLang === 'auto' || !rawTargetLang || rawTargetLang === 'auto') {
    throw new Error('GLOSSARY_LANG_INVALID:术语表必须指定源语言与目标语言')
  }
  return {
    sourceTerm,
    targetTerm,
    sourceLang: rawSourceLang as Exclude<TranslateLang, 'auto'>,
    targetLang: rawTargetLang as Exclude<TranslateLang, 'auto'>
  }
}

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
  safeHandle(IPC.TRANSLATION_CLEAR, async (e, lang?: unknown) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    const text = resolveClearDialogText(lang, app.getLocale())
    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      buttons: [text.cancel, text.confirm],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: text.title,
      message: text.message,
      detail: text.detail
    }
    const { response } = win
      ? await dialog.showMessageBox(win, options)
      : await dialog.showMessageBox(options)
    if (response !== 1) return { ok: false as const, canceled: true as const, error: 'CANCELED' }
    translationRepo.historyClear()
    return { ok: true }
  })
  safeHandle(IPC.GLOSSARY_LIST, () => translationRepo.glossaryList())
  safeHandle(
    IPC.GLOSSARY_SAVE,
    (_e, input: { sourceTerm?: string; targetTerm?: string; sourceLang?: string; targetLang?: string }) => {
      const valid = validateGlossaryInput(input)
      assertGlossaryUnique(valid.sourceTerm, valid.sourceLang, valid.targetLang)
      return translationRepo.glossaryAdd(valid)
    },
    argsSchema(glossarySaveSchema)
  )
  safeHandle(
    IPC.GLOSSARY_UPDATE,
    (
      _e,
      id: string,
      input: { sourceTerm?: string; targetTerm?: string; sourceLang?: string; targetLang?: string }
    ) => {
      const valid = validateGlossaryInput(input)
      assertGlossaryUnique(valid.sourceTerm, valid.sourceLang, valid.targetLang, id)
      const updated = translationRepo.glossaryUpdate(id, valid)
      if (!updated) throw new Error('GLOSSARY_NOT_FOUND:术语条目不存在')
      return updated
    },
    argsSchema(idSchema, glossarySaveSchema)
  )
  safeHandle(IPC.GLOSSARY_DELETE, (_e, id: string) => {
    if (typeof id === 'string') translationRepo.glossaryDelete(id)
    return { ok: true }
  }, argsSchema(idSchema))

  // ---------- 术语表导出：全量 JSON → showSaveDialog 存盘 ----------
  safeHandle(IPC.GLOSSARY_EXPORT, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: 'WINDOW_UNAVAILABLE' }
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: 'translate-glossary.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (canceled || !filePath) return { ok: true, canceled: true }
    const terms = translationRepo.glossaryList().map((g) => ({
      sourceTerm: g.sourceTerm,
      targetTerm: g.targetTerm,
      sourceLang: g.sourceLang,
      targetLang: g.targetLang
    }))
    writeFileAtomicSync(filePath, JSON.stringify({ version: 1, terms }, null, 2))
    return { ok: true, path: filePath, count: terms.length }
  })

  // ---------- 术语表导入：showOpenDialog 读 JSON → 逐条校验/去重后写入 ----------
  safeHandle(IPC.GLOSSARY_IMPORT, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: 'WINDOW_UNAVAILABLE' }
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (canceled || !filePaths[0]) return { ok: true, canceled: true }

    let parsed: unknown
    try {
      parsed = JSON.parse(fs.readFileSync(filePaths[0], 'utf8'))
    } catch {
      throw new Error('GLOSSARY_IMPORT_INVALID:术语表文件格式不正确')
    }
    const top = glossaryImportFileSchema.safeParse(parsed)
    if (!top.success) throw new Error('GLOSSARY_IMPORT_INVALID:术语表文件格式不正确')

    const seen = new Set(
      translationRepo.glossaryList().map((g) => glossaryDupKey(g.sourceTerm, g.sourceLang, g.targetLang))
    )
    let imported = 0
    let skipped = 0
    for (const raw of top.data.terms) {
      const item = glossaryImportItemSchema.safeParse(raw)
      if (!item.success) {
        skipped++
        continue
      }
      const key = glossaryDupKey(item.data.sourceTerm, item.data.sourceLang, item.data.targetLang)
      if (seen.has(key)) {
        skipped++
        continue
      }
      seen.add(key)
      translationRepo.glossaryAdd({
        sourceTerm: item.data.sourceTerm.trim(),
        targetTerm: item.data.targetTerm.trim(),
        sourceLang: item.data.sourceLang,
        targetLang: item.data.targetLang
      })
      imported++
    }
    return { ok: true, imported, skipped }
  })

  // ---------- 文档导入：showOpenDialog 读取 txt/md（可多选批量），超上限截断 ----------
  safeHandle(IPC.TRANSLATE_IMPORT_DOCUMENT, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: 'WINDOW_UNAVAILABLE' }
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Text', extensions: ['txt', 'md', 'markdown'] }]
    })
    if (canceled || filePaths.length === 0) return { ok: true, canceled: true }

    let text = ''
    let truncated = false
    let count = 0
    for (const p of filePaths) {
      let raw: string
      try {
        raw = fs.readFileSync(p, 'utf8')
      } catch {
        continue
      }
      const clean = raw.replace(/^\uFEFF/, '').trim()
      if (!clean) continue
      const sep = text ? '\n\n' : ''
      const remain = TRANSLATE_MAX_TEXT_CHARS - text.length - sep.length
      if (remain <= 0) {
        truncated = true
        break
      }
      if (clean.length > remain) {
        text += sep + clean.slice(0, remain)
        truncated = true
        count++
        break
      }
      text += sep + clean
      count++
    }
    if (count === 0) throw new Error('DOCUMENT_IMPORT_EMPTY:文档为空或无法读取')
    return { ok: true, text, truncated, count }
  })

  // ---------- 双语稿导出：showSaveDialog 写 Markdown（段落可对齐时逐段对照） ----------
  safeHandle(
    IPC.TRANSLATE_EXPORT_BILINGUAL,
    async (
      e,
      payload: {
        sourceText: string
        targetText: string
        sourceLang: string
        targetLang: string
        style: string
        lang?: string
      }
    ) => {
      const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0]
      if (!win) return { ok: false, error: 'WINDOW_UNAVAILABLE' }
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        defaultPath: 'translation-bilingual.md',
        filters: [
          { name: 'Markdown', extensions: ['md'] },
          { name: 'Text', extensions: ['txt'] }
        ]
      })
      if (canceled || !filePath) return { ok: true, canceled: true }
      writeFileAtomicSync(filePath, buildBilingualMarkdown(payload, app.getLocale()))
      return { ok: true, path: filePath }
    },
    argsSchema(bilingualExportSchema)
  )
}

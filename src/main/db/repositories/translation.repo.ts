// 翻译模块数据访问（v12 迁移）
//
// translations：翻译历史（原文/译文/语言对/风格/provider/模型/时间）
// translation_glossary：术语表（源词 → 目标词；v103 起按语向生效，旧行全局生效）
import { randomUUID } from 'node:crypto'
import { dbService } from '../database'
import type {
  TranslationRecord,
  GlossaryTerm,
  TranslateLang,
  TranslateStyle
} from '../../../shared/types'

interface TranslationRow {
  id: string
  source_text: string
  target_text: string
  source_lang: string
  target_lang: string
  style: string
  provider_id: string
  provider_name: string
  model: string
  created_at: number
}

interface GlossaryRow {
  id: string
  source_term: string
  target_term: string
  source_lang: string | null
  target_lang: string | null
  created_at: number
}

const HISTORY_LIMIT = 100

export function rowToTranslation(row: TranslationRow): TranslationRecord {
  return {
    id: row.id,
    sourceText: row.source_text,
    targetText: row.target_text,
    sourceLang: row.source_lang as TranslateLang,
    targetLang: row.target_lang as Exclude<TranslateLang, 'auto'>,
    style: row.style as TranslateStyle,
    providerId: row.provider_id,
    providerName: row.provider_name,
    model: row.model,
    createdAt: row.created_at
  }
}

export function rowToGlossary(row: GlossaryRow): GlossaryTerm {
  return {
    id: row.id,
    sourceTerm: row.source_term,
    targetTerm: row.target_term,
    sourceLang: (row.source_lang ?? 'auto') as TranslateLang,
    targetLang: (row.target_lang ?? '') as Exclude<TranslateLang, 'auto'> | '',
    createdAt: row.created_at
  }
}

export const translationRepo = {
  // ---------- 翻译历史 ----------
  /** 最近 N 条历史，时间倒序 */
  historyList(): TranslationRecord[] {
    const rows = dbService
      .getHandle()
      .prepare('SELECT * FROM translations ORDER BY created_at DESC LIMIT ?')
      .all(HISTORY_LIMIT) as TranslationRow[]
    return rows.map(rowToTranslation)
  },

  /** 按原文/语向/风格查最近一条历史译文（翻译记忆复用；无命中返回 null） */
  historyFindMatch(input: {
    sourceText: string
    sourceLang: TranslateLang
    targetLang: Exclude<TranslateLang, 'auto'>
    style: TranslateStyle
  }): TranslationRecord | null {
    const row = dbService
      .getHandle()
      .prepare(
        `SELECT * FROM translations
         WHERE source_text = ? AND source_lang = ? AND target_lang = ? AND style = ?
           AND TRIM(target_text) <> ''
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(input.sourceText, input.sourceLang, input.targetLang, input.style) as
      | TranslationRow
      | undefined
    return row ? rowToTranslation(row) : null
  },

  historyAdd(input: Omit<TranslationRecord, 'id' | 'createdAt'>): TranslationRecord {
    const id = randomUUID()
    const now = Date.now()
    dbService
      .getHandle()
      .prepare(
        `INSERT INTO translations
           (id, source_text, target_text, source_lang, target_lang, style,
            provider_id, provider_name, model, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.sourceText,
        input.targetText,
        input.sourceLang,
        input.targetLang,
        input.style,
        input.providerId,
        input.providerName,
        input.model,
        now
      )
    return { ...input, id, createdAt: now }
  },

  historyDelete(id: string): void {
    dbService.getHandle().prepare('DELETE FROM translations WHERE id=?').run(id)
  },

  historyClear(): void {
    dbService.getHandle().prepare('DELETE FROM translations').run()
  },

  // ---------- 术语表 ----------
  glossaryList(): GlossaryTerm[] {
    const rows = dbService
      .getHandle()
      .prepare('SELECT * FROM translation_glossary ORDER BY created_at ASC')
      .all() as GlossaryRow[]
    return rows.map(rowToGlossary)
  },

  glossaryAdd(input: {
    sourceTerm: string
    targetTerm: string
    sourceLang: Exclude<TranslateLang, 'auto'>
    targetLang: Exclude<TranslateLang, 'auto'>
  }): GlossaryTerm {
    const id = randomUUID()
    const now = Date.now()
    dbService
      .getHandle()
      .prepare(
        `INSERT INTO translation_glossary
           (id, source_term, target_term, source_lang, target_lang, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.sourceTerm, input.targetTerm, input.sourceLang, input.targetLang, now)
    return { ...input, id, createdAt: now }
  },

  glossaryUpdate(
    id: string,
    input: {
      sourceTerm: string
      targetTerm: string
      sourceLang: Exclude<TranslateLang, 'auto'>
      targetLang: Exclude<TranslateLang, 'auto'>
    }
  ): GlossaryTerm | null {
    const existing = dbService
      .getHandle()
      .prepare('SELECT created_at FROM translation_glossary WHERE id=?')
      .get(id) as { created_at: number } | undefined
    if (!existing) return null
    dbService
      .getHandle()
      .prepare(
        `UPDATE translation_glossary
           SET source_term=?, target_term=?, source_lang=?, target_lang=?
         WHERE id=?`
      )
      .run(input.sourceTerm, input.targetTerm, input.sourceLang, input.targetLang, id)
    return { ...input, id, createdAt: existing.created_at }
  },

  glossaryDelete(id: string): void {
    dbService.getHandle().prepare('DELETE FROM translation_glossary WHERE id=?').run(id)
  }
}

// 翻译页三枚 ack 通道（清空历史 / 删单条历史 / 删术语）成功时也回 `{ok:true}`。
// 过去用 isIpcFail（只判 `'ok' in v`）会把成功认成失败：库已经清了，屏上却留着旧列表，
// 看起来就是「点清空没反应」。这里真挂载 TranslateModule 按行为钉住，并保留失败侧对照。
// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { TranslateModule } from '../src/renderer/src/modules/translate/TranslateModule'
import { zh } from '../src/renderer/src/i18n/zh'
import { TRANSLATE_MAX_TEXT_CHARS } from '../src/shared/schemas/translate'
import type { GlossaryTerm, ProviderRecord, TranslationRecord } from '../src/shared/types'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!
const bodyText = (): string => document.body.textContent ?? ''
const toastTexts = (): string[] => screen.queryAllByRole('status').map((e) => e.textContent ?? '')

const HISTORY: TranslationRecord = {
  id: 'h1',
  sourceText: 'PROBE-历史原文',
  targetText: 'PROBE-历史译文',
  sourceLang: 'zh',
  targetLang: 'en',
  style: 'standard',
  providerId: 'p1',
  providerName: 'PROBE-PROVIDER',
  model: 'm1',
  createdAt: 1700000000000
}
const TERM: GlossaryTerm = {
  id: 'g1',
  sourceTerm: 'PROBE-术语',
  targetTerm: 'PROBE-译法',
  sourceLang: 'auto',
  targetLang: '',
  createdAt: 1700000000000
}
const PROVIDER = {
  id: 'p1',
  type: 'openai-compatible',
  name: 'PROBE-PROVIDER',
  baseUrl: 'https://example.invalid/v1',
  apiKeys: [],
  models: ['m1'],
  enabled: true,
  createdAt: 1
} as unknown as ProviderRecord

const baseStubs = (over: Record<string, (...a: any[]) => unknown> = {}): Record<string, any> => ({
  listProviders: () => [],
  listTranslations: () => [HISTORY],
  listGlossary: () => [TERM],
  onTranslateChunk: () => () => {},
  clearTranslations: () => ({ ok: true }),
  deleteTranslation: () => ({ ok: true }),
  deleteGlossaryTerm: () => ({ ok: true }),
  updateGlossaryTerm: () => ({ ...TERM }),
  exportGlossary: () => ({ ok: true, canceled: true }),
  importGlossary: () => ({ ok: true, canceled: true }),
  importDocument: () => ({ ok: true, canceled: true }),
  exportBilingual: () => ({ ok: true, canceled: true }),
  ...over
})

async function mountTranslate(over: Record<string, (...a: any[]) => unknown> = {}): Promise<void> {
  stubPocketai(baseStubs(over))
  mountWithProviders(<TranslateModule />)
  await waitFor(() => expect(bodyText()).toContain(HISTORY.sourceText))
}

beforeEach(() => {
  localStorage.clear()
  ;(Element.prototype as unknown as { scrollTo: () => void }).scrollTo = () => {}
})

describe('清空历史：{ok:true} 是成功，不是失败', () => {
  it('确认后列表立即清空、出现空态、零 toast', async () => {
    let clearCalls = 0
    await mountTranslate({
      clearTranslations: () => {
        clearCalls += 1
        return { ok: true }
      }
    })

    fireEvent.click(await screen.findByRole('button', { name: L('translate.history.clear') }))
    fireEvent.click(await screen.findByRole('button', { name: L('common.confirm') }))

    await waitFor(() => expect(bodyText()).not.toContain(HISTORY.sourceText))
    expect(bodyText()).toContain(L('translate.history.empty'))
    expect(toastTexts().join('|')).toBe('')
    expect(clearCalls).toBe(1)
  })

  it('取消确认不发清空，也不动列表', async () => {
    let clearCalls = 0
    await mountTranslate({
      clearTranslations: () => {
        clearCalls += 1
        return { ok: true }
      }
    })

    fireEvent.click(await screen.findByRole('button', { name: L('translate.history.clear') }))
    fireEvent.click(await screen.findByRole('button', { name: L('common.cancel') }))

    expect(clearCalls).toBe(0)
    expect(bodyText()).toContain(HISTORY.sourceText)
  })

  it('主进程原生确认框点取消：静默返回，不弹错误 toast，也不动列表', async () => {
    let passedLang: unknown
    await mountTranslate({
      clearTranslations: (lang?: unknown) => {
        passedLang = lang
        return { ok: false, canceled: true, error: 'CANCELED' }
      }
    })

    fireEvent.click(await screen.findByRole('button', { name: L('translate.history.clear') }))
    fireEvent.click(await screen.findByRole('button', { name: L('common.confirm') }))

    await waitFor(() => {
      expect(passedLang).toBe('zh')
      // 静默取消不该弹任何 toast：与「IPC 真的被调用」同一颗门里读屏，门后不再另读一帧
      expect(toastTexts().join('|')).toBe('')
    })
    expect(bodyText()).toContain(HISTORY.sourceText)
  })

  it('失败侧仍要说话，并留住列表', async () => {
    await mountTranslate({ clearTranslations: () => ({ ok: false, error: 'IO:清空失败' }) })

    fireEvent.click(await screen.findByRole('button', { name: L('translate.history.clear') }))
    fireEvent.click(await screen.findByRole('button', { name: L('common.confirm') }))

    await waitFor(() => expect(toastTexts().join('|')).toContain('IO:清空失败'))
    expect(bodyText()).toContain(HISTORY.sourceText)
  })
})

describe('同族 ack 通道：删除也要认 ok:true', () => {
  it('删单条历史后那一行消失', async () => {
    await mountTranslate()

    fireEvent.click(screen.getByTitle(L('translate.history.delete')))

    await waitFor(() => expect(bodyText()).not.toContain(HISTORY.sourceText))
    expect(toastTexts().join('|')).toBe('')
  })

  it('删术语后那一条消失', async () => {
    await mountTranslate()

    fireEvent.click(
      await screen.findByRole('button', { name: L('translate.glossary.manage').replace('{n}', '1') })
    )
    await waitFor(() => expect(bodyText()).toContain(TERM.sourceTerm))
    const row = Array.from(document.querySelectorAll('div.group')).find((el) =>
      (el.textContent ?? '').includes(TERM.sourceTerm)
    )
    expect(row, '术语行在场').toBeTruthy()
    fireEvent.click(row!.querySelector('button')!)
    // 删除已加二次确认，点掉确认弹窗
    fireEvent.click(await screen.findByRole('button', { name: L('common.confirm') }))

    await waitFor(() => expect(bodyText()).not.toContain(TERM.sourceTerm))
    expect(toastTexts().join('|')).toBe('')
  })

  it('输入框与后端上限同一把尺子：maxLength 与 n/max 计数都取共享常量', async () => {
    await mountTranslate()
    const ta = screen.getByPlaceholderText(L('translate.sourcePlaceholder')) as HTMLTextAreaElement
    expect(ta.maxLength).toBe(TRANSLATE_MAX_TEXT_CHARS)
    fireEvent.change(ta, { target: { value: 'abc' } })
    expect(bodyText()).toContain(`3/${TRANSLATE_MAX_TEXT_CHARS}`)
    expect(bodyText()).not.toContain('abc/50000')
  })
})

describe('隐私分流：本地接不了要硬失败，改走本地要说清实际模型', () => {
  async function mountWithProvider(over: Record<string, (...a: any[]) => unknown>): Promise<void> {
    await mountTranslate({ listProviders: () => [PROVIDER], ...over })
    await waitFor(() => expect(bodyText()).toContain(PROVIDER.name))
  }

  it('PRIVACY_LOCAL_UNAVAILABLE ⇒ 显示本地不可承接的专用错误，而不是裸原因码', async () => {
    await mountWithProvider({
      translate: () => ({ ok: false, aborted: false, error: 'PRIVACY_LOCAL_UNAVAILABLE' })
    })
    fireEvent.change(screen.getByPlaceholderText(L('translate.sourcePlaceholder')), {
      target: { value: '身份证号 110105199003071234' }
    })
    fireEvent.click(screen.getByRole('button', { name: L('translate.run') }))

    await waitFor(() => expect(bodyText()).toContain(L('translate.errPrivacyLocalUnavailable')))
    expect(bodyText()).not.toContain('PRIVACY_LOCAL_UNAVAILABLE')
  })

  it('成功结果带 privacyDivert ⇒ 显示实际承接的本地模型提示', async () => {
    await mountWithProvider({
      translate: () => ({
        ok: true,
        content: 'PROBE-本地译文',
        privacyDivert: {
          providerId: 'ollama-local',
          providerName: '本地 Ollama',
          model: 'qwen2.5:3b',
          signalLabel: '身份证号'
        }
      })
    })
    fireEvent.change(screen.getByPlaceholderText(L('translate.sourcePlaceholder')), {
      target: { value: '身份证号 110105199003071234' }
    })
    fireEvent.click(screen.getByRole('button', { name: L('translate.run') }))

    await waitFor(() => expect(bodyText()).toContain('PROBE-本地译文'))
    const note = document.querySelector('[data-testid="translate-privacy-note"]')
    expect(note?.textContent).toBe(
      L('translate.privacyDiverted').replace('{model}', 'qwen2.5:3b')
    )
  })
})

describe('术语表管理增强：编辑 / 筛选 / 导入导出', () => {
  const TERM2: GlossaryTerm = {
    ...TERM,
    id: 'g2',
    sourceTerm: 'SECOND-术语',
    targetTerm: 'SECOND-译法',
    sourceLang: 'en',
    targetLang: 'ja'
  }

  async function openPanel(
    over: Record<string, (...a: any[]) => unknown> = {},
    count = 1
  ): Promise<void> {
    await mountTranslate(over)
    fireEvent.click(
      await screen.findByRole('button', {
        name: L('translate.glossary.manage').replace('{n}', String(count))
      })
    )
    await waitFor(() => expect(bodyText()).toContain(TERM.sourceTerm))
  }

  it('编辑术语：点编辑回填表单，保存后行内显示新译法', async () => {
    let updateArgs: unknown[] | null = null
    await openPanel({
      updateGlossaryTerm: (id: string, input: GlossaryTerm) => {
        updateArgs = [id, input]
        return { ...TERM, ...input }
      }
    })

    fireEvent.click(screen.getByRole('button', { name: L('translate.glossary.edit') }))
    const srcInput = screen.getByPlaceholderText(L('translate.glossary.sourcePlaceholder'))
    const tgtInput = screen.getByPlaceholderText(L('translate.glossary.targetPlaceholder'))
    expect((srcInput as HTMLInputElement).value).toBe(TERM.sourceTerm)
    expect((tgtInput as HTMLInputElement).value).toBe(TERM.targetTerm)

    fireEvent.change(tgtInput, { target: { value: 'PROBE-新译法' } })
    fireEvent.click(screen.getByRole('button', { name: L('translate.glossary.save') }))

    await waitFor(() => expect(bodyText()).toContain('PROBE-新译法'))
    expect(updateArgs).toEqual([
      TERM.id,
      expect.objectContaining({ targetTerm: 'PROBE-新译法' })
    ])
  })

  it('按关键词筛选术语，无命中显示专用空态', async () => {
    await openPanel({ listGlossary: () => [TERM, TERM2] }, 2)
    await waitFor(() => expect(bodyText()).toContain(TERM2.sourceTerm))
    const search = screen.getByPlaceholderText(L('translate.glossary.searchPlaceholder'))

    fireEvent.change(search, { target: { value: 'second' } })
    expect(bodyText()).toContain(TERM2.sourceTerm)
    expect(bodyText()).not.toContain(TERM.sourceTerm)

    fireEvent.change(search, { target: { value: 'NO-SUCH-TERM' } })
    expect(bodyText()).toContain(L('translate.glossary.noMatch'))
  })

  it('导入导出按钮调用 IPC 并反馈结果；导入后重新拉取列表', async () => {
    let exportCalls = 0
    let importCalls = 0
    let listCalls = 0
    await openPanel({
      listGlossary: () => {
        listCalls += 1
        return [TERM]
      },
      exportGlossary: () => {
        exportCalls += 1
        return { ok: true, path: '/tmp/glossary.json', count: 1 }
      },
      importGlossary: () => {
        importCalls += 1
        return { ok: true, imported: 2, skipped: 1 }
      }
    })
    const listBeforeImport = listCalls

    fireEvent.click(screen.getByRole('button', { name: L('translate.glossary.export') }))
    await waitFor(() => expect(exportCalls).toBe(1))
    await waitFor(() =>
      expect(toastTexts().join('|')).toContain(
        L('translate.glossary.exportDone').replace('{n}', '1')
      )
    )

    fireEvent.click(screen.getByRole('button', { name: L('translate.glossary.import') }))
    await waitFor(() => expect(importCalls).toBe(1))
    await waitFor(() =>
      expect(toastTexts().join('|')).toContain(
        L('translate.glossary.importDone')
          .replace('{imported}', '2')
          .replace('{skipped}', '1')
      )
    )
    await waitFor(() => expect(listCalls).toBeGreaterThan(listBeforeImport))
  })
})

describe('翻译历史检索：按原文/译文/模型过滤', () => {
  const HISTORY2: TranslationRecord = {
    ...HISTORY,
    id: 'h2',
    sourceText: 'SECOND-原文',
    targetText: 'SECOND-译文',
    model: 'probe-model-2'
  }

  async function mountTwo(): Promise<void> {
    await mountTranslate({ listTranslations: () => [HISTORY, HISTORY2] })
    await waitFor(() => expect(bodyText()).toContain(HISTORY2.sourceText))
  }

  it('关键词只留命中项（原文或译文都算），清空关键词恢复全部', async () => {
    await mountTwo()
    const input = screen.getByPlaceholderText(L('translate.history.searchPlaceholder'))
    fireEvent.change(input, { target: { value: 'second' } })
    expect(bodyText()).toContain(HISTORY2.sourceText)
    expect(bodyText()).not.toContain(HISTORY.sourceText)

    fireEvent.change(input, { target: { value: 'PROBE-历史译文' } })
    expect(bodyText()).toContain(HISTORY.sourceText)
    expect(bodyText()).not.toContain(HISTORY2.sourceText)

    fireEvent.change(input, { target: { value: 'probe-model-2' } })
    expect(bodyText()).toContain(HISTORY2.sourceText)
    expect(bodyText()).not.toContain(HISTORY.sourceText)

    fireEvent.change(input, { target: { value: '' } })
    expect(bodyText()).toContain(HISTORY.sourceText)
    expect(bodyText()).toContain(HISTORY2.sourceText)
  })

  it('无命中显示专用空态，而不是"还没有翻译记录"', async () => {
    await mountTwo()
    fireEvent.change(screen.getByPlaceholderText(L('translate.history.searchPlaceholder')), {
      target: { value: 'NO-SUCH-TERM' }
    })
    expect(bodyText()).toContain(L('translate.history.noMatch'))
    expect(bodyText()).not.toContain(L('translate.history.empty'))
  })
})

describe('失败/停止/通道异常统一重试入口', () => {
  it('IPC 抛错不把界面卡在 running：落错误态并给重试键，重试成功恢复', async () => {
    let calls = 0
    await mountTranslate({
      listProviders: () => [PROVIDER],
      translate: () => {
        calls += 1
        if (calls === 1) return Promise.reject(new Error('PROBE-IPC-BOOM'))
        return { ok: true, content: 'PROBE-重试成功' }
      }
    })
    await waitFor(() => expect(bodyText()).toContain(PROVIDER.name))
    fireEvent.change(screen.getByPlaceholderText(L('translate.sourcePlaceholder')), {
      target: { value: 'hello' }
    })
    fireEvent.click(screen.getByRole('button', { name: L('translate.run') }))

    await waitFor(() => expect(bodyText()).toContain('PROBE-IPC-BOOM'))
    expect(bodyText()).not.toContain(L('translate.running'))
    fireEvent.click(screen.getByRole('button', { name: L('translate.retry') }))
    await waitFor(() => expect(bodyText()).toContain('PROBE-重试成功'))
    expect(calls).toBe(2)
  })

  it('用户停止后同一颗主键变为重试：再点一次即可重新发起', async () => {
    let calls = 0
    await mountTranslate({
      listProviders: () => [PROVIDER],
      translate: () => {
        calls += 1
        if (calls === 1) return { ok: false, aborted: true, error: '已停止' }
        return { ok: true, content: 'PROBE-停止后重试成功' }
      }
    })
    await waitFor(() => expect(bodyText()).toContain(PROVIDER.name))
    fireEvent.change(screen.getByPlaceholderText(L('translate.sourcePlaceholder')), {
      target: { value: 'hello' }
    })
    fireEvent.click(screen.getByRole('button', { name: L('translate.run') }))

    await waitFor(() => expect(bodyText()).toContain(L('translate.aborted')))
    fireEvent.click(screen.getByRole('button', { name: L('translate.retry') }))
    await waitFor(() => expect(bodyText()).toContain('PROBE-停止后重试成功'))
    expect(calls).toBe(2)
  })
})

describe('文档导入与双语稿导出', () => {
  it('导入文档：内容填入原文框并清掉旧译文；截断时给出提示', async () => {
    await mountTranslate({
      listProviders: () => [PROVIDER],
      translate: () => ({ ok: true, content: 'PROBE-旧译文' }),
      importDocument: () => ({ ok: true, text: 'PROBE-文档内容', truncated: true, count: 1 })
    })
    await waitFor(() => expect(bodyText()).toContain(PROVIDER.name))
    fireEvent.change(screen.getByPlaceholderText(L('translate.sourcePlaceholder')), {
      target: { value: 'old' }
    })
    fireEvent.click(screen.getByRole('button', { name: L('translate.run') }))
    await waitFor(() => expect(bodyText()).toContain('PROBE-旧译文'))

    fireEvent.click(screen.getByRole('button', { name: L('translate.importDocument') }))
    await waitFor(() =>
      expect(
        (screen.getByPlaceholderText(L('translate.sourcePlaceholder')) as HTMLTextAreaElement).value
      ).toBe('PROBE-文档内容')
    )
    expect(bodyText()).not.toContain('PROBE-旧译文')
    await waitFor(() =>
      expect(toastTexts().join('|')).toContain(
        L('translate.importDocumentTruncated').replace('{max}', String(TRANSLATE_MAX_TEXT_CHARS))
      )
    )
  })

  it('导入文档失败（错误码）弹本地化提示', async () => {
    await mountTranslate({
      importDocument: () => ({ ok: false, error: 'DOCUMENT_IMPORT_EMPTY:文档为空或无法读取' })
    })
    fireEvent.click(screen.getByRole('button', { name: L('translate.importDocument') }))
    await waitFor(() =>
      expect(toastTexts().join('|')).toContain(L('translate.importDocumentEmpty'))
    )
  })

  it('导出双语稿：无译文时禁用；有译文时带当前语向与界面语言调 IPC 并提示成功', async () => {
    let payload: any = null
    await mountTranslate({
      listProviders: () => [PROVIDER],
      translate: () => ({ ok: true, content: 'PROBE-译文' }),
      exportBilingual: (p: any) => {
        payload = p
        return { ok: true, path: '/tmp/bilingual.md' }
      }
    })
    await waitFor(() => expect(bodyText()).toContain(PROVIDER.name))
    const exportBtn = screen.getByRole('button', { name: L('translate.exportBilingual') }) as HTMLButtonElement
    expect(exportBtn.disabled).toBe(true)

    fireEvent.change(screen.getByPlaceholderText(L('translate.sourcePlaceholder')), {
      target: { value: 'PROBE-原文' }
    })
    fireEvent.click(screen.getByRole('button', { name: L('translate.run') }))
    await waitFor(() => expect(bodyText()).toContain('PROBE-译文'))
    expect(exportBtn.disabled).toBe(false)

    fireEvent.click(exportBtn)
    await waitFor(() => expect(payload).toBeTruthy())
    expect(payload).toEqual(
      expect.objectContaining({
        sourceText: 'PROBE-原文',
        targetText: 'PROBE-译文',
        sourceLang: 'auto',
        targetLang: 'en',
        style: 'standard',
        lang: 'zh'
      })
    )
    await waitFor(() =>
      expect(toastTexts().join('|')).toContain(L('translate.exportBilingualDone'))
    )
  })

  it('导出双语稿取消静默，不弹错误 toast', async () => {
    await mountTranslate({
      listProviders: () => [PROVIDER],
      translate: () => ({ ok: true, content: 'PROBE-译文' })
    })
    await waitFor(() => expect(bodyText()).toContain(PROVIDER.name))
    fireEvent.change(screen.getByPlaceholderText(L('translate.sourcePlaceholder')), {
      target: { value: 'PROBE-原文' }
    })
    fireEvent.click(screen.getByRole('button', { name: L('translate.run') }))
    await waitFor(() => expect(bodyText()).toContain('PROBE-译文'))

    fireEvent.click(screen.getByRole('button', { name: L('translate.exportBilingual') }))
    await waitFor(() => expect(bodyText()).toContain('PROBE-译文'))
    expect(toastTexts().join('|')).toBe('')
  })

  it('翻译记忆复用：默认开启并提示命中来源；取消勾选后请求不复用', async () => {
    const payloads: any[] = []
    await mountTranslate({
      listProviders: () => [PROVIDER],
      translate: (p: any) => {
        payloads.push(p)
        return {
          ok: true,
          content: 'PROBE-记忆译文',
          fromMemory: { providerName: '旧服务商', model: 'old-model', createdAt: 1 }
        }
      }
    })
    await waitFor(() => expect(bodyText()).toContain(PROVIDER.name))
    fireEvent.change(screen.getByPlaceholderText(L('translate.sourcePlaceholder')), {
      target: { value: 'PROBE-记忆原文' }
    })
    fireEvent.click(screen.getByRole('button', { name: L('translate.run') }))
    await waitFor(() => expect(bodyText()).toContain('PROBE-记忆译文'))
    expect(payloads[0].reuseMemory).toBe(true)
    expect(screen.getByTestId('translate-memory-note').textContent).toContain('旧服务商')
    expect(screen.getByTestId('translate-memory-note').textContent).toContain('old-model')

    fireEvent.click(screen.getByTestId('translate-reuse-memory'))
    fireEvent.click(screen.getByRole('button', { name: L('translate.run') }))
    await waitFor(() => expect(payloads).toHaveLength(2))
    expect(payloads[1].reuseMemory).toBe(false)
  })
})

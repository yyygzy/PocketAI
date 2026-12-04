// @vitest-environment jsdom
// macOS 截图授权的「上屏那一半」CI 覆盖：主窗 Composer 拿到 permission 码后，
// 四语都必须显示该语字典里的「系统拒绝了屏幕捕获权限」，而不是裸错误码或中文兜底。
// 真机授权流程（系统设置里点授权、desktopCapturer 首次弹窗）不在 CI 范围，见台账第十一节。
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { Composer } from '../src/renderer/src/modules/chat/Composer'
import { zh } from '../src/renderer/src/i18n/zh'
import type { Lang } from '../src/renderer/src/i18n'

type Dict = Record<string, string>
const LANGS: Lang[] = ['zh', 'en', 'ja', 'ko']
const BUDGET = { timeout: 8000, interval: 50 }

async function dictOf(lang: Lang): Promise<Dict> {
  if (lang === 'zh') return zh as Dict
  const mod = (await import(`../src/renderer/src/i18n/${lang}`)) as Record<string, Dict>
  const loaded = mod[lang]
  if (!loaded) throw new Error(`${lang} 字典模块里没有导出 ${lang}`)
  return loaded
}

beforeAll(() => { Element.prototype.scrollIntoView = () => {} })
beforeEach(() => { localStorage.clear() })

for (const lang of LANGS) {
  describe(`截图 permission 码上屏 — ${lang}`, () => {
    let dict: Dict
    beforeEach(async () => {
      localStorage.setItem('pocketai.lang', lang)
      dict = await dictOf(lang)
    })

    it('显示该语「权限被拒」译文，不露裸码，也不露其它 i18n key', async () => {
      stubPocketai({
        listPromptSnippets: () => [],
        captureScreenshot: () => ({ ok: false, code: 'permission' })
      })
      mountWithProviders(
        <Composer
          streaming={false}
          canSend
          onSend={() => {}}
          onStop={() => {}}
          draftKey={`conv-shot-perm-${lang}`}
        />
      )

      // 等 I18nProvider 的异步字典 chunk 真正切到目标语（zh 同步、其余异步，不等会拿到中文兜底）
      await waitFor(() => {
        expect(document.body.textContent).toContain(dict['common.send']!)
      }, BUDGET)

      // 打开「+」→ 截图二级页 → 点整个屏幕（与既有 composer-screenshot-entry 同路径）
      fireEvent.click(screen.getByTestId('composer-plus-open'))
      fireEvent.click(await screen.findByTestId('composer-plus-screenshot', {}, BUDGET))
      fireEvent.click(await screen.findByTestId('composer-plus-capture-screen', {}, BUDGET))

      const expected = dict['popup.capture.err.permission']
      expect(expected).toBeTruthy()
      await waitFor(() => {
        expect((document.body.textContent ?? '')).toContain(expected!)
      }, BUDGET)
      const texts = document.body.textContent ?? ''
      expect(texts).not.toContain('permission:')
      expect(texts).not.toContain('popup.capture.err.')
      if (lang !== 'zh') expect(texts).not.toContain(zh['popup.capture.err.permission']!)
    })
  })
}

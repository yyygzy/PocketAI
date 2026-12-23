// 2026-12-23：审计 2026-12 第一章 P1/P2 收口之后的同型扫尾闸门。
// 这些点位仍只靠 try/catch —— safeHandle 的失败是 resolve 的 {ok:false}，catch 不执行，
// 界面会留下"存上了 / 已上锁 / 已重建 / 预览已开"等与事实不符的状态。
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (rel: string): string =>
  fs
    .readFileSync(path.resolve(__dirname, rel), 'utf-8')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('//'))
    .join('\n')

const R = '../src/renderer/src'

const SITES: Array<[string, string]> = [
  [`${R}/components/SnippetManager.tsx`, 'window.pocketai.updatePromptSnippet(editing.id'],
  [`${R}/components/SnippetManager.tsx`, 'window.pocketai.createPromptSnippet({ title, content })'],
  [`${R}/modules/knowledge/KnowledgeModule.tsx`, 'window.pocketai.reindexKbDocument(kb.id, docId)'],
  [`${R}/modules/settings/SettingsModule.tsx`, 'window.pocketai.lockEncryption()'],
  [`${R}/modules/unlock/UnlockPage.tsx`, 'window.pocketai.saveRecoveryFile(code)'],
  [`${R}/components/agent/ProjectActions.tsx`, 'window.pocketai.previewProject(info.id)'],
  [`${R}/components/OllamaPanel.tsx`, 'window.pocketai.stopOllama()'],
  [`${R}/modules/chat/useAgentToolConfigs.ts`, 'window.pocketai.pickIcsFile()']
]

describe('形状闸门：审计同型扫尾点位必须判 IPC 失败信封', () => {
  it('覆盖 8 处调用', () => {
    expect(SITES.length).toBe(8)
  })

  for (const [rel, call] of SITES) {
    it(`${rel.split('/').pop()} — ${call} 之后必须判失败`, () => {
      const src = read(rel)
      const at = src.indexOf(call)
      expect(at, `锚点丢了：${call}`).toBeGreaterThanOrEqual(0)
      const region = src.slice(at, at + 420)
      expect(region, `${call} 未判失败信封`).toMatch(/hasIpcFailed\(/)
    })
  }
})

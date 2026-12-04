// @vitest-environment jsdom
// A7 验收补齐（docs/verify-checklist.md:31）：A1–A6 各屏本身没有四语挂载用例。
//
// 这里在四种语言下真挂 A1–A6 涉及的屏，断言三件 CI 能证的事：
// ① 渲染文本不露原始 i18n key；② 目标文案与该语字典逐字相同；③ 非空渲染（防空屏假绿）。
// 「溢出成 …」「日/韩句里夹中英文」属像素/排版，仍留真机目视，本文件不假称覆盖。
import { describe, it, expect, beforeEach } from 'vitest'
import { screen, fireEvent, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { EncryptionPanel } from '../src/renderer/src/modules/settings/SettingsModule'
import { AgentToolBars } from '../src/renderer/src/modules/chat/AgentToolBars'
import { LockOverlay } from '../src/renderer/src/components/LockOverlay'
import { FirstRunWizard } from '../src/renderer/src/modules/wizard/FirstRunWizard'
import { zh } from '../src/renderer/src/i18n/zh'
import type { Lang } from '../src/renderer/src/i18n'
import type { EncryptionStatus } from '../src/shared/types'
import type { AgentToolConfigs } from '../src/renderer/src/modules/chat/useAgentToolConfigs'

type Dict = Record<string, string>
const LANGS: Lang[] = ['zh', 'en', 'ja', 'ko']
const ZH_KEYS = Object.keys(zh)

function leakedKeys(text: string): string[] {
  return ZH_KEYS.filter((k) => text.includes(k))
}

async function dictOf(lang: Lang): Promise<Dict> {
  if (lang === 'zh') return zh as Dict
  const mod = (await import(`../src/renderer/src/i18n/${lang}`)) as Record<string, Dict>
  const loaded = mod[lang]
  if (!loaded) throw new Error(`${lang} 字典模块里没有导出 ${lang}`)
  return loaded
}

/**
 * 公共断言：先用目标文案等字典异步到位（防空屏假绿），再断无 key 泄漏 + 非空 + 逐字出现。
 * en/ja/ko 字典是动态 import，挂载瞬间可能还是 zh 兜底 —— 不等这一发就会误判成漏翻译。
 */
async function assertScreen(dict: Dict, keys: string[]) {
  const gate = dict[keys[0]!]
  expect(gate, `${JSON.stringify(keys[0])} 在该语字典里缺失`).toBeTruthy()
  // 用 waitFor 轮询文本，兼容长文案被拆到多个 DOM 节点（findByText 默认精确单节点会误判）
  await waitFor(() => expect((document.body.textContent ?? '').includes(gate!)).toBe(true))
  const text = document.body.textContent ?? ''
  expect(leakedKeys(text), '渲染文本露出原始 i18n key').toEqual([])
  expect(text.length).toBeGreaterThan(0)
  for (const k of keys) {
    const value = dict[k]
    expect(value, `${JSON.stringify(k)} 在该语字典里缺失`).toBeTruthy()
    expect(text).toContain(value!)
  }
}

const none: EncryptionStatus = {
  mode: 'none', unlocked: true, dbEncrypted: false, fieldEncrypted: true,
  masterPasswordVerified: false, kdfN: null, kdfAtCurrentTier: false,
  credentialProtection: 'unprotected', keychainAvailable: true
}
const dbLegacy: EncryptionStatus = {
  mode: 'db', unlocked: false, dbEncrypted: true, fieldEncrypted: false,
  masterPasswordVerified: false, kdfN: 32768, kdfAtCurrentTier: false,
  credentialProtection: 'master', keychainAvailable: true
}

const hardware = {
  cpu: { model: 'X', cores: 8 },
  memory: { total: 16 * 1024 ** 3, free: 8 * 1024 ** 3 },
  gpus: [],
  disk: { type: 'SSD', freeSpace: 1024 ** 3, removable: false }
}
const builtinAssistant = {
  id: 'a-builtin', name: '内置助手', description: '', avatar: '🤖',
  isBuiltin: true, toolPermissions: [], defaultProviderId: null
}

function mountEncryption(enc: EncryptionStatus) {
  stubPocketai({
    getLockStatus: () => ({ state: 'unlocked', autoLockTimeout: 0 }),
    setAutoLockTimeout: () => ({ ok: true }),
    enableEncryption: () => ({ ok: true })
  })
  mountWithProviders(<EncryptionPanel enc={enc} err={null} onChange={() => {}} />)
}

function mountAgentBar() {
  stubPocketai()
  const tools = {
    workspaceDir: 'C:/workspace',
    shellConfig: { enabled: true, policy: 'confirm' },
    wsConfig: { enabled: false, hasKey: false },
    wsKeyDraft: '', setWsKeyDraft: () => {}, pickWorkspace: () => {},
    patchShellConfig: () => {}, patchWsConfig: () => {}, patchCalConfig: () => {},
    calConfig: { enabled: false, paths: [] },
    toolUnread: { workspace: null, shell: null, webSearch: null, calendar: null },
    addIcs: () => {}
  } as unknown as AgentToolConfigs
  mountWithProviders(<AgentToolBars tools={tools} />)
}

function mountLockOverlay() {
  stubPocketai()
  mountWithProviders(
    <LockOverlay dbEncrypted={false} encKnown encPending={false} encErr={null} pwd="" onPwdChange={() => {}} onUnlock={() => {}} />
  )
}

function mountWizardSetup() {
  stubPocketai({
    getHardwareInfo: () => ({ ok: true, data: hardware }),
    getEncryptionStatus: () => ({
      mode: 'none', unlocked: true, dbEncrypted: false, fieldEncrypted: true,
      masterPasswordVerified: false, kdfN: null, kdfAtCurrentTier: false,
      credentialProtection: 'unprotected', keychainAvailable: true
    }),
    setCredentialProtection: () => ({ ok: true }),
    recommendModels: () => ({ ok: false }),
    listProviders: () => [],
    listAssistants: () => [builtinAssistant],
    listSkills: () => [],
    completeWizard: () => ({ ok: true }),
    saveProvider: () => Promise.resolve({ id: 'p1' }),
    setLastProvider: () => ({ ok: true }),
    duplicateAssistant: () => ({ ...builtinAssistant, id: 'a-copy', isBuiltin: false }),
    saveAssistant: () => ({ ok: true }),
    setAssistantPinned: () => ({ ok: true }),
    enableEncryption: () => ({ ok: true }),
    onOllamaPullEvent: () => () => {},
    onOllamaInstallEvent: () => () => {},
    getOllamaStatus: () => ({ ok: true, installed: false, liveness: 'down', models: [], version: '' }),
    getOllamaMirror: () => ({ ok: true, mirror: '' }),
    setOllamaMirror: () => ({ ok: true }),
    startOllama: () => ({ ok: true }),
    stopOllama: () => ({ ok: true })
  })
  mountWithProviders(<FirstRunWizard variant="full" onClose={() => {}} />)
}

beforeEach(() => { localStorage.clear() })

for (const lang of LANGS) {
  describe(`A1–A6 四语挂载 — ${lang}`, () => {
    let dict: Dict
    beforeEach(async () => {
      localStorage.setItem('pocketai.lang', lang)
      dict = await dictOf(lang)
    })

    it('A1/A6 — 加密面板 none 态：明文警示、字段行、尾注都在，不露 key', async () => {
      mountEncryption(none)
      await assertScreen(dict, ['enc.hintNone', 'secret.unprotectedBadge', 'enc.autoLockDescNone'])
      expect(screen.queryByText(/scrypt N=/)).toBeNull()
    })

    it('A2 — 加密面板历史档：密钥派生行与升档指引逐字出现', async () => {
      mountEncryption(dbLegacy)
      await assertScreen(dict, ['enc.kdf', 'enc.kdfUpgradeHint'])
    })

    it('A4 — Agent 终端命令：受限提示逐字渲染（title 另由既有用例钉）', async () => {
      mountAgentBar()
      await assertScreen(dict, ['agent.shell.hintOn'])
    })

    it('A5 — 锁屏遮罩 none 态：只是界面遮挡那句逐字出现', async () => {
      mountLockOverlay()
      await assertScreen(dict, ['lock.plainModeNote'])
    })

    it('A3 — 首启向导快速配置步：API Key 提示逐字出现，且不说“加密存储”', async () => {
      mountWizardSetup()
      // 等字典异步到位后按该语「下一步」走流程（第一发可能是中文兜底）
      const nextLabel = dict['wizard.next'] ?? '下一步'
      await waitFor(() => expect((document.body.textContent ?? '').includes(nextLabel)).toBe(true))
      fireEvent.click(screen.getByText(nextLabel))
      await waitFor(() => expect(document.querySelector('[data-wizard-security="keychain"]')).toBeTruthy())
      const keychain = document.querySelector('[data-wizard-security="keychain"]')!
      fireEvent.click(keychain)
      const confirm = dict['wizard.protectApply'] ?? '确认使用系统钥匙串'
      await waitFor(() => expect((document.body.textContent ?? '').includes(confirm)).toBe(true))
      fireEvent.click(screen.getByText(confirm))
      await waitFor(() => expect((document.body.textContent ?? '').includes(nextLabel)).toBe(true))
      fireEvent.click(screen.getByText(nextLabel))
      // apiKeyHint 只在选中 needKey 的预设后才出现（既有 goToSetupStep 同口径）
      await waitFor(() => expect(screen.queryByText('DeepSeek')).toBeTruthy())
      fireEvent.click(screen.getByText('DeepSeek'))
      await assertScreen(dict, ['wizard.apiKeyHint'])
      expect((document.body.textContent ?? '').includes('加密存储')).toBe(false)
    })
  })
}

// 主进程文案通道：渲染端上报四语码 → 主进程自产文案（agent 文本协议切换提示）跟随语言。
// 纯模块测试，不依赖 electron。
import { describe, it, expect } from 'vitest'
import { normalizeMainLang, setMainLang, getMainLang, mainT, type MainLang } from '../src/main/i18n'

const KEY = 'agent.textProtocolSwitched'
const SWAP_KEY = 'agent.fallbackSwapped'
const UNAVAILABLE_KEY = 'agent.fallbackUnavailable'

describe('normalizeMainLang', () => {
  it('四语原样通过，非法/大小写/缺失一律回 zh', () => {
    expect(normalizeMainLang('zh')).toBe('zh')
    expect(normalizeMainLang('en')).toBe('en')
    expect(normalizeMainLang('ja')).toBe('ja')
    expect(normalizeMainLang('ko')).toBe('ko')
    expect(normalizeMainLang('EN')).toBe('zh')
    expect(normalizeMainLang('fr')).toBe('zh')
    expect(normalizeMainLang(null)).toBe('zh')
    expect(normalizeMainLang(undefined)).toBe('zh')
  })
})

describe('当前语言状态', () => {
  it('setMainLang 归一化后写入，getMainLang 读回；默认 zh', () => {
    expect(getMainLang()).toBe('zh')
    expect(setMainLang('ja')).toBe('ja')
    expect(getMainLang()).toBe('ja')
    expect(setMainLang('bogus')).toBe('zh')
    expect(getMainLang()).toBe('zh')
  })
})

describe('mainT', () => {
  it('文本协议切换提示四语齐全、各不相同、默认走当前语言', () => {
    const langs: MainLang[] = ['zh', 'en', 'ja', 'ko']
    const texts = langs.map((l) => mainT(KEY, l))
    expect(new Set(texts).size).toBe(4)
    for (const s of texts) expect(s.length).toBeGreaterThan(0)
    expect(mainT(KEY, 'zh')).toContain('文本协议')
    expect(mainT(KEY, 'en')).toContain('text protocol')
    expect(mainT(KEY, 'ja')).toContain('テキストプロトコル')
    expect(mainT(KEY, 'ko')).toContain('텍스트 프로토콜')
  })

  it('未指定语言时用当前语言，不传 key 或未知 key 不返回空串', () => {
    setMainLang('en')
    expect(mainT(KEY)).toBe(mainT(KEY, 'en'))
    expect(mainT('no.such.key')).toBe('no.such.key')
    setMainLang('zh')
  })

  it('换机说明四语齐全、各不相同，且带模型名插值', () => {
    const langs: MainLang[] = ['zh', 'en', 'ja', 'ko']
    const texts = langs.map((l) => mainT(SWAP_KEY, l, { from: 'qwen3:8b', to: 'llama3:8b' }))
    expect(new Set(texts).size).toBe(4)
    for (const s of texts) {
      expect(s).toContain('qwen3:8b')
      expect(s).toContain('llama3:8b')
      expect(s).not.toContain('{from}')
      expect(s).not.toContain('{to}')
    }
    expect(mainT(SWAP_KEY, 'zh', { from: 'A', to: 'B' })).toContain('已换到 B')
    expect(mainT(SWAP_KEY, 'en', { from: 'A', to: 'B' })).toContain('switching to B')
  })

  it('省略语言时第二参数可直接给插值参数，走当前语言', () => {
    setMainLang('ja')
    const withVars = mainT(SWAP_KEY, { from: 'A', to: 'B' })
    expect(withVars).toBe(mainT(SWAP_KEY, 'ja', { from: 'A', to: 'B' }))
    expect(withVars).toContain('A')
    expect(withVars).toContain('B')
    setMainLang('zh')
  })

  it('插值缺值时保留占位符，不吞掉可排查信息', () => {
    const s = mainT(SWAP_KEY, 'en', { from: 'A' })
    expect(s).toContain('A')
    expect(s).toContain('{to}')
  })

  it('备用不可用日志四语齐全、且带 provider/model 插值', () => {
    const langs: MainLang[] = ['zh', 'en', 'ja', 'ko']
    const texts = langs.map((l) =>
      mainT(UNAVAILABLE_KEY, l, { provider: 'ollama', model: 'llama3:8b' })
    )
    expect(new Set(texts).size).toBe(4)
    for (const s of texts) {
      expect(s).toContain('ollama')
      expect(s).toContain('llama3:8b')
      expect(s).not.toContain('{provider}')
      expect(s).not.toContain('{model}')
    }
  })
})

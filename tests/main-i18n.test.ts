// 主进程文案通道：渲染端上报四语码 → 主进程自产文案（agent 文本协议切换提示）跟随语言。
// 纯模块测试，不依赖 electron。
import { describe, it, expect } from 'vitest'
import { normalizeMainLang, setMainLang, getMainLang, mainT, type MainLang } from '../src/main/i18n'

const KEY = 'agent.textProtocolSwitched'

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
})

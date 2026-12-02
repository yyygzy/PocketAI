// 非 React 模块（自包含导出 HTML 等）读取当前语言的桥。
//
// 刻意不放 index.tsx：导出链路在 node 单测里也要跑，不能把 JSX/React 模块图拖进去。
// Provider 每次渲染把当前值挂到这里；Provider 未挂载时回退 zh 字典（不是裸 key）。
import { zh } from './zh'

export type ActiveLang = 'zh' | 'en' | 'ja' | 'ko'

export interface ActiveI18n {
  lang: ActiveLang
  t: (key: string, params?: Record<string, string | number>) => string
}

let active: ActiveI18n | null = null

export function setActiveI18n(value: ActiveI18n | null): void {
  active = value
}

export function getActiveI18n(): ActiveI18n {
  if (active) return active
  const dict = zh as Record<string, string>
  return { lang: 'zh', t: (key) => dict[key] ?? key }
}

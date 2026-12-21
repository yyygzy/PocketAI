// 主进程文案通道：渲染端切换语言时经 MENU_SET_LANGUAGE 把四语码原样报上来，
// 主进程自己产出的用户可见文本（如 agent 切换文本协议模式时的 thought）据此本地化，
// 不再在主进程硬编码中文。
// 纯模块、不依赖 electron：engine 与 IPC handler 都能安全 import。
export type MainLang = 'zh' | 'en' | 'ja' | 'ko'

const DICTS: Record<MainLang, Record<string, string>> = {
  zh: {
    'agent.textProtocolSwitched': '（模型不支持原生工具调用，已切换文本协议模式，正在重试…）'
  },
  en: {
    'agent.textProtocolSwitched':
      '(Model does not support native tool calls. Switched to text protocol mode, retrying…)'
  },
  ja: {
    'agent.textProtocolSwitched':
      '（モデルはネイティブのツール呼び出しに対応していません。テキストプロトコルモードに切り替えて再試行中…）'
  },
  ko: {
    'agent.textProtocolSwitched':
      '（모델이 기본 도구 호출을 지원하지 않습니다. 텍스트 프로토콜 모드로 전환하여 재시도 중…）'
  }
}

let currentLang: MainLang = 'zh'

/** 归一化语言码：只认四语，非法/缺失回 zh（与渲染端兜底一致） */
export function normalizeMainLang(lang: unknown): MainLang {
  return lang === 'en' || lang === 'ja' || lang === 'ko' ? lang : 'zh'
}

/** 渲染端上报语言（MENU_SET_LANGUAGE）时同步过来 */
export function setMainLang(lang: unknown): MainLang {
  currentLang = normalizeMainLang(lang)
  return currentLang
}

export function getMainLang(): MainLang {
  return currentLang
}

/** 主进程取文案：未收录的 key 回 zh，再不济回 key 本身（绝不返回空串） */
export function mainT(key: string, lang: MainLang = currentLang): string {
  return DICTS[lang]?.[key] ?? DICTS.zh[key] ?? key
}

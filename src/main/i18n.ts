// 主进程文案通道：渲染端切换语言时经 MENU_SET_LANGUAGE 把四语码原样报上来，
// 主进程自己产出的用户可见文本（如 agent 切换文本协议模式时的 thought）据此本地化，
// 不再在主进程硬编码中文。
// 纯模块、不依赖 electron：engine 与 IPC handler 都能安全 import。
export type MainLang = 'zh' | 'en' | 'ja' | 'ko'

const DICTS: Record<MainLang, Record<string, string>> = {
  zh: {
    'agent.textProtocolSwitched': '（模型不支持原生工具调用，已切换文本协议模式，正在重试…）',
    'agent.fallbackSwapped': '（{from} 连续重试仍未答上来，已换到 {to} 再试一次）',
    'agent.fallbackUnavailable': '备用 {provider}/{model} 不可用（provider 不存在／已禁用／模型清单里没有），本轮不换'
  },
  en: {
    'agent.textProtocolSwitched':
      '(Model does not support native tool calls. Switched to text protocol mode, retrying…)',
    'agent.fallbackSwapped': '({from} still failed after retries, switching to {to} and trying once more)',
    'agent.fallbackUnavailable':
      'Fallback {provider}/{model} is unavailable (provider missing/disabled or model not enabled); not switching this turn'
  },
  ja: {
    'agent.textProtocolSwitched':
      '（モデルはネイティブのツール呼び出しに対応していません。テキストプロトコルモードに切り替えて再試行中…）',
    'agent.fallbackSwapped': '（{from} は再試行しても答えられなかったため、{to} に切り替えて再試行します）',
    'agent.fallbackUnavailable':
      '代替 {provider}/{model} は利用できません（provider が無い／無効／モデル一覧に無い）。今回は切り替えません'
  },
  ko: {
    'agent.textProtocolSwitched':
      '（모델이 기본 도구 호출을 지원하지 않습니다. 텍스트 프로토콜 모드로 전환하여 재시도 중…）',
    'agent.fallbackSwapped': '（{from} 재시도 후에도 응답하지 못해 {to}(으)로 전환하여 한 번 더 시도합니다）',
    'agent.fallbackUnavailable':
      '대체 {provider}/{model}을(를) 사용할 수 없습니다(provider 없음／비활성／모델 목록에 없음). 이번에는 전환하지 않습니다'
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

/**
 * 主进程取文案：未收录的 key 回 zh，再不济回 key 本身（绝不返回空串）。
 * 第二参数既可直接给语言码（mainT(key, 'en')），也可在省略语言时给插值参数
 * （mainT(key, { from, to })）；需要同时指定语言与插值时传第三个参数。
 * 插值占位符形如 {name}，缺失的值保留原样，便于排查漏传。
 */
export function mainT(
  key: string,
  langOrParams: MainLang | Record<string, string> = currentLang,
  params?: Record<string, string>
): string {
  const lang: MainLang = typeof langOrParams === 'string' ? langOrParams : currentLang
  const vars = typeof langOrParams === 'object' ? langOrParams : params
  const template = DICTS[lang]?.[key] ?? DICTS.zh[key] ?? key
  if (!vars) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => vars[name] ?? match)
}

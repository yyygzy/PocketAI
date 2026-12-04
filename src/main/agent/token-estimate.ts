// token 估算口径（项目统一，历史截断预算与静态开销探针都用它）。
//
// 从 engine.ts 拆出（U-07 第一步）：静态开销探针（tests/agent-static-token-probe.test.ts）
// 需要和引擎的历史窗口预算（planHistoryWindow 的 staticTokens）用**同一把尺子**，
// 而 engine 的 import 链太重。2026-12-04 按真机对照把中文系数从 1.0 收到 0.7
// （原口径对中文为主上下文高估约 43%：同一段 5364 → 真分词 3742），避免 8k 本地窗口
// 的历史/摘要预算系统性偏紧。其他字符仍按 ≈ 4 字符/token。
export const CJK_CHAR_RE = /[\u3000-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]/
/** 中文为主的上下文：实测约 0.7 token/字（原 1.0 高估 43%）。 */
export const CJK_TOKEN_RATIO = 0.7

/** 估算文本 token 数：CJK ≈ 0.7 token/字，其他 ≈ 4 字符/token（向上取整）。 */
export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    if (CJK_CHAR_RE.test(ch)) cjk++
    else other++
  }
  return Math.ceil(cjk * CJK_TOKEN_RATIO) + Math.ceil(other / 4)
}

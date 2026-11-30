// token 估算口径（项目统一，历史截断预算与静态开销探针都用它）。
//
// 从 engine.ts 拆出（U-07 第一步）：静态开销探针（tests/agent-static-token-probe.test.ts）
// 需要和引擎的历史窗口预算（planHistoryWindow 的 staticTokens）用**同一把尺子**，
// 而 engine 的 import 链太重。改这里的口径时，M14 那批真机实测数（estimateTokens
// 对中文为主的上下文高估约 15–20%）的结论要重新对账——台账见 docs/v4-iteration-ledger.md。
export const CJK_CHAR_RE = /[\u3000-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]/

/** 估算文本 token 数：CJK ≈ 1 token/字，其他 ≈ 4 字符/token（向上取整）。 */
export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    if (CJK_CHAR_RE.test(ch)) cjk++
    else other++
  }
  return cjk + Math.ceil(other / 4)
}

// 上下文管理 P2（界面接线·源码级闸门）：顶栏「压缩上下文 / 清空对话 / 已压缩徽标」
//
// 为什么用源码级：ChatView 顶栏按钮与 ChatModule 的处理函数是两块文件里的接线，
// 挂载 ChatView 需要整套 window.pocketai 流式桩（与 §319/§329 同待遇）。
// 判据只钉「接线形状」：按钮 testid 存在、ChatModule 真的把回调传下去、
// 三个回调分别调用对应 IPC、清空前必须走 confirm。
// @vitest-environment node
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'

const VIEW = fs.readFileSync(
  path.resolve(__dirname, '../src/renderer/src/modules/chat/ChatView.tsx'),
  'utf-8'
)
const MODULE = fs.readFileSync(
  path.resolve(__dirname, '../src/renderer/src/modules/chat/ChatModule.tsx'),
  'utf-8'
)
const BUBBLE = fs.readFileSync(
  path.resolve(__dirname, '../src/renderer/src/modules/chat/MessageBubble.tsx'),
  'utf-8'
)

/** 取 ChatModule 里某个 useCallback 处理函数的源码段（到下一个 useCallback 为止） */
function handlerBody(name: string): string {
  const start = MODULE.indexOf(`const ${name} = useCallback(`)
  expect(start, `找不到 ${name}（改名或搬走 ⇒ 闸门要看一眼）`).toBeGreaterThanOrEqual(0)
  // 从本行 useCallback( 之后开始找下一个，否则会命中自己这一行
  const selfCall = MODULE.indexOf('useCallback(', start)
  const next = MODULE.indexOf('useCallback(', selfCall + 'useCallback('.length)
  return MODULE.slice(start, next > start ? next : MODULE.length)
}

describe('上下文管理 P2 · 界面接线', () => {
  it('ChatView 顶栏有三颗控件（压缩 / 清空 / 已压缩徽标），只读子会话不挂', () => {
    expect(VIEW).toContain('data-testid="chat-compact-context"')
    expect(VIEW).toContain('data-testid="chat-clear-conversation"')
    expect(VIEW).toContain('data-testid="chat-uncompact"')
    expect(VIEW).toContain('!readonly && (onCompactContext || onClearConversation)')
    expect(VIEW).toContain("t('chat.compactHint')")
    expect(VIEW).toContain("t('chat.clearConversation')")
  })

  it('ChatModule 把三个回调与已压缩条数传给 ChatView', () => {
    expect(MODULE).toContain('onCompactContext={subSessionReadonly ? undefined : handleCompactContext}')
    expect(MODULE).toContain('onUncompactContext={subSessionReadonly ? undefined : handleUncompactContext}')
    expect(MODULE).toContain('onClearConversation={subSessionReadonly ? undefined : handleClearConversation}')
    expect(MODULE).toContain('compactedCount={currentConvRecord?.contextSummaryCoveredIds?.length ?? 0}')
  })

  it('压缩 / 取消压缩 / 清空各自调用对应 IPC，清空前必须确认', () => {
    const compact = handlerBody('handleCompactContext')
    expect(compact).toContain('window.pocketai.compactConversation(')
    expect(compact).toContain("t('chat.compactDone'")
    expect(compact).toContain("t('chat.compactNothing')")

    const uncompact = handlerBody('handleUncompactContext')
    expect(uncompact).toContain('window.pocketai.uncompactConversation(')
    expect(uncompact).toContain("t('chat.uncompactDone')")

    const clear = handlerBody('handleClearConversation')
    expect(clear).toContain('window.pocketai.clearConversationMessages(')
    const confirmIdx = clear.indexOf('await confirm(')
    const ipcIdx = clear.indexOf('window.pocketai.clearConversationMessages(')
    expect(confirmIdx, '清空对话必须先确认').toBeGreaterThanOrEqual(0)
    expect(ipcIdx).toBeGreaterThan(confirmIdx)
    expect(clear).toContain('setMessages([])')
    expect(clear).toContain('loadMessages(convId)')
  })

  it('P2 可观测与手动控制：清除旧工具结果按钮、上下文快照透传与构成展示', () => {
    expect(VIEW).toContain('data-testid="chat-clear-tool-results"')
    expect(VIEW).toContain("t('chat.clearToolResults')")
    expect(VIEW).toContain('contextSnapshot={msg.contextSnapshot ?? undefined}')
    expect(MODULE).toContain('onClearToolResults={subSessionReadonly ? undefined : handleClearOldToolResults}')
    const clearTools = handlerBody('handleClearOldToolResults')
    expect(clearTools).toContain('window.pocketai.clearOldToolResults(')
    expect(clearTools).toContain("t('chat.clearToolResultsDone'")
    expect(clearTools).toContain("t('chat.clearToolResultsNothing')")
    expect(clearTools).toContain('loadMessages(convId)')
    expect(BUBBLE).toContain('contextSnapshot?: ContextSnapshot')
    expect(BUBBLE).toContain("t('chat.contextBreakdown')")
    expect(BUBBLE).toContain("t('chat.contextCacheHit'")
    expect(BUBBLE).toContain("t('chat.contextTrimmed')")
    expect(BUBBLE).toContain("t('chat.contextTrimDetail'")
    expect(BUBBLE).toContain('droppedImages ?? 0')
    // P0-1 图片硬裁剪计数必须进入四语裁剪明细，避免只裁不报
    for (const lang of ['zh', 'en', 'ja', 'ko']) {
      const i18n = fs.readFileSync(
        path.resolve(__dirname, `../src/renderer/src/i18n/${lang}.ts`),
        'utf-8'
      )
      const line = i18n.split('\n').find((l) => l.includes("'chat.contextTrimDetail':"))
      expect(line, `${lang} 缺少 contextTrimDetail`).toBeTruthy()
      expect(line, `${lang} 裁剪明细缺少 {images} 占位`).toContain('{images}')
    }
  })
})

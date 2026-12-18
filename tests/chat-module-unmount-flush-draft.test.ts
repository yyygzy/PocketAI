// ChatModule 卸载补发草稿：切走页面时若只摘监听器、不 flush，防抖窗口内最后一次击键会丢。
// 全仓没有挂载 ChatModule 的用例（见 tests/chat-module-late-response-guard-309.test.ts 顶部说明），
// 因此这里沿仓库惯例做源码级闸门：定位注册了 beforeunload 的那个 useEffect 的 cleanup，
// 断言它调用了 flush()——且这个 flush 确实是清 timer + setConversationDraft 的落库函数，
// 防止「加个空函数调用」骗过判据。
// @vitest-environment node
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import ts from 'typescript'

const FILE = path.resolve(__dirname, '../src/renderer/src/modules/chat/ChatModule.tsx')

function walk(node: ts.Node, cb: (n: ts.Node) => void): void {
  cb(node)
  node.forEachChild((c) => walk(c, cb))
}

/** 顶层 `const flush = () => {...}`（或 function flush）的函数体 */
function flushBody(source: ts.SourceFile): ts.Node | undefined {
  let body: ts.Node | undefined
  walk(source, (n) => {
    if (body) return
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'flush') {
      const init = n.initializer
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) body = init.body
    }
    if (ts.isFunctionDeclaration(n) && n.name?.text === 'flush') body = n.body
  })
  return body
}

/** 调用名为 name 的函数，例如 flush() */
function callsName(node: ts.Node, name: string): boolean {
  let hit = false
  walk(node, (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) hit = true
  })
  return hit
}

/** `window.addEventListener('beforeunload', flush)` 所在的 useEffect 回调体 */
function unloadEffectBody(source: ts.SourceFile): ts.ArrowFunction | undefined {
  let found: ts.ArrowFunction | undefined
  walk(source, (n) => {
    if (found || !ts.isCallExpression(n)) return
    if (!ts.isIdentifier(n.expression) || n.expression.text !== 'useEffect') return
    const cb = n.arguments[0]
    if (!cb || !ts.isArrowFunction(cb)) return
    let hasBeforeUnload = false
    walk(cb, (inner) => {
      if (!ts.isCallExpression(inner)) return
      const callee = inner.expression
      if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'addEventListener') return
      const arg = inner.arguments[0]
      if (arg && ts.isStringLiteral(arg) && arg.text === 'beforeunload') hasBeforeUnload = true
    })
    if (hasBeforeUnload) found = cb
  })
  return found
}

describe('ChatModule 卸载补发草稿', () => {
  it('卸载 cleanup 调用了真正的落库 flush（清 timer + setConversationDraft）', () => {
    const source = ts.createSourceFile(FILE, fs.readFileSync(FILE, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

    const body = flushBody(source)
    expect(body, '找不到 flush 函数体').toBeDefined()
    // 证明这个 flush 是落库函数，不是空壳
    expect(callsName(body!, 'clearTimeout'), 'flush 没有清防抖 timer').toBe(true)
    let callsSave = false
    walk(body!, (n) => {
      if (!ts.isCallExpression(n)) return
      const callee = n.expression
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'setConversationDraft') callsSave = true
    })
    expect(callsSave, 'flush 没有调用 setConversationDraft 落库').toBe(true)

    const effect = unloadEffectBody(source)
    expect(effect, '找不到注册 beforeunload 的 useEffect').toBeDefined()
    // cleanup 是 useEffect 回调 return 的箭头函数
    let cleanup: ts.ArrowFunction | undefined
    walk(effect!.body, (n) => {
      if (cleanup) return
      if (ts.isReturnStatement(n) && n.expression && ts.isArrowFunction(n.expression)) cleanup = n.expression
    })
    expect(cleanup, 'useEffect 没有返回 cleanup').toBeDefined()
    // 反向对照：删掉 cleanup 里的 flush() 这条用例会红
    expect(callsName(cleanup!, 'flush'), '卸载 cleanup 没有调用 flush()，切走页面的草稿会丢').toBe(true)
  })
})

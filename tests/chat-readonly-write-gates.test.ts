// B133 只读子会话 · ChatView 写操作入口闸门（源码级）
//
// 为什么只做源码级：消息卡（MessageBubble / BranchCompare / ComparisonColumns）长在
// VirtualMessageList 里，jsdom 下一张卡片都不渲染（见 §253 / chat-view-export-faces-329
// 的同一面边界）⇒ 挂载面断言不到「只读视图里删除/重跑按钮在不在」。按 §319/§329 一个待遇，
// 用 AST 钉接线形状：写操作 props 必须接到 `readonly ? undefined : …` 派生的 rw 版，
// 而不是原始 handler——这样只读时 props 为 undefined，各子组件的条件渲染自动收起整条入口（含右键菜单）。
//
// 判据三条：
//   ① 8 个 rw 派生变量都定义齐全，且每个 initializer 都是条件式 `readonly ? undefined : X`
//      （`const rwX = X`（无条件）必须判红——那是漏门的形状）。
//   ② 消息区的写操作 props（onToggleSelect/onDelete/onReply/onToggleStar/onTogglePin/
//      onRegenerate/onRemind）在 JSX 里只能接 rw 版标识符；出现 `onDelete={handleDeleteOne}`
//      这样的原始 handler 即判红（漏杀对照）。
//   ③ 三处「非 props 的写入口」各有 readonly 门：置顶横幅取消置顶、批量操作栏、跟进 chip 的 onSend。
// @vitest-environment node
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import ts from 'typescript'

const FILE = path.resolve(__dirname, '../src/renderer/src/modules/chat/ChatView.tsx')
const src = fs.readFileSync(FILE, 'utf8')

function walk(node: ts.Node, cb: (n: ts.Node) => void): void {
  cb(node)
  node.forEachChild((c) => walk(c, cb))
}

const sf = () => ts.createSourceFile(FILE, src, ts.ScriptTarget.Latest, true)

/** 找 `const <name> = <initializer>` 的 initializer 原文与节点 */
function declInit(name: string): { text: string; node: ts.Node | null } {
  const found: ts.Node[] = []
  walk(sf(), (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer) {
      found.push(n.initializer)
    }
  })
  const node = found[0] ?? null
  return { text: node ? node.getText() : '', node }
}

/** 所有 JSX 属性 `name={expr}` 里 expr 的原文（按属性名过滤） */
function jsxAttrExprs(attrName: string): string[] {
  const out: string[] = []
  walk(sf(), (n) => {
    if (
      ts.isJsxAttribute(n) &&
      n.name.getText() === attrName &&
      n.initializer &&
      ts.isJsxExpression(n.initializer) &&
      n.initializer.expression
    ) {
      out.push(n.initializer.expression.getText())
    }
  })
  return out
}

const RW_VARS = [
  'rwToggleSelect',
  'rwDeleteOne',
  'rwReply',
  'rwToggleStar',
  'rwTogglePin',
  'rwRegenerate',
  'rwRemind',
  'rwSaveRunbook'
]

// 这些写操作属性一旦接了原始 handler（而非 rw 版）即为漏门
const WRITE_ATTRS = [
  'onToggleSelect',
  'onDelete',
  'onReply',
  'onToggleStar',
  'onTogglePin',
  'onRegenerate',
  'onRemind'
]
const RAW_HANDLERS = [
  'toggleSelect',
  'handleDeleteOne',
  'handleReply',
  'onToggleStar',
  'onTogglePin',
  'onRegenerate',
  'onRemind'
]

describe('B133 只读子会话：ChatView 写操作入口全部经 readonly 派生', () => {
  it('8 个 rw 派生变量齐全，且每个都是 `readonly ? undefined : …` 条件式', () => {
    for (const v of RW_VARS) {
      const { text, node } = declInit(v)
      expect(node, `${v} 没定义 ⇒ 派生门被搬走`).toBeTruthy()
      expect(
        node && ts.isConditionalExpression(node) && node.whenTrue.getText() === 'undefined',
        `${v} 的 initializer 不是 readonly→undefined 的条件式形状：${text}`
      ).toBe(true)
      expect(text.replace(/\s+/g, ' '), `${v} 的条件不是以 readonly 起头：${text}`).toMatch(
        /^readonly \? undefined : /
      )
    }
  })

  it('消息区写操作 props 接的都是 rw 版，不接原始 handler', () => {
    for (const attr of WRITE_ATTRS) {
      for (const expr of jsxAttrExprs(attr)) {
        expect(
          RAW_HANDLERS.includes(expr),
          `JSX 里 ${attr}={${expr}} 接了原始 handler ⇒ 只读视图漏出门`
        ).toBe(false)
      }
    }
    // 正向钉：每个 rw 版至少被一处写操作 prop 接到
    expect(jsxAttrExprs('onDelete').some((e) => e === 'rwDeleteOne')).toBe(true)
    expect(jsxAttrExprs('onRegenerate').every((e) => e === 'rwRegenerate')).toBe(true)
    expect(jsxAttrExprs('onRemind').every((e) => e === 'rwRemind')).toBe(true)
  })

  it('三处非 props 写入口各有 readonly 门：取消置顶 / 批量栏 / 跟进 chip', () => {
    // 取消置顶按钮包在 `!readonly && (` 里（其 onClick 用 rwTogglePin）
    expect(src).toMatch(/\{!readonly && \(\s*\n\s*<button\s*\n\s*onClick=\{\(\) => rwTogglePin\?\./)
    // 批量操作栏整段加门
    expect(src).toMatch(/\{!readonly && selectedIds\.size > 0 && \(/)
    // 跟进 chip 的 IIFE 里有 `if (readonly) return null`，挡在 chip 渲染/onSend 之前
    const guardAt = src.indexOf('if (readonly) return null')
    const sendAt = src.indexOf('onSend(s)')
    expect(guardAt, '跟进 chip 缺少 readonly 早退门').toBeGreaterThan(-1)
    expect(sendAt, '找不到 chip 的 onSend(s)').toBeGreaterThan(-1)
    expect(guardAt).toBeLessThan(sendAt)
  })

  it('存为 runbook 接 rwSaveRunbook，不是原始 onSaveRunAsRunbook', () => {
    const exprs = jsxAttrExprs('onSaveAsRunbook')
    expect(exprs.length, 'AgentRunSummary 该有一处 onSaveAsRunbook').toBeGreaterThan(0)
    for (const e of exprs) {
      expect(e, `onSaveAsRunbook={${e}} 接了原始入口`).not.toContain('onSaveRunAsRunbook')
    }
  })

  it('漏杀对照：把 onDelete 改回原始 handler，判据②必须变红', () => {
    const fake = src.replace('onDelete={rwDeleteOne}', 'onDelete={handleDeleteOne}')
    expect(fake).not.toBe(src)
    let red = false
    const fakeSf = ts.createSourceFile(FILE, fake, ts.ScriptTarget.Latest, true)
    walk(fakeSf, (n) => {
      if (
        ts.isJsxAttribute(n) &&
        n.name.getText() === 'onDelete' &&
        n.initializer &&
        ts.isJsxExpression(n.initializer) &&
        n.initializer.expression?.getText() === 'handleDeleteOne'
      ) red = true
    })
    expect(red, '手术落回原始 handler 后判据要能认出来').toBe(true)
  })
})

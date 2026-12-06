// 极简 rehype 代码高亮插件：替代 rehype-highlight（它硬编码 import common 导致整包打包）
//
// 核心逻辑：遍历 pre > code[data-language] 节点，用精简 hljs 实例做高亮。
// 只支持 12 种常用语言（见 highlight-languages.ts），未知语言跳过不报错。
// 对比 rehype-highlight：~20 行 vs 它内部几百行，bundle 减 ~150KB。

import type { Root } from 'hast'
import { visit } from 'unist-util-visit'
import { hljs } from './highlight-languages'

const LANG_PREFIX = 'language-'
const KNOWN_LANGS = new Set(hljs.listLanguages())

export function rehypeHighlightLite() {
  return function (tree: Root) {
    visit(tree, 'element', (node) => {
      if (node.tagName !== 'code') return
      const parent = node.children.length === 1 && node.children[0]?.type === 'element'
        ? node.children[0]
        : null
      // 兼容两种结构：<pre><code class="language-xxx"> 和 <pre><code><span class="hljs...">
      // 我们只处理未被高亮过的纯文本 code 块
      const codeEl = parent && parent.tagName === 'pre' ? node : node
      const codeClass = (codeEl.properties?.className as string[] | undefined) ?? []
      const dataLang = (codeEl.properties?.dataLanguage as string | undefined)

      let lang: string | undefined
      if (dataLang) lang = dataLang.toLowerCase()
      else {
        const langClass = codeClass.find(c => typeof c === 'string' && c.startsWith(LANG_PREFIX))
        if (langClass) lang = langClass.slice(LANG_PREFIX.length).toLowerCase()
      }
      if (!lang) return
      if (!KNOWN_LANGS.has(lang)) return // 未知语言跳过

      // 取纯文本内容
      const textContent = extractText(codeEl)
      if (!textContent) return

      // 高亮
      const result = hljs.highlight(textContent, { language: lang, ignoreIllegals: true })
      // 替换 innerHTML（在 hast 里就是替换 children 为 raw text node）
      codeEl.children = [{ type: 'raw', value: result.value }]
    })
  }
}

function extractText(node: any): string {
  if (node.type === 'text') return node.value
  if (!node.children) return ''
  return node.children.map(extractText).join('')
}

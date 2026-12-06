// highlight.js 按需语言集：只注册 PocketAI 实际用到的 12 种，减少 renderer bundle ~150KB
//
// 对比：highlight.js/lib/common 打包 193 种语言（~200KB）；
// 这里只手动 import 12 种用户高频触发的，bundle 约 ~50KB。
// 未注册的语言会被 rehype-highlight 跳过（不报错、不渲染高亮），与 detect:false 配合。

import hljs from 'highlight.js/lib/core'
import typescript from 'highlight.js/lib/languages/typescript'
import javascript from 'highlight.js/lib/languages/javascript'
import python from 'highlight.js/lib/languages/python'
import json from 'highlight.js/lib/languages/json'
import xml from 'highlight.js/lib/languages/xml' // 覆盖 html
import css from 'highlight.js/lib/languages/css'
import sql from 'highlight.js/lib/languages/sql'
import shell from 'highlight.js/lib/languages/shell' // 覆盖 bash/sh
import yaml from 'highlight.js/lib/languages/yaml'
import markdown from 'highlight.js/lib/languages/markdown'
import java from 'highlight.js/lib/languages/java'
import csharp from 'highlight.js/lib/languages/csharp'
import go from 'highlight.js/lib/languages/go'

hljs.registerLanguage('typescript', typescript)
hljs.registerLanguage('ts', typescript) // 别名
hljs.registerLanguage('tsx', typescript) // tsx 用 typescript 高亮

hljs.registerLanguage('javascript', javascript)
hljs.registerLanguage('js', javascript)
hljs.registerLanguage('jsx', javascript)

hljs.registerLanguage('python', python)
hljs.registerLanguage('py', python)

hljs.registerLanguage('json', json)

hljs.registerLanguage('xml', xml)
hljs.registerLanguage('html', xml)
hljs.registerLanguage('vue', xml)
// xml 能吃掉大部分带尖括号的模板语言

hljs.registerLanguage('css', css)

hljs.registerLanguage('sql', sql)
hljs.registerLanguage('bash', shell)
hljs.registerLanguage('sh', shell)
hljs.registerLanguage('shell', shell)
hljs.registerLanguage('powershell', shell) // PowerShell 走 shell 近似

hljs.registerLanguage('yaml', yaml)
hljs.registerLanguage('yml', yaml)

hljs.registerLanguage('markdown', markdown)
hljs.registerLanguage('md', markdown)

hljs.registerLanguage('java', java)
hljs.registerLanguage('csharp', csharp)
hljs.registerLanguage('cs', csharp)
hljs.registerLanguage('go', go)
hljs.registerLanguage('golang', go)

export { hljs }

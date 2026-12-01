// @vitest-environment node
// onnxruntime-web（transformers.js 的 WASM/浏览器后端，约 138MB）是打包死重：
// 全仓唯一 @huggingface/transformers import 在主进程 local-embedding.ts，
// Node 入口（transformers.node.cjs/mjs）运行时只 require onnxruntime-common/onnxruntime-node，
// 对 onnxruntime-web 的引用仅为注释与 CDN wasm 路径模板；
// 实证：临时隐藏该包后按 app 同款配置（q8 + cls + normalize）真实推理正常。
// 本测试钉住「打包清单必须排除 onnxruntime-web」，防止依赖升级或配置回滚把它带回包里。
// 反向参照：tests/packaging-typescript.test.ts（typescript 是运行时依赖，必须保留）。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(__dirname, '..')
const EXCLUDE_RULE = '!**/node_modules/onnxruntime-web/**'

describe('打包清单必须排除 onnxruntime-web 死重', () => {
  it('package.json build.files 含排除规则，且未波及 onnxruntime-node', () => {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      build?: { files?: unknown[] }
    }
    const files = (pkg.build?.files ?? []).map(String)
    expect(files).toContain(EXCLUDE_RULE)
    // 引擎本体必须保留：内置 embedding 的 Node 后端
    expect(files.some((f) => f.includes('onnxruntime-node'))).toBe(false)
  })

  it('electron-builder.linux.yml 同步排除 onnxruntime-web', () => {
    const yml = readFileSync(path.join(root, 'electron-builder.linux.yml'), 'utf8')
    expect(yml).toContain(EXCLUDE_RULE)
    expect(yml).not.toMatch(/!\*\*\/node_modules\/onnxruntime-node/)
  })
})

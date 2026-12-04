#!/usr/bin/env node
// U-12② B 档验收入口：真 Ollama embedding + 真库检索，默认不跑，避免无 Ollama 的 CI 假绿。
//
// 用法：
//   U12_EVAL_KB_ID=<已全量重嵌的知识库 id> \
//   U12_EVAL_DATA_DIR=<应用 data 目录，含 app.db> \
//   U12_EVAL_OLLAMA=1 \
//   node scripts/u12-embedding-eval.mjs
//
// 可选：U12_EVAL_MODEL=bge-m3（默认）、U12_EVAL_MIN_RECALL=0.9、U12_EVAL_MIN_MRR=0.85。
// 卷子固定在 tests/fixtures/kb-eval-u12-embedding.json，期望文档 id 也固定在卷子里：
// u12-refund / u12-invoice / u12-shipping / u12-account / u12-warranty。
import { spawnSync } from 'node:child_process'

const required = ['U12_EVAL_KB_ID', 'U12_EVAL_DATA_DIR']
const missing = required.filter((k) => !process.env[k])
if (missing.length > 0) {
  console.error(`缺少环境变量：${missing.join(', ')}`)
  console.error('示例：U12_EVAL_KB_ID=kb-xxx U12_EVAL_DATA_DIR=/path/to/data U12_EVAL_OLLAMA=1 node scripts/u12-embedding-eval.mjs')
  process.exit(2)
}
if (process.env.U12_EVAL_OLLAMA !== '1') {
  console.error('B 档验收必须显式设置 U12_EVAL_OLLAMA=1，禁止在无 Ollama 的环境假绿。')
  process.exit(2)
}

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'
const r = spawnSync(npx, ['vitest', 'run', 'tests/u12-embedding-acceptance.test.ts'], {
  stdio: 'inherit',
  env: process.env
})
process.exit(r.status ?? 1)

#!/usr/bin/env node
// CI post-build 校验: latest.yml / latest-mac.yml / latest-linux.yml 的 version
// 必须与 package.json version 一致；files[] 中每个资产的 sha512 / size 必须与本地产物一致。
// 只比 version 会放过「yml 是旧批次、资产是新手构建」的错配，故 U-05 补上哈希/大小核对。
// 用法: node scripts/check-update-yml.cjs [distDir]
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const distDir = path.resolve(process.argv[2] || 'dist')

function field(content, name) {
  const m = content.match(new RegExp(`^${name}:\\s*['"]?([^'\\"\\r\\n]+)['"]?`, 'm'))
  return m ? m[1].trim() : ''
}

function fileEntries(content) {
  const out = []
  const re = /-\s*url:\s*['"]?([^'"\s]+)['"]?\s*\r?\n\s*sha512:\s*['"]?([^'"\s]+)['"]?\s*\r?\n\s*size:\s*(\d+)/g
  let m
  while ((m = re.exec(content)) !== null) {
    out.push({ url: m[1], sha512: m[2], size: Number(m[3]) })
  }
  return out
}

async function sha512File(p) {
  const hash = crypto.createHash('sha512')
  for await (const chunk of fs.createReadStream(p)) hash.update(chunk)
  return hash.digest('base64')
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf-8'))
  const expectedVersion = pkg.version
  console.log(`[check-update-yml] package.json version: ${expectedVersion}`)

  // electron-builder 中英双语 + 各平台
  const CANDIDATES = [
    'latest.yml',       // Windows
    'latest-mac.yml',   // macOS
    'latest-linux.yml', // Linux
    '最新.yml'          // CI 中文 locale 可能生成
  ]

  let errors = 0
  for (const name of CANDIDATES) {
    const p = path.join(distDir, name)
    if (!fs.existsSync(p)) {
      console.log(`  ${name}: SKIP (not found)`)
      continue
    }
    const content = fs.readFileSync(p, 'utf-8')
    const actual = field(content, 'version')
    if (!actual) {
      console.log(`  ${name}: FAIL (无法解析 version 字段)`)
      errors++
      continue
    }
    if (actual !== expectedVersion) {
      console.log(`  ${name}: FAIL (yml=${actual}, expected=${expectedVersion})`)
      errors++
      continue
    }
    const entries = fileEntries(content)
    if (entries.length === 0) {
      console.log(`  ${name}: FAIL (无法解析 files[] 的 url/sha512/size)`)
      errors++
      continue
    }
    let ok = true
    for (const entry of entries) {
      const asset = path.join(distDir, entry.url)
      if (!fs.existsSync(asset)) {
        console.log(`  ${name}: FAIL (资产缺失 ${entry.url})`)
        ok = false
        continue
      }
      const st = fs.statSync(asset)
      if (st.size !== entry.size) {
        console.log(`  ${name}: FAIL (${entry.url} size 不符: yml=${entry.size}, actual=${st.size})`)
        ok = false
      }
      const sha = await sha512File(asset)
      if (sha !== entry.sha512) {
        console.log(`  ${name}: FAIL (${entry.url} sha512 不符)`)
        ok = false
      }
    }
    const topPath = field(content, 'path')
    if (!entries.some((e) => e.url === topPath)) {
      console.log(`  ${name}: FAIL (path=${topPath} 不在 files[] 中)`)
      ok = false
    }
    if (ok) console.log(`  ${name}: OK (${actual}, ${entries.length} 个资产 sha512/size 一致)`)
    if (!ok) errors++
  }

  // builder-debug.yml 是构建元数据、最新.yml 是 CI 中文 locale 产物，Release job 应排除
  for (const name of ['builder-debug.yml', '最新.yml']) {
    if (fs.existsSync(path.join(distDir, name))) {
      if (name === '最新.yml') {
        console.log(`  ${name}: WARN (CI 中文 locale 生成, Release job 应排除)`)
      }
    }
  }

  if (errors > 0) {
    console.error(`\n❌ ${errors} 个更新清单未通过校验（version / sha512 / size / 资产缺失）`)
    process.exit(1)
  }
  console.log('\n✅ 所有 yml 的 version 与资产 sha512/size 校验通过')
}

main().catch((e) => {
  console.error(`[check-update-yml] 异常: ${e && e.message ? e.message : String(e)}`)
  process.exit(1)
})

#!/usr/bin/env node
/**
 * PocketAI 节点清单校验 / 改动影响分析（零依赖）。
 *
 * 用法：
 *   node scripts/check-node-inventory.mjs            校验 docs/node-inventory.json
 *   node scripts/check-node-inventory.mjs --list     列出全部节点
 *   node scripts/check-node-inventory.mjs --affected [files...]
 *                                                    按改动文件列出受影响节点（不带 files 时读取 git 状态）
 *   node scripts/check-node-inventory.mjs --affected --json
 *   node scripts/check-node-inventory.mjs --help
 *
 * 维护流程（给 agent）：
 *   1. 改完代码运行 npm run nodes:affected（或 node scripts/check-node-inventory.mjs --affected）。
 *   2. 对照受影响节点更新 docs/node-inventory.json：entry/ownedPaths/ipc/inputs/outputs/
 *      dependsOn/externalDeps/tests/docs/status/updatedAt。
 *   3. 新增 handler、main 模块、preload API、renderer 模块、shared 文件时，必须登记到某个节点，
 *      否则 npm run nodes:check 的覆盖检查会失败。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const INVENTORY_PATH = path.join(ROOT, 'docs', 'node-inventory.json')
const IPC_SOURCE = path.join(ROOT, 'src', 'shared', 'types.ts')

const LAYERS = ['main', 'preload', 'renderer', 'shared', 'tooling']
const KINDS = ['entry', 'ipc', 'service', 'domain', 'ui', 'bridge', 'schema', 'types', 'tooling', 'module']
const STATUSES = ['active', 'beta', 'deprecated', 'planned']
const IO_KINDS = ['ipc', 'event', 'file', 'db', 'network', 'ui', 'process', 'tool', 'config', 'stream', 'timer', 'os', 'prompt']
const EXT_KINDS = ['env', 'binary', 'network', 'os', 'native', 'data']

function norm(p) {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel))
}

function isDir(rel) {
  try {
    return fs.statSync(path.join(ROOT, rel)).isDirectory()
  } catch {
    return false
  }
}

function isFile(rel) {
  try {
    return fs.statSync(path.join(ROOT, rel)).isFile()
  } catch {
    return false
  }
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
  return new RegExp(`^${escaped}$`)
}

function parseIpcKeys() {
  const src = fs.readFileSync(IPC_SOURCE, 'utf8')
  const start = src.indexOf('export const IPC = {')
  if (start < 0) throw new Error('未找到 export const IPC = {')
  const end = src.indexOf('} as const', start)
  if (end < 0) throw new Error('未找到 IPC 对象结尾 } as const')
  const block = src.slice(start, end)
  const keys = new Map()
  for (const m of block.matchAll(/^\s*([A-Z0-9_]+)\s*:\s*'([^']+)'/gm)) {
    keys.set(m[1], m[2])
  }
  if (keys.size === 0) throw new Error('IPC 枚举解析结果为空')
  return keys
}

function walkFiles(relDir, out = []) {
  const abs = path.join(ROOT, relDir)
  if (!fs.existsSync(abs)) return out
  for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = `${relDir.replace(/\/$/, '')}/${ent.name}`
    if (ent.isDirectory()) walkFiles(rel, out)
    else out.push(rel)
  }
  return out
}

function collectEnvNames() {
  const names = new Set()
  const roots = ['src/main', 'src/preload', 'src/renderer/src', 'scripts']
  const files = []
  for (const r of roots) {
    if (!exists(r)) continue
    if (isDir(r)) files.push(...walkFiles(r))
    else files.push(r)
  }
  for (const f of files) {
    if (!/\.(ts|tsx|js|mjs|cjs)$/.test(f)) continue
    const s = fs.readFileSync(path.join(ROOT, f), 'utf8')
    for (const m of s.matchAll(/process\.env\.([A-Z0-9_]+)/g)) names.add(m[1])
    for (const m of s.matchAll(/process\.env\[\s*['"]([A-Z0-9_]+)['"]\s*\]/g)) names.add(m[1])
  }
  return names
}

function nodeSourceFiles(node) {
  const files = new Set()
  for (const e of node.entry || []) {
    const f = norm(e.file)
    if (isFile(f)) files.add(f)
  }
  for (const raw of node.ownedPaths || []) {
    const p = norm(raw)
    if (p.endsWith('/')) {
      if (isDir(p)) {
        for (const f of walkFiles(p)) {
          if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(f)) files.add(f)
        }
      }
    } else if (isFile(p) && /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(p)) {
      files.add(p)
    }
  }
  return [...files]
}

function nodeCovers(node, file) {
  const f = norm(file)
  for (const e of node.entry || []) {
    if (norm(e.file) === f) return true
  }
  for (const raw of node.ownedPaths || []) {
    const p = norm(raw)
    if (p.endsWith('/')) {
      if (f.startsWith(p)) return true
    } else if (f === p) {
      return true
    }
  }
  return false
}

function nodeOwnsInside(node, dirPrefix) {
  const prefix = norm(dirPrefix)
  for (const e of node.entry || []) {
    if (norm(e.file).startsWith(prefix)) return true
  }
  for (const raw of node.ownedPaths || []) {
    if (norm(raw).startsWith(prefix)) return true
  }
  return false
}

function validate(manifest) {
  const errors = []
  const warnings = []
  const err = (msg) => errors.push(msg)

  if (manifest.schemaVersion !== 1) err(`schemaVersion 必须为 1，实际为 ${JSON.stringify(manifest.schemaVersion)}`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(manifest.updatedAt || ''))) {
    err(`updatedAt 必须是 YYYY-MM-DD，实际为 ${JSON.stringify(manifest.updatedAt)}`)
  }
  if (!manifest.project || !manifest.project.name || !manifest.project.root) err('project.name / project.root 必填')
  if (!Array.isArray(manifest.conventions)) err('conventions 必须是字符串数组')
  if (!manifest.coverage || !Array.isArray(manifest.coverage.required)) err('coverage.required 必须是数组')
  if (!Array.isArray(manifest.nodes) || manifest.nodes.length === 0) {
    err('nodes 必须是非空数组')
    return { errors, warnings }
  }

  let ipcKeys
  try {
    ipcKeys = parseIpcKeys()
  } catch (e) {
    err(`解析 IPC 枚举失败：${e.message}`)
    ipcKeys = new Map()
  }
  const envNames = collectEnvNames()
  const ids = new Set()
  const nodeById = new Map()

  for (const node of manifest.nodes) {
    const id = node.id || '(missing id)'
    if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(String(node.id || ''))) {
      err(`[${id}] id 不符合格式 layer.domain（小写字母/数字/连字符/点）`)
    }
    if (ids.has(node.id)) err(`[${id}] id 重复`)
    ids.add(node.id)
    nodeById.set(node.id, node)

    for (const key of ['name', 'summary']) {
      if (typeof node[key] !== 'string' || !node[key].trim()) err(`[${id}] ${key} 必填且非空`)
    }
    if (!LAYERS.includes(node.layer)) err(`[${id}] layer 非法：${node.layer}`)
    if (!KINDS.includes(node.kind)) err(`[${id}] kind 非法：${node.kind}`)
    if (!STATUSES.includes(node.status)) err(`[${id}] status 非法：${node.status}`)
    if (node.status !== 'active' && !(typeof node.statusNote === 'string' && node.statusNote.trim())) {
      err(`[${id}] status=${node.status} 时必须填写 statusNote`)
    }

    if (!Array.isArray(node.entry) || node.entry.length === 0) {
      err(`[${id}] entry 至少包含一个入口`)
    } else {
      for (const e of node.entry) {
        const f = norm(e.file || '')
        if (!f) {
          err(`[${id}] entry.file 为空`)
          continue
        }
        if (!isFile(f)) {
          err(`[${id}] 入口文件不存在：${f}`)
          continue
        }
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8')
        for (const sym of e.symbols || []) {
          const re = new RegExp(`(?<![A-Za-z0-9_$])${sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_$])`)
          if (!re.test(src)) err(`[${id}] 入口 ${f} 中找不到符号：${sym}`)
        }
      }
    }

    if (!Array.isArray(node.ownedPaths) || node.ownedPaths.length === 0) {
      err(`[${id}] ownedPaths 至少包含一项`)
    } else {
      for (const raw of node.ownedPaths) {
        const p = norm(raw)
        if (!p || p.startsWith('/') || p.includes('..')) {
          err(`[${id}] ownedPaths 非法路径：${raw}`)
          continue
        }
        if (!exists(p)) {
          err(`[${id}] ownedPaths 不存在：${p}`)
          continue
        }
        const dir = isDir(p)
        if (p.endsWith('/') && !dir) err(`[${id}] ownedPaths 以 / 结尾但不是目录：${p}`)
        if (!p.endsWith('/') && dir) err(`[${id}] ownedPaths 是目录但未以 / 结尾：${p}`)
      }
    }

    for (const field of ['inputs', 'outputs']) {
      if (!Array.isArray(node[field]) || node[field].length === 0) {
        err(`[${id}] ${field} 至少包含一项`)
        continue
      }
      for (const io of node[field]) {
        if (!io.name || !io.detail) err(`[${id}] ${field} 条目缺少 name/detail`)
        if (!IO_KINDS.includes(io.kind)) err(`[${id}] ${field} kind 非法：${io.kind}`)
      }
    }

    if (!Array.isArray(node.dependsOn)) {
      err(`[${id}] dependsOn 必须是数组`)
    } else {
      if (new Set(node.dependsOn).size !== node.dependsOn.length) err(`[${id}] dependsOn 存在重复项`)
      for (const dep of node.dependsOn) {
        if (dep === node.id) err(`[${id}] dependsOn 不能依赖自身`)
        else if (!ids.has(dep) && !manifest.nodes.some((n) => n.id === dep)) {
          err(`[${id}] dependsOn 引用了不存在的节点：${dep}`)
        }
      }
    }

    if (!Array.isArray(node.externalDeps)) {
      err(`[${id}] externalDeps 必须是数组`)
    } else {
      for (const d of node.externalDeps) {
        if (!EXT_KINDS.includes(d.kind)) err(`[${id}] externalDeps kind 非法：${d.kind}`)
        if (!d.name || !d.detail) err(`[${id}] externalDeps 条目缺少 name/detail`)
        if (typeof d.required !== 'boolean') err(`[${id}] externalDeps.required 必须是布尔值`)
        if (d.kind === 'env' && d.name && !envNames.has(d.name)) {
          err(`[${id}] externalDeps 环境变量 ${d.name} 未在源码/脚本中发现`)
        }
      }
    }

    if (!Array.isArray(node.tests)) {
      err(`[${id}] tests 必须是数组`)
    } else {
      for (const t of node.tests) {
        if (!isFile(norm(t))) err(`[${id}] 测试文件不存在：${t}`)
      }
    }
    if (!Array.isArray(node.docs)) {
      err(`[${id}] docs 必须是数组`)
    } else {
      for (const d of node.docs) {
        if (!isFile(norm(d))) err(`[${id}] 文档不存在：${d}`)
      }
    }

    if (node.ipc) {
      const srcFiles = nodeSourceFiles(node)
      const corpus = srcFiles.map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n')
      for (const h of node.ipc.handlers || []) {
        const re = new RegExp(`export\\s+(?:async\\s+)?function\\s+${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
        if (!re.test(corpus)) err(`[${id}] ipc.handlers 未在节点源码中找到导出函数：${h}`)
      }
      for (const p of node.ipc.prefixes || []) {
        const keys = [...ipcKeys.keys()].filter((k) => k.startsWith(p))
        if (keys.length === 0) {
          err(`[${id}] ipc.prefixes=${p} 在 IPC 枚举中没有任何通道`)
          continue
        }
        if (!keys.some((k) => new RegExp(`\\bIPC\\.${k}\\b`).test(corpus))) {
          err(`[${id}] ipc.prefixes=${p} 在节点源码中未被使用（可能前缀写错或 handler 未接线）`)
        }
      }
      for (const c of node.ipc.channels || []) {
        if (!ipcKeys.has(c)) {
          err(`[${id}] ipc.channels 引用了 IPC 枚举中不存在的键：${c}`)
        } else if (!new RegExp(`\\bIPC\\.${c}\\b`).test(corpus)) {
          err(`[${id}] ipc.channels=${c} 未在节点源码中被引用`)
        }
      }
    }

    if (node.apiModules) {
      if (!Array.isArray(node.apiModules)) err(`[${id}] apiModules 必须是数组`)
      else if (new Set(node.apiModules).size !== node.apiModules.length) err(`[${id}] apiModules 存在重复项`)
    }
  }

  // 依赖环仅提示，不阻断（运行时模块间可能存在合理双向调用）
  const visiting = new Set()
  const visited = new Set()
  const cycleWarn = (id, trail) => {
    if (visiting.has(id)) {
      const idx = trail.indexOf(id)
      warnings.push(`dependsOn 存在循环依赖：${trail.slice(idx).concat(id).join(' -> ')}`)
      return
    }
    if (visited.has(id)) return
    const n = nodeById.get(id)
    if (!n) return
    visiting.add(id)
    for (const dep of n.dependsOn || []) cycleWarn(dep, trail.concat(id))
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of nodeById.keys()) cycleWarn(id, [])

  // 覆盖检查
  if (manifest.coverage && Array.isArray(manifest.coverage.required)) {
    for (const rule of manifest.coverage.required) {
      const rid = rule.id || '(rule)'
      if (!rule.id || !rule.root || !rule.pattern || !['file', 'dir'].includes(rule.type)) {
        err(`[coverage:${rid}] 规则缺少 id/root/type/pattern 或 type 非法`)
        continue
      }
      if (!isDir(rule.root)) {
        err(`[coverage:${rid}] root 目录不存在：${rule.root}`)
        continue
      }
      const re = globToRegExp(rule.pattern)
      const excludes = new Set(rule.exclude || [])
      const names = fs.readdirSync(path.join(ROOT, rule.root), { withFileTypes: true })
      const targets = []
      for (const ent of names) {
        if (rule.type === 'file' && !ent.isFile()) continue
        if (rule.type === 'dir' && !ent.isDirectory()) continue
        if (!re.test(ent.name) || excludes.has(ent.name)) continue
        targets.push(rule.type === 'dir' ? `${norm(rule.root).replace(/\/$/, '')}/${ent.name}/` : `${norm(rule.root).replace(/\/$/, '')}/${ent.name}`)
      }
      for (const t of targets) {
        const owner = manifest.nodes.find((n) =>
          rule.type === 'dir' ? nodeOwnsInside(n, t) : nodeCovers(n, t)
        )
        if (!owner) err(`[coverage:${rid}] 未被任何节点登记：${t}`)
      }
    }
  }

  const exact = manifest.coverage && manifest.coverage.exactApiModules
  if (exact) {
    const node = nodeById.get(exact.node)
    if (!node) {
      err(`[coverage:exactApiModules] 节点不存在：${exact.node}`)
    } else if (!Array.isArray(node.apiModules)) {
      err(`[coverage:exactApiModules] 节点 ${exact.node} 缺少 apiModules`)
    } else if (!isDir(exact.root)) {
      err(`[coverage:exactApiModules] 目录不存在：${exact.root}`)
    } else {
      const re = globToRegExp(exact.pattern)
      const actual = fs.readdirSync(path.join(ROOT, exact.root)).filter((f) => re.test(f)).sort()
      const listed = [...node.apiModules].sort()
      const missing = actual.filter((f) => !listed.includes(f))
      const extra = listed.filter((f) => !actual.includes(f))
      if (missing.length) err(`[coverage:exactApiModules] ${exact.node}.apiModules 缺少：${missing.join(', ')}`)
      if (extra.length) err(`[coverage:exactApiModules] ${exact.node}.apiModules 多出（文件已不存在）：${extra.join(', ')}`)
    }
  }

  return { errors, warnings }
}

function gitChangedFiles() {
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '-uall'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const tokens = out.split('\0')
    const files = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (!tok) continue
      const xy = tok.slice(0, 2)
      let p = tok.slice(3)
      if (xy.includes('R') || xy.includes('C')) i++ // 跳过旧路径
      p = norm(p)
      if (p) files.push(p)
    }
    return [...new Set(files)]
  } catch {
    return []
  }
}

function affectedNodes(manifest, changedFiles) {
  const result = []
  const covered = new Set()
  for (const node of manifest.nodes) {
    const reasons = []
    for (const f of changedFiles) {
      const nf = norm(f)
      if (nodeCovers(node, nf)) reasons.push(`归属：${nf}`)
      else if ((node.tests || []).some((t) => norm(t) === nf)) reasons.push(`测试：${nf}`)
      else if ((node.docs || []).some((d) => norm(d) === nf)) reasons.push(`文档：${nf}`)
    }
    if (reasons.length) {
      result.push({ node, reasons })
      for (const f of changedFiles) {
        const nf = norm(f)
        if (nodeCovers(node, nf) || (node.tests || []).some((t) => norm(t) === nf) || (node.docs || []).some((d) => norm(d) === nf)) covered.add(nf)
      }
    }
  }
  const uncovered = changedFiles.map(norm).filter((f) => !covered.has(f))
  return { affected: result, uncovered }
}

function printList(manifest) {
  console.log(`节点清单：${manifest.nodes.length} 个节点（更新于 ${manifest.updatedAt}）`)
  for (const n of manifest.nodes) {
    const entry = n.entry.map((e) => e.file).join(', ')
    console.log(`- ${n.id.padEnd(26)} [${n.layer}/${n.kind}/${n.status}] ${n.name}  <- ${entry}`)
  }
}

function printAffected(manifest, changedFiles, asJson, strict) {
  const { affected, uncovered } = affectedNodes(manifest, changedFiles)
  if (asJson) {
    console.log(JSON.stringify({
      changedFiles,
      affected: affected.map(({ node, reasons }) => ({
        id: node.id,
        name: node.name,
        layer: node.layer,
        kind: node.kind,
        status: node.status,
        summary: node.summary,
        entry: node.entry,
        reasons,
      })),
      uncovered,
    }, null, 2))
    if (strict && uncovered.length) process.exitCode = 1
    return
  }
  console.log(`改动文件：${changedFiles.length} 个`)
  if (changedFiles.length === 0) {
    console.log('未检测到改动（git 工作区干净，或参数未提供文件）。')
    return
  }
  console.log(`\n受影响节点（${affected.length}）：`)
  if (affected.length === 0) console.log('- （无）')
  for (const { node, reasons } of affected) {
    console.log(`- ${node.id} [${node.layer}/${node.kind}/${node.status}] ${node.name}`)
    console.log(`  摘要：${node.summary}`)
    console.log(`  入口：${node.entry.map((e) => e.file).join(', ')}`)
    console.log(`  命中：${reasons.join('；')}`)
  }
  console.log(`\n未归属任何节点的改动文件（${uncovered.length}）：`)
  if (uncovered.length === 0) console.log('- （无）')
  for (const f of uncovered) console.log(`- ${f}`)
  console.log('\n下一步：对照上述节点更新 docs/node-inventory.json（entry/ipc/inputs/outputs/dependsOn/externalDeps/tests/status/updatedAt），再运行 npm run nodes:check。')
  if (strict && uncovered.length) process.exitCode = 1
}

function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`PocketAI 节点清单工具

  node scripts/check-node-inventory.mjs             校验清单（结构/入口符号/路径/IPC/覆盖/测试/文档）
  node scripts/check-node-inventory.mjs --list      列出全部节点
  node scripts/check-node-inventory.mjs --affected [files...]
                                                    列出受影响节点；不带文件时读取 git 工作区改动
  node scripts/check-node-inventory.mjs --affected --json
  node scripts/check-node-inventory.mjs --affected --strict
                                                    存在未归属改动文件时返回非 0

对应 npm scripts：npm run nodes:check / npm run nodes:affected`)
    return
  }

  let manifest
  try {
    manifest = readJson(INVENTORY_PATH)
  } catch (e) {
    console.error(`无法读取 ${path.relative(ROOT, INVENTORY_PATH)}：${e.message}`)
    process.exitCode = 1
    return
  }

  if (args.includes('--list')) {
    printList(manifest)
    return
  }

  const affectedIdx = args.indexOf('--affected')
  if (affectedIdx >= 0) {
    const asJson = args.includes('--json')
    const strict = args.includes('--strict')
    const explicit = args.slice(affectedIdx + 1).filter((a) => !a.startsWith('--'))
    const files = explicit.length ? explicit.map(norm) : gitChangedFiles()
    printAffected(manifest, files, asJson, strict)
    return
  }

  const { errors, warnings } = validate(manifest)
  for (const w of warnings) console.warn(`警告：${w}`)
  if (errors.length) {
    console.error(`节点清单校验失败（${errors.length} 项）：`)
    for (const e of errors) console.error(`- ${e}`)
    process.exitCode = 1
    return
  }
  const layers = {}
  for (const n of manifest.nodes) layers[n.layer] = (layers[n.layer] || 0) + 1
  const edges = manifest.nodes.reduce((sum, n) => sum + (n.dependsOn || []).length, 0)
  const tests = new Set(manifest.nodes.flatMap((n) => n.tests || [])).size
  console.log(`节点清单校验通过：${manifest.nodes.length} 个节点（${Object.entries(layers).map(([k, v]) => `${k} ${v}`).join(' / ')}），依赖边 ${edges} 条，覆盖规则 ${manifest.coverage.required.length} 条，关联测试 ${tests} 个。`)
}

main()

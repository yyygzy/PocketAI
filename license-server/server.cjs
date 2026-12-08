// PocketAI 卡密激活服务器（零 npm 依赖，node:http 单文件）
//
// 注意：不放 shebang。vitest 的 vm CJS 加载器包源码时不剥 `#!` 行（真 Node 会剥），
// 加了会让 tests/license-server-unbind.test.ts 在收集期直接 SyntaxError。
// 启动方式本来就是 `node server.js`（见下），不需要 shebang。
//
// 职责：
//   1. 管理卡密（generate 生成 / unbind 解置换绑 / list 台账）
//   2. POST /v1/activate：校验卡密 + 硬盘指纹，用私钥签发绑定该指纹的 license 下发
//
// 使用方式：
//   node server.js                      # 启动服务（默认 0.0.0.0:8787，可用 HOST/PORT 环境变量覆盖）
//   node server.js generate 张三 pro 365        # 生成 1 张 1 年卡密（默认 v2：更新期跟随使用截止）
//   node server.js generate 张三 pro 3650 10    # 批量生成 10 张
//   node server.js generate 李四 enterprise perpetual  # 永久使用（更新期跟随使用截止）
//   node server.js generate 李四 enterprise perpetual 1 730  # 永久使用 + 730 天更新期
//
// 注意：2026-12-04 起默认签 v2，1.2.8 及更早客户端无法验签；这是已拍板决定。
//   node server.js unbind PA-XXXX-XXXX-XXXX    # 解绑（U 盘损坏换绑时用）
//   node server.js list                        # 查看台账
//
// 安全说明：
//   - 私钥从 POCKETAI_LICENSE_PRIVATE_KEY(_PATH) 注入，仓库外保管（U-03）
//   - 卡密绑定第一个使用的硬盘后不可转移；unbind 仅供管理员处理换绑
//   - license 一经签发即存储原文，同盘重复激活幂等重发（license_id/issued_at 不变）
//   - 内存限速：单 IP 每分钟 10 次；单卡密失败 5 次锁定 10 分钟（重启清零，够用）
//   - HTTPS 交给部署层（nginx/caddy 终结 TLS）；license 本身 RSA 签名，中间人只能阻断激活
//   - 管理员解绑：POST /v1/admin/unbind，x-admin-token 必须匹配 LICENSE_ADMIN_TOKEN；未配置则通道关闭
//   - 用户自助解绑：POST /v1/unbind，卡密 + 当前绑定指纹双因子（指纹不符计入卡密失败次数）

'use strict'

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const ROOT = path.join(__dirname, '..')
const DATA_FILE = path.join(__dirname, 'licenses.json')
const ISSUE = require(path.join(ROOT, 'scripts', 'lib', 'issue-license.cjs'))

const PORT = Number(process.env.PORT || 8787)
const HOST = process.env.HOST || '0.0.0.0'

const CODE_RE = /^PA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/
const FP_RE = /^[0-9a-f]{16}$/
// 卡密字母表：去掉易混淆的 0/O/1/I/L
const ALPHABET = '23456789ACDEFGHJKMNPQRSTUVWXYZ'

// 管理员解绑通道：默认关闭，必须显式配置 LICENSE_ADMIN_TOKEN 才启用。
// 用定长 SHA-256 + timingSafeEqual 比较，避免按长度/首字节泄露 token。
const ADMIN_TOKEN_ENV = 'LICENSE_ADMIN_TOKEN'

function adminTokenDigest(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest()
}

function isAdminToken(req, configured) {
  if (!configured) return false
  const header = String(req?.headers?.['x-admin-token'] ?? '')
  if (!header) return false
  const a = adminTokenDigest(header)
  const b = adminTokenDigest(configured)
  return crypto.timingSafeEqual(a, b)
}

// ── 存储（licenses.json：{ codes: { CODE: {...} } }） ────────────────

function loadData() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))
  } catch {
    return { codes: {} }
  }
}

// 写盘串行化 + tmp/rename 原子写：防止并发请求同时 read-modify-write 导致双绑
let writeChain = Promise.resolve()
function saveData(data) {
  writeChain = writeChain.then(() => {
    const tmp = DATA_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    fs.renameSync(tmp, DATA_FILE)
  })
  return writeChain
}

// ── 卡密生成与管理 ──────────────────────────────────────────────────

function newCode() {
  const seg = () => {
    const bytes = crypto.randomBytes(4)
    let s = ''
    for (let i = 0; i < 4; i++) s += ALPHABET[bytes[i] % ALPHABET.length]
    return s
  }
  return `PA-${seg()}-${seg()}-${seg()}`
}

function maskCode(code) {
  return code.slice(0, 5) + '-****-****'
}

function cmdGenerate(owner, plan, daysArg, countArg, updatesArg) {
  if (!owner) { console.error('用法: node server.js generate <owner> <pro|enterprise|free> <天数|perpetual> [数量] [更新期天数]'); process.exit(1) }
  if (!ISSUE.PLANS.includes(plan)) { console.error(`plan 仅支持 ${ISSUE.PLANS.join(' / ')}`); process.exit(1) }
  const days = daysArg === 'perpetual' ? null : Number(daysArg)
  if (daysArg !== 'perpetual' && (!Number.isFinite(days) || days <= 0)) {
    console.error('天数应为正整数或 perpetual'); process.exit(1)
  }
  // 更新期：不传则签 v1（运行时回退为使用截止，兼容旧客户端）；显式传入才签 v2
  const updatesDays = updatesArg === undefined ? undefined : Number(updatesArg)
  if (updatesDays !== undefined && (!Number.isFinite(updatesDays) || updatesDays <= 0)) {
    console.error('更新期天数应为正整数（不传 = 跟随使用截止）'); process.exit(1)
  }
  const count = Math.max(1, Math.min(500, Number(countArg || 1)))

  const data = loadData()
  const made = []
  for (let i = 0; i < count; i++) {
    let code
    do { code = newCode() } while (data.codes[code])
    data.codes[code] = {
      status: 'unused',
      owner: String(owner).trim(),
      plan,
      days, // null = 永久使用
      updates_days: updatesDays,
      created_at: Date.now()
    }
    made.push(code)
  }
  saveData(data)
  console.log(`✓ 已生成 ${made.length} 张卡密（owner=${owner} plan=${plan} ${daysArg === 'perpetual' ? '永久使用' : days + ' 天'}，${updatesDays === undefined ? '更新期跟随使用截止（v1）' : `更新期 ${updatesDays} 天（v2）`}）`)
  for (const c of made) console.log('  ' + c)
}

/**
 * 解绑核心：返回新台账（不修改入参），供 CLI 与 HTTP 共用。
 * 结果形状：{ ok, error?, code?, data?, changed? }
 */
function seatInfo(rec) {
  const seats = Number.isFinite(rec?.seats) && rec.seats > 0 ? rec.seats : 1
  let list = Array.isArray(rec?.seat_fingerprints) ? rec.seat_fingerprints.slice() : []
  if (list.length === 0 && rec?.status === 'bound' && rec.fingerprint) list = [rec.fingerprint]
  return { seats, list }
}

function unbindCode(data, code, fingerprint) {
  const c = String(code || '').trim().toUpperCase()
  if (!CODE_RE.test(c)) return { ok: false, error: 'CODE_FORMAT_INVALID' }
  const rec = data?.codes?.[c]
  if (!rec) return { ok: false, error: 'CODE_NOT_FOUND' }
  if (rec.status !== 'bound') return { ok: true, code: c, data, changed: false }

  const next = { ...data, codes: { ...data.codes } }
  // U-11 多席位：给了 fingerprint 且该卡密还有其它席位 → 只释放当前席位
  if (fingerprint && Array.isArray(rec.seat_fingerprints) && rec.seat_fingerprints.length > 1) {
    const nextRec = {
      ...rec,
      seat_fingerprints: rec.seat_fingerprints.filter((f) => f !== fingerprint),
      seat_licenses: { ...(rec.seat_licenses || {}) }
    }
    delete nextRec.seat_licenses[fingerprint]
    if (nextRec.fingerprint === fingerprint) {
      nextRec.fingerprint = nextRec.seat_fingerprints[0] || ''
      nextRec.license_json = nextRec.seat_licenses[nextRec.fingerprint] || rec.license_json
    }
    next.codes[c] = nextRec
    return { ok: true, code: c, data: next, changed: true }
  }

  const nextRec = { ...rec }
  delete nextRec.fingerprint
  delete nextRec.bound_at
  delete nextRec.license_id
  delete nextRec.license_json
  delete nextRec.seat_fingerprints
  delete nextRec.seat_licenses
  nextRec.status = 'unused'
  next.codes[c] = nextRec
  return { ok: true, code: c, data: next, changed: true }
}

function cmdUnbind(code) {
  const result = unbindCode(loadData(), code)
  if (!result.ok) {
    console.error(result.error === 'CODE_NOT_FOUND' ? '卡密不存在' : '卡密格式无效')
    process.exit(1)
  }
  if (!result.changed) { console.log('该卡密未绑定，无需解绑'); return }
  saveData(result.data)
  console.log(`✓ 已解绑 ${maskCode(result.code)}，可用于新硬盘激活`)
}

function cmdList() {
  const data = loadData()
  const entries = Object.entries(data.codes)
  if (entries.length === 0) { console.log('（暂无卡密）'); return }
  for (const [code, rec] of entries) {
    const bound = rec.status === 'bound'
    console.log(
      `${bound ? '●' : '○'} ${code}  ${rec.plan}  ${rec.days == null ? '永久' : rec.days + '天'}  更新期 ${rec.updates_days == null ? '跟随使用截止' : rec.updates_days + '天'}  ${rec.owner}` +
      (bound ? `  已绑定 ${rec.fingerprint} @ ${new Date(rec.bound_at).toLocaleString('zh-CN')}` : '  未使用')
    )
  }
  console.log(`\n共 ${entries.length} 张，已绑定 ${entries.filter(([, r]) => r.status === 'bound').length} 张`)
}

// ── 限速（内存） ────────────────────────────────────────────────────

const ipHits = new Map() // ip → number[] 命中时间戳（毫秒）
const codeFails = new Map() // code → { count, lockedUntil }
const IP_WINDOW = 60_000
const IP_MAX = 10
const CODE_FAIL_LOCK = 10 * 60_000
const CODE_FAIL_MAX = 5

function rateLimitByIp(ip) {
  const now = Date.now()
  const hits = (ipHits.get(ip) || []).filter((t) => now - t < IP_WINDOW)
  hits.push(now)
  ipHits.set(ip, hits)
  if (ipHits.size > 10_000) ipHits.clear() // 粗略防内存膨胀
  return hits.length <= IP_MAX
}

function isCodeLocked(code) {
  const rec = codeFails.get(code)
  return !!rec && rec.lockedUntil > Date.now()
}

function noteCodeFail(code) {
  const rec = codeFails.get(code) || { count: 0, lockedUntil: 0 }
  rec.count++
  if (rec.count >= CODE_FAIL_MAX) {
    rec.lockedUntil = Date.now() + CODE_FAIL_LOCK
    rec.count = 0
  }
  codeFails.set(code, rec)
}

// ── HTTP 服务 ───────────────────────────────────────────────────────

function json(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length })
  res.end(buf)
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > maxBytes) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 管理员解绑核心：返回 { status, body }，便于不需要真起 HTTP 服务也能测试 */
async function handleAdminUnbind(req, ip, deps = {}) {
  const configured = deps.adminToken ?? process.env[ADMIN_TOKEN_ENV]
  if (!configured) {
    return { status: 503, body: { ok: false, code: 'ADMIN_DISABLED', error: '管理员解绑通道未启用' } }
  }
  if (!deps.skipAuth && !isAdminToken(req, configured)) {
    console.warn(`[admin-unbind] ${ip} token 无效`)
    return { status: 401, body: { ok: false, code: 'UNAUTHORIZED', error: '未授权' } }
  }
  const limit = deps.rateLimit ?? rateLimitByIp
  if (!limit(ip)) {
    return { status: 429, body: { ok: false, code: 'RATE_LIMITED', error: '请求过于频繁，请稍后再试' } }
  }

  let raw
  try {
    raw = await (deps.readBody ?? readBody)(req, 8 * 1024)
  } catch {
    return { status: 413, body: { ok: false, code: 'BAD_REQUEST', error: '请求体过大' } }
  }
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    return { status: 400, body: { ok: false, code: 'BAD_REQUEST', error: '请求格式错误' } }
  }

  const result = unbindCode((deps.loadData ?? loadData)(), body?.code)
  if (!result.ok) {
    const status = result.error === 'CODE_NOT_FOUND' ? 404 : 400
    const code = result.error === 'CODE_NOT_FOUND' ? 'CODE_NOT_FOUND' : 'CODE_FORMAT_INVALID'
    const error = result.error === 'CODE_NOT_FOUND' ? '卡密不存在' : '卡密格式无效'
    return { status, body: { ok: false, code, error } }
  }
  if (result.changed) await (deps.saveData ?? saveData)(result.data)

  console.log(`[admin-unbind] ${ip} ${result.changed ? '已解绑' : '无需解绑'} ${maskCode(result.code)}`)
  return {
    status: 200,
    body: { ok: true, code: maskCode(result.code), changed: result.changed }
  }
}

/**
 * 用户自助解绑核心（U-11）：{ status, body }，不需要真起 HTTP 服务也能测试。
 * 与 handleAdminUnbind 的区别：无 admin token，改用「卡密 + 当前绑定指纹」双因子——
 * 只有持有卡密原文且运行在被绑定硬盘上的客户端才能解绑，防止拿到卡密截图的人远程解绑他人授权。
 * 失败路径全部 noteCodeFail（5 次锁 10 分钟），与 activate 同一套爆破防护。
 */
async function handleSelfUnbind(req, ip, deps = {}) {
  const limit = deps.rateLimit ?? rateLimitByIp
  if (!limit(ip)) {
    return { status: 429, body: { ok: false, code: 'RATE_LIMITED', error: '请求过于频繁，请稍后再试' } }
  }

  let raw
  try {
    raw = await (deps.readBody ?? readBody)(req, 8 * 1024)
  } catch {
    return { status: 413, body: { ok: false, code: 'BAD_REQUEST', error: '请求体过大' } }
  }
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    return { status: 400, body: { ok: false, code: 'BAD_REQUEST', error: '请求格式错误' } }
  }

  const code = String(body?.code ?? '').trim().toUpperCase()
  const fingerprint = String(body?.fingerprint ?? '').trim().toLowerCase()
  if (!CODE_RE.test(code)) {
    noteCodeFail(code || '(empty)')
    return { status: 400, body: { ok: false, code: 'CODE_FORMAT_INVALID', error: '卡密格式无效' } }
  }
  if (!FP_RE.test(fingerprint)) {
    return { status: 400, body: { ok: false, code: 'FINGERPRINT_INVALID', error: '硬盘指纹无效，请升级客户端后重试' } }
  }
  if (isCodeLocked(code)) {
    return { status: 429, body: { ok: false, code: 'CODE_LOCKED', error: '该卡密失败次数过多，已临时锁定，请稍后再试' } }
  }

  const data = (deps.loadData ?? loadData)()
  const rec = data.codes[code]
  if (!rec) {
    noteCodeFail(code)
    console.log(`[self-unbind] ${ip} 卡密不存在 ${maskCode(code)}`)
    return { status: 404, body: { ok: false, code: 'CODE_NOT_FOUND', error: '卡密不存在，请核对后重试' } }
  }

  // 未绑定：无可解绑的绑定关系，幂等返回成功（不泄露任何绑定信息）
  if (rec.status !== 'bound') {
    console.log(`[self-unbind] ${ip} 未绑定，无需解绑 ${maskCode(code)}`)
    return { status: 200, body: { ok: true, code: maskCode(code), changed: false } }
  }

  // 关键闸门：指纹必须属于该卡密的席位集合，否则拒绝并计入卡密失败次数
  const seats = seatInfo(rec)
  if (rec.fingerprint !== fingerprint && !seats.list.includes(fingerprint)) {
    noteCodeFail(code)
    console.log(`[self-unbind] ${ip} 指纹不匹配 ${maskCode(code)}`)
    return {
      status: 403,
      body: { ok: false, code: 'FINGERPRINT_MISMATCH', error: '当前硬盘与该卡密的绑定不一致，无法自助解绑（换机换盘请联系卖家）' }
    }
  }

  const result = unbindCode(data, code, fingerprint)
  if (!result.ok || !result.changed) {
    // 理论不可达（上方已确认 status==='bound' 且指纹一致）；防御性返回
    return { status: 500, body: { ok: false, code: 'SERVER_ERROR', error: '服务器内部错误' } }
  }
  await (deps.saveData ?? saveData)(result.data)

  console.log(`[self-unbind] ${ip} 已解绑 ${maskCode(code)}（原绑定 ${rec.fingerprint}）`)
  return { status: 200, body: { ok: true, code: maskCode(result.code), changed: true } }
}

/** 在线状态票：短期、带 nonce、Ed25519 独立前缀签名 */
function mintAttestation(rec, licenseId, fingerprint, nonce, seatIndex) {
  const now = Date.now()
  let expiresAt = now + ISSUE.PERPETUAL
  try {
    const payload = JSON.parse(rec.license_json)
    if (Number.isFinite(payload.expires_at)) expiresAt = payload.expires_at
  } catch { /* 台账损坏时退回较长上限，验签侧仍按票面 valid_until 走 */ }
  const { seats } = seatInfo(rec)
  return ISSUE.signOnlineAttestation({
    v: 1,
    license_id: licenseId || rec.license_id || '',
    fingerprint,
    seats,
    seat_index: seatIndex ?? 0,
    grace_until: Number.isFinite(rec.grace_until) ? rec.grace_until : expiresAt,
    issued_at: now,
    valid_until: now + 7 * 86400_000,
    nonce: String(nonce || crypto.randomUUID())
  })
}

/** 在线复核：返回短期状态票，服务端掌握席位/封禁/宽限期 */
async function handleVerify(req, ip, deps = {}) {
  if (!(deps.rateLimit ?? rateLimitByIp)(ip)) {
    return { status: 429, body: { ok: false, code: 'RATE_LIMITED', error: '请求过于频繁，请稍后再试' } }
  }
  let raw
  try {
    raw = await (deps.readBody ?? readBody)(req, 8 * 1024)
  } catch {
    return { status: 413, body: { ok: false, code: 'BAD_REQUEST', error: '请求体过大' } }
  }
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    return { status: 400, body: { ok: false, code: 'BAD_REQUEST', error: '请求格式错误' } }
  }
  const licenseId = String(body?.license_id ?? '').trim()
  const fingerprint = String(body?.fingerprint ?? '').trim().toLowerCase()
  const nonce = String(body?.nonce ?? '').trim()
  if (!licenseId || licenseId.length > 128 || !FP_RE.test(fingerprint) || !nonce || nonce.length > 128) {
    return { status: 400, body: { ok: false, code: 'BAD_REQUEST', error: '复核参数无效' } }
  }

  const data = (deps.loadData ?? loadData)()
  const entry = Object.entries(data.codes).find(([, rec]) => rec?.license_id === licenseId)
  const rec = entry?.[1]
  if (!rec) {
    noteCodeFail(licenseId)
    return { status: 404, body: { ok: false, code: 'CODE_NOT_FOUND', error: '授权记录不存在' } }
  }
  if (rec.revoked) {
    return { status: 403, body: { ok: false, code: 'REVOKED', error: '该授权已被吊销' } }
  }
  if (rec.status !== 'bound') {
    return { status: 403, body: { ok: false, code: 'LICENSE_INACTIVE', error: '该授权尚未激活' } }
  }
  const info = seatInfo(rec)
  const seatIndex = info.list.indexOf(fingerprint)
  if (seatIndex < 0) {
    if (info.list.length >= info.seats) {
      return { status: 403, body: { ok: false, code: 'SEAT_FULL', error: '席位已满或指纹不属于该授权' } }
    }
    return { status: 403, body: { ok: false, code: 'FINGERPRINT_MISMATCH', error: '指纹与该授权不匹配' } }
  }
  try {
    return {
      status: 200,
      body: {
        ok: true,
        attestation: mintAttestation(rec, licenseId, fingerprint, nonce, seatIndex),
        server_time: Date.now()
      }
    }
  } catch (e) {
    console.error(`[verify] 状态票签发失败 ${licenseId}: ${e.message}`)
    return { status: 500, body: { ok: false, code: 'ISSUE_FAILED', error: '服务器签发状态票失败' } }
  }
}

/** 卡密激活核心：返回 { status, body } */
async function handleActivate(req, res, ip) {
  if (!rateLimitByIp(ip)) {
    return { status: 429, body: { ok: false, code: 'RATE_LIMITED', error: '请求过于频繁，请稍后再试' } }
  }

  let raw
  try {
    raw = await readBody(req, 8 * 1024)
  } catch {
    return { status: 413, body: { ok: false, code: 'BAD_REQUEST', error: '请求体过大' } }
  }
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    return { status: 400, body: { ok: false, code: 'BAD_REQUEST', error: '请求格式错误' } }
  }

  const code = String(body?.code ?? '').trim().toUpperCase()
  const fingerprint = String(body?.fingerprint ?? '').trim().toLowerCase()
  if (!CODE_RE.test(code)) {
    noteCodeFail(code || '(empty)')
    return { status: 400, body: { ok: false, code: 'CODE_FORMAT_INVALID', error: '卡密格式无效' } }
  }
  if (!FP_RE.test(fingerprint)) {
    return { status: 400, body: { ok: false, code: 'FINGERPRINT_INVALID', error: '硬盘指纹无效，请升级客户端后重试' } }
  }
  if (isCodeLocked(code)) {
    return { status: 429, body: { ok: false, code: 'CODE_LOCKED', error: '该卡密失败次数过多，已临时锁定，请稍后再试' } }
  }

  // U-12 read-modify-write 原子性：先等前面所有 saveData 落盘，再读最新快照
  // 否则并发 activate 会各自从同一旧快照派生，后写者覆盖前写者的 seat_licenses
  const data = await writeChain.then(() => loadData())
  const rec = data.codes[code]
  if (!rec) {
    noteCodeFail(code)
    console.log(`[activate] ${ip} 卡密不存在 ${maskCode(code)}`)
    return { status: 404, body: { ok: false, code: 'CODE_NOT_FOUND', error: '卡密不存在，请核对后重试' } }
  }

  const issueOpts = () => ({
    owner: rec.owner,
    plan: rec.plan,
    days: rec.days ?? undefined,
    updatesDays: rec.updates_days ?? undefined,
    diskFingerprint: fingerprint
  })

  // 已绑定：席位内幂等重发；未满席位可新增一台（每席位单独签一张绑定该指纹的 v2 license）
  if (rec.status === 'bound') {
    const info = seatInfo(rec)
    const seatIndex = info.list.indexOf(fingerprint)
    if (seatIndex >= 0) {
      const license = rec.seat_licenses?.[fingerprint] || rec.license_json
      console.log(`[activate] ${ip} 幂等重发 ${maskCode(code)}（席位 ${seatIndex + 1}/${info.seats}）`)
      return {
        status: 200,
        body: {
          ok: true,
          license,
          attestation: mintAttestation(rec, rec.license_id, fingerprint, crypto.randomUUID(), seatIndex)
        }
      }
    }
    if (info.list.length >= info.seats) {
      console.log(`[activate] ${ip} 席位已满 ${maskCode(code)}`)
      return { status: 403, body: { ok: false, code: 'SEAT_FULL', error: '席位已满，请联系卖家增加席位' } }
    }
    let issued
    try {
      issued = ISSUE.issueLicense(issueOpts())
    } catch (e) {
      console.error(`[activate] 新增席位签发失败 ${maskCode(code)}: ${e.message}`)
      return { status: 500, body: { ok: false, code: 'ISSUE_FAILED', error: '服务器签发失败，请联系卖家' } }
    }
    rec.seat_fingerprints = [...info.list, fingerprint]
    rec.seat_licenses = { ...(rec.seat_licenses || {}), [fingerprint]: issued.licenseJson }
    await saveData(data)
    return {
      status: 200,
      body: {
        ok: true,
        license: issued.licenseJson,
        attestation: mintAttestation(rec, issued.licenseId, fingerprint, crypto.randomUUID(), info.list.length)
      }
    }
  }

  // 未使用：绑定到当前指纹并签发 v2 license
  let issued
  try {
    issued = ISSUE.issueLicense(issueOpts())
  } catch (e) {
    console.error(`[activate] 签发失败 ${maskCode(code)}: ${e.message}`)
    return { status: 500, body: { ok: false, code: 'ISSUE_FAILED', error: '服务器签发失败，请联系卖家' } }
  }

  rec.status = 'bound'
  rec.fingerprint = fingerprint
  rec.bound_at = Date.now()
  rec.license_id = issued.licenseId
  rec.license_json = issued.licenseJson
  rec.seats = Number.isFinite(rec.seats) && rec.seats > 0 ? rec.seats : 1
  rec.seat_fingerprints = [fingerprint]
  rec.seat_licenses = { [fingerprint]: issued.licenseJson }
  await saveData(data)

  console.log(`[activate] ${ip} 激活成功 ${maskCode(code)} → ${fingerprint}`)
  return {
    status: 200,
    body: {
      ok: true,
      license: issued.licenseJson,
      attestation: mintAttestation(rec, issued.licenseId, fingerprint, crypto.randomUUID(), 0)
    }
  }
}

function startServer() {
  // U-12：私钥不得放在交付树；由环境变量/外部路径注入
  // 1) PEM 全文 POCKETAI_LICENSE_PRIVATE_KEY（最安全，不暴露文件路径）
  // 2) 外部路径 POCKETAI_LICENSE_PRIVATE_KEY_PATH（强制仓库外，防止默认仓库内回退被绕
  if (!process.env.POCKETAI_LICENSE_PRIVATE_KEY && !process.env.POCKETAI_LICENSE_PRIVATE_KEY_PATH) {
    console.error('✗ 缺少签发私钥：请设置 POCKETAI_LICENSE_PRIVATE_KEY 或 POCKETAI_LICENSE_PRIVATE_KEY_PATH（仓库外）')
    process.exit(1)
  }

  // U-12 校验 POCKETAI_LICENSE_PRIVATE_KEY_PATH 必须在仓库外
  // 私钥默认已从 build/ 移出，这里再做一层 server 端硬防绕过
  if (process.env.POCKETAI_LICENSE_PRIVATE_KEY_PATH) {
    const repoRoot = path.resolve(__dirname, '..')   // license-server/server.cjs → 仓库根
    const keyAbs = path.resolve(process.env.POCKETAI_LICENSE_PRIVATE_KEY_PATH)
    // 规范化两个路径后比较前缀，防止 ../ 穿越
    if (path.normalize(keyAbs).startsWith(path.normalize(repoRoot) + path.sep) ||
        path.normalize(keyAbs) === path.normalize(repoRoot)) {
      console.error(`✗ 私钥路径仍在仓库内: ${keyAbs}`)
      console.error('  POCKETAI_LICENSE_PRIVATE_KEY_PATH 必须指向仓库目录之外（例如 ~/.pocketai/license/）')
      console.error('  用 node scripts/generate-license-key.cjs 可自动生成到用户数据目录')
      process.exit(1)
    }
    if (!fs.existsSync(keyAbs)) {
      console.error(`✗ POCKETAI_LICENSE_PRIVATE_KEY_PATH 指向的文件不存在: ${keyAbs}`)
      process.exit(1)
    }
  }

  const server = http.createServer(async (req, res) => {
    const ip = (req.socket.remoteAddress || 'unknown').replace('::ffff:', '')
    try {
      if (req.method === 'POST' && req.url === '/v1/activate') {
        const { status, body } = await handleActivate(req, res, ip)
        json(res, status, body)
        return
      }
      if (req.method === 'POST' && req.url === '/v1/verify') {
        const { status, body } = await handleVerify(req, ip)
        json(res, status, body)
        return
      }
      if (req.method === 'POST' && req.url === '/v1/admin/unbind') {
        const { status, body } = await handleAdminUnbind(req, ip)
        json(res, status, body)
        return
      }
      if (req.method === 'POST' && req.url === '/v1/unbind') {
        const { status, body } = await handleSelfUnbind(req, ip)
        json(res, status, body)
        return
      }
      if (req.method === 'GET' && req.url === '/health') {
        json(res, 200, { ok: true })
        return
      }
      json(res, 404, { ok: false, error: 'not found' })
    } catch (e) {
      console.error(`[http] ${ip} ${req.url}:`, e.message)
      try { json(res, 500, { ok: false, code: 'SERVER_ERROR', error: '服务器内部错误' }) } catch { /* 已响应 */ }
    }
  })

  server.listen(PORT, HOST, () => {
    console.log(`✓ 激活服务器已启动: http://${HOST}:${PORT}`)
    console.log('  接口: POST /v1/activate  {code, fingerprint}（默认签 v2 + 下发在线状态票）')
    console.log('  复核: POST /v1/verify    {license_id, fingerprint, nonce}')
    console.log('  自助: POST /v1/unbind  {code, fingerprint}（卡密 + 当前绑定指纹双因子）')
    if (process.env[ADMIN_TOKEN_ENV]) console.log('  管理: POST /v1/admin/unbind  {code}  (x-admin-token)')
    else console.log('  管理: POST /v1/admin/unbind  未启用（未配置 LICENSE_ADMIN_TOKEN）')
    console.log(`  台账: ${DATA_FILE}`)
  })
}

// ── CLI 入口 ────────────────────────────────────────────────────────

module.exports = {
  CODE_RE,
  unbindCode,
  seatInfo,
  mintAttestation,
  handleVerify,
  handleActivate,
  handleAdminUnbind,
  handleSelfUnbind,
  isAdminToken,
  maskCode
}

if (require.main === module) {
  const [cmd, ...args] = process.argv.slice(2)
  switch (cmd || 'serve') {
    case 'serve':
      startServer()
      break
    case 'generate':
      cmdGenerate(args[0], args[1], args[2], args[3], args[4])
      break
    case 'unbind':
      cmdUnbind(args[0])
      break
    case 'list':
      cmdList()
      break
    default:
      console.error('用法: node server.js [serve | generate <owner> <plan> <days|perpetual> [count] [updatesDays] | unbind <code> | list]')
      process.exit(1)
  }
}

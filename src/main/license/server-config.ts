// 激活服务器地址配置
//
// - 默认指向本地激活服务器（license-server/server.js）供开发/测试使用；
//   发行版通过环境变量 POCKETAI_LICENSE_URL 注入正式域名（打包时由 release 脚本设置），
//   避免把开发地址硬编进发布包（SEC-26）。
// - 上行卡密是明文 POST body：非回环主机强制 https，拒绝明文 http（M2）。
//   本机回环仍允许 http，保留本地开发体验；配置非法时直接抛错拒绝启动，不静默降级。
import { isIP } from 'node:net'

const DEV_DEFAULT = 'http://127.0.0.1:8787'

/** 仅这几个本机回环形态允许明文 http；127.0.0.0/8 整段都算回环 */
function isLoopbackHost(u: URL): boolean {
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '::1' || (isIP(h) === 4 && h.startsWith('127.'))
}

/** 注入校验：http(s) 绝对地址；公网主机必须 https，否则拒绝启动 */
function resolveActivationBase(): string {
  const raw = process.env['POCKETAI_LICENSE_URL']?.trim()
  if (!raw) return DEV_DEFAULT
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error('POCKETAI_LICENSE_URL 不是合法的 http(s) 绝对地址')
  }
  if (u.protocol === 'https:') return raw.replace(/\/+$/, '')
  if (u.protocol === 'http:' && isLoopbackHost(u)) return raw.replace(/\/+$/, '')
  throw new Error('POCKETAI_LICENSE_URL 必须使用 https（仅本机回环允许明文 http）')
}

export const ACTIVATION_BASE_URL = resolveActivationBase()
/**
 * 显式配置且已通过上面校验的 origin：传给 safeFetch 只放行这精确一个 origin 的私网访问。
 * 不传的话默认 http://127.0.0.1:8787 会被 safeFetch 的 SSRF 闸直接拒绝，
 * 本地开发/自托管激活服务器永远连不上。重定向换 origin 不会继承放行。
 */
export const ACTIVATION_ALLOW_PRIVATE_ORIGIN = new URL(ACTIVATION_BASE_URL).origin

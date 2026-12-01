// MCP Server 配置 IPC 入参 schema
// MCP_SERVER_SAVE 入参为 Partial<McpServerRecord> & { name: string }；
// transport/runtime 等枚举字段需校验，防止非法值进入 manager（涉及进程启动）。
// 资源上限：command/args/env 会原样进入 spawn，pythonPackages 进入 pip 安装，
// 无界字段可造成 DB 膨胀、spawn E2BIG 与超长命令行；id 与文件系统 serverDir 同源，
// 字符集/长度必须与 python-env.serverDir 保持一致，非法配置在入口即拒。
import { z } from 'zod'
import { isDangerousMcpEnvKey } from '../mcp-env-policy'

const mcpTransportSchema = z.enum(['stdio', 'http'])
const mcpRuntimeSchema = z.enum(['node', 'python', 'binary'])

// ─── 资源上限 ────────────────────────────────────────────────────
/** 配置名（UI 显示） */
const MCP_MAX_NAME_CHARS = 100
/** 可执行路径（Windows MAX_PATH 上界内留余量） */
const MCP_MAX_COMMAND_CHARS = 1024
/** spawn 参数数量与单项长度 */
const MCP_MAX_ARGS = 32
const MCP_MAX_ARG_CHARS = 4096
/** 环境变量键值对数量与长度 */
const MCP_MAX_ENV_ENTRIES = 64
const MCP_MAX_ENV_KEY_CHARS = 256
const MCP_MAX_ENV_VALUE_CHARS = 32_768
/** pip 依赖数量/单项长度——与 python-env 服务层 MAX_REQ_COUNT/MAX_REQ_LINE_LEN 对齐 */
export const MCP_MAX_PACKAGES = 50
export const MCP_MAX_PACKAGE_CHARS = 200
/** http 自定义请求头上限 */
const MCP_MAX_HEADERS = 32
const MCP_MAX_HEADER_KEY = 128
const MCP_MAX_HEADER_VALUE = 4096
/** URL 字段长度（兜底，协议另由 refine 校验） */
const MCP_MAX_URL_CHARS = 2048
/** 试运行参数 JSON 字符串上限（主进程解析前先做长度拦截，防超大 payload 占内存） */
const MCP_MAX_ARGS_JSON_CHARS = 32 * 1024

/**
 * Server ID：必须与 src/main/mcp/python-env.ts serverDir 的目录名白名单完全一致
 * （^[a-zA-Z0-9_-]{1,64}$）。新记录 id 由渲染层 randomUUID 生成，此处为入口拦截，
 * 防止存库后 start/install 才在 serverDir 抛错。
 */
const mcpServerIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9_-]{1,64}$/, 'MCP Server ID 仅允许字母/数字/下划线/短横线且不超过 64 字符')

/** http transport 的 URL：仅允许 http(s)（v1 未启用 http，此为 v2 启用前的前置免疫） */
const mcpHttpUrlSchema = z
  .string()
  .max(MCP_MAX_URL_CHARS)
  .url('URL 不合法')
  .refine((v) => {
    try {
      const u = new URL(v)
      return u.protocol === 'http:' || u.protocol === 'https:'
    } catch {
      return false
    }
  }, 'MCP Server URL 仅支持 http(s) 协议')

const mcpServerRecordFull = z.object({
  id: mcpServerIdSchema,
  name: z.string().min(1).max(MCP_MAX_NAME_CHARS),
  transport: mcpTransportSchema,
  runtime: mcpRuntimeSchema,
  command: z.string().max(MCP_MAX_COMMAND_CHARS).nullable(),
  args: z.array(z.string().max(MCP_MAX_ARG_CHARS)).max(MCP_MAX_ARGS),
  env: z
    .record(z.string().max(MCP_MAX_ENV_KEY_CHARS), z.string().max(MCP_MAX_ENV_VALUE_CHARS))
    .superRefine((env, ctx) => {
      if (Object.keys(env).length > MCP_MAX_ENV_ENTRIES) {
        ctx.addIssue({
          code: 'custom',
          message: `环境变量不能超过 ${MCP_MAX_ENV_ENTRIES} 项`
        })
      }
      // M8：LD_PRELOAD / DYLD_* / NODE_OPTIONS / PATH 等会改变进程加载/查找行为，
      // 配置入口直接拒绝，不能等到 spawn 时才悄悄丢弃（用户会以为配置生效了）
      for (const key of Object.keys(env)) {
        if (isDangerousMcpEnvKey(key)) {
          ctx.addIssue({ code: 'custom', message: `环境变量 ${key} 不允许在 MCP 配置中设置` })
        }
      }
    }),
  url: mcpHttpUrlSchema.nullable(),
  /** http 自定义请求头（如 Authorization）；stdio 由 repo 归一化为 {} */
  headers: z
    .record(
      z.string().min(1).max(MCP_MAX_HEADER_KEY),
      z.string().max(MCP_MAX_HEADER_VALUE)
    )
    .superRefine((headers, ctx) => {
      if (Object.keys(headers).length > MCP_MAX_HEADERS) {
        ctx.addIssue({
          code: 'custom',
          message: `请求头不能超过 ${MCP_MAX_HEADERS} 项`
        })
      }
    }),
  createdAt: z.number().int().nonnegative(),
  pythonPackages: z
    .array(z.string().max(MCP_MAX_PACKAGE_CHARS))
    .max(MCP_MAX_PACKAGES),
  /** v91 便携 MCP：解释器引用方式；缺省 'custom'（旧行为）。仅 stdio+python 生效，repo 层兜底归一化 */
  interpreterRef: z.enum(['portable', 'custom']).optional(),
  /** v78：远程 MCP 鉴权方式；stdio 不接受 oauth */
  authMode: z.enum(['none', 'headers', 'oauth']).optional(),
  /** v77：应用启动时自动恢复连接；缺省 false（旧记录不会被静默拉起） */
  autoConnect: z.boolean().optional(),
  /** 从连接器目录安装时的目录 id；手填配置为空 */
  catalogId: z
    .string()
    .max(64)
    .regex(/^[A-Za-z0-9_-]{1,64}$/, '目录 id 不合法')
    .nullable()
    .optional()
})

/** MCP_SERVER_SAVE 入参 */
export const mcpServerSaveSchema = mcpServerRecordFull
  .partial()
  .extend({ name: z.string().min(1).max(MCP_MAX_NAME_CHARS) })

/**
 * MCP_SERVER_CALL_TOOL 入参（面板手动试运行）。
 * toolName 字符集与 manager.ts MCP_TOOL_NAME_RE 保持一致（两处独立定义，勿只改一处）；
 * argsJson 为未解析的 JSON 字符串，解析失败在主进程 handler 内转结构化错误。
 */
export const mcpCallToolSchema = z.object({
  serverId: mcpServerIdSchema,
  toolName: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, '工具名不合法'),
  argsJson: z.string().max(MCP_MAX_ARGS_JSON_CHARS)
})

/**
 * 自定义 pip 源的 URL 合法性（SEC-20）：必须 https，只有本机回环允许 http。
 * 单一来源：主进程 python-env（setPipSource 走本 schema）与渲染端表单都用它，
 * 避免「UI 放行、主进程拒绝」或反之的不一致。
 * 为什么收紧：换源等于替换将要落进 venv 的 wheel 来源，而 MCP server 正用该 venv 启动——
 * 明文 http 中继（或被劫持的 DNS）可静默投递任意包。
 */
const PIP_HTTP_EXCEPTION_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

export function isAllowedPipSourceUrl(raw: string): boolean {
  let u: URL
  try {
    u = new URL(String(raw ?? ''))
  } catch {
    return false
  }
  if (u.protocol === 'https:') return true
  if (u.protocol === 'http:') return PIP_HTTP_EXCEPTION_HOSTS.has(u.hostname)
  return false
}

/**
 * PYTHON_PIP_SOURCE_SET 入参：'official' | 'tuna' | 自定义 https 镜像 URL（本机回环 http 例外）。
 * 单一来源：python-env 服务层必须复用本 schema，禁止双侧各写一份。
 */
export const pythonPipSourceSchema = z.union([
  z.enum(['official', 'tuna']),
  z
    .string()
    .max(MCP_MAX_URL_CHARS)
    .url()
    .refine(isAllowedPipSourceUrl, '自定义 pip 源必须是 https（本机回环 http 例外）')
])
/** MCP_CALL_LOG_LIST / CLEAR 的 server 维度参数（null=不限/全清） */
export const mcpCallLogServerIdSchema = z.string().min(1).max(64).nullish()

/** MCP_CALL_LOG_LIST 第二参：条数上限 */
export const mcpCallLogLimitSchema = z.number().int().min(1).max(1000).nullish()

/**
 * MCP_SITE_POLICY_SET 入参：站点级出网约束（全局一条）。
 * 上限与主进程 `mcp/outbound-policy.ts` 的常量保持一致——入口先挡住超长/超量，
 * host 的语法合法性（能不能解析出 hostname）由主进程 `saveMcpSitePolicy` 统一判。
 */
export const mcpSitePolicySchema = z.object({
  allowedHosts: z.array(z.string().max(253)).max(100),
  allowOtherHosts: z.boolean()
})

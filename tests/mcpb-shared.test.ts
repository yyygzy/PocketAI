// .mcpb 共享模块单元测试（U-06 批次①）：manifest 校验 / 变量替换 / command 白名单 /
// user_config 值归一 / 草稿构建。zip 层在 mcpb-install.test.ts。
import { describe, it, expect } from 'vitest'
import {
  validateMcpbManifest,
  substituteMcpbString,
  substituteMcpbArgs,
  resolveMcpbCommand,
  validateMcpbUserConfigValues,
  buildMcpbDraft,
  previewMcpbLaunch
} from '../src/shared/mcpb'
import { assertNoCaseInsensitiveZipCollisions } from '../src/shared/mcpb-signature'

const BASE_MANIFEST = {
  manifest_version: '0.4',
  name: 'hello-bundle',
  display_name: 'Hello Bundle',
  version: '1.0.0',
  description: '测试包',
  author: { name: 'Tester' },
  server: {
    type: 'node',
    entry_point: 'server/index.js',
    mcp_config: {
      command: 'node',
      args: ['${__dirname}/server/index.js'],
      env: { API_KEY: '${user_config.apiKey}', ROOT: '${HOME}' }
    }
  },
  user_config: {
    apiKey: { type: 'string', title: 'API Key', description: 'd', sensitive: true, required: true },
    tags: { type: 'string', title: 'Tags', description: 'd', multiple: true }
  },
  tools: [{ name: 'get_x', description: 'x 工具' }],
  compatibility: { platforms: ['win32', 'darwin', 'linux'] }
}

const CTX = {
  bundleDir: 'C:/ext/bundles/hello-1.0.0-abcd1234',
  userConfig: { apiKey: 'sk-123', tags: ['a', 'b'] } as Record<string, string | number | boolean | string[]>,
  home: 'C:/Users/t',
  desktop: 'C:/Users/t/Desktop',
  documents: 'C:/Users/t/Documents',
  downloads: 'C:/Users/t/Downloads',
  platform: process.platform
}

/** raw JSON → 校验后的 manifest（build/validate 系函数只吃这个形状，与安装服务同参） */
function valid(over: Record<string, unknown> = {}): ReturnType<typeof validateMcpbManifest> extends { manifest?: infer M } ? M : never {
  const r = validateMcpbManifest({ ...BASE_MANIFEST, ...over })
  if (!r.manifest) throw new Error(r.error ?? 'fixture manifest 不合法')
  return r.manifest
}

describe('validateMcpbManifest', () => {
  it('合法 manifest 全字段解析（版本归一、displayName 回退、tools 保留）', () => {
    const r = validateMcpbManifest(BASE_MANIFEST)
    expect(r.error).toBeUndefined()
    expect(r.manifest?.manifestVersion).toBe('0.4')
    expect(r.manifest?.displayName).toBe('Hello Bundle')
    expect(r.manifest?.server.type).toBe('node')
    expect(r.manifest?.userConfig.apiKey?.sensitive).toBe(true)
    expect(r.manifest?.tools[0]?.name).toBe('get_x')
  })

  it('旧 dxt_version 被接受并归一；manifest_version 缺失/不认识拒绝', () => {
    const old = validateMcpbManifest({ ...BASE_MANIFEST, manifest_version: undefined, dxt_version: '0.2' })
    expect(old.manifest?.manifestVersion).toBe('0.2')
    expect(validateMcpbManifest({ ...BASE_MANIFEST, manifest_version: '9.9' }).error).toMatch(/不支持的 manifest 版本/)
    const noVersion = validateMcpbManifest({ ...BASE_MANIFEST, manifest_version: undefined })
    expect(noVersion.error).toMatch(/不支持的 manifest 版本/)
  })

  it('uv 类型明确拒装；未知 server.type 拒绝', () => {
    expect(validateMcpbManifest({ ...BASE_MANIFEST, server: { ...BASE_MANIFEST.server, type: 'uv' } }).error).toMatch(/uv/)
    expect(validateMcpbManifest({ ...BASE_MANIFEST, server: { ...BASE_MANIFEST.server, type: 'wasm' } }).error).toMatch(/type 非法/)
  })

  it('name 非法 / 缺 author.name / 缺 mcp_config.command 均拒绝', () => {
    expect(validateMcpbManifest({ ...BASE_MANIFEST, name: 'Bad Name' }).error).toMatch(/name 非法/)
    expect(validateMcpbManifest({ ...BASE_MANIFEST, author: {} }).error).toMatch(/author\.name/)
    const noCmd = { ...BASE_MANIFEST, server: { ...BASE_MANIFEST.server, mcp_config: { args: [] } } }
    expect(validateMcpbManifest(noCmd).error).toMatch(/command/)
  })

  it('未知字段忽略（宽松读取，防第三方扩展键导致装不上）', () => {
    const r = validateMcpbManifest({ ...BASE_MANIFEST, some_future_field: { a: 1 } })
    expect(r.error).toBeUndefined()
  })

  it('user_config 键名/类型校验', () => {
    const bad = {
      ...BASE_MANIFEST,
      user_config: { 'bad key': { type: 'string', title: 't', description: 'd' } }
    }
    expect(validateMcpbManifest(bad).error).toMatch(/键名非法/)
    const badType = {
      ...BASE_MANIFEST,
      user_config: { x: { type: 'secret', title: 't', description: 'd' } }
    }
    expect(validateMcpbManifest(badType).error).toMatch(/type 非法/)
  })
})

describe('变量替换', () => {
  it('${__dirname} / ${user_config.KEY} / ${HOME} 正常展开', () => {
    // bundleDir 部分按平台归一；模板里作者写的分隔符保持原样（Windows 混合分隔符可用）
    expect(substituteMcpbString('${__dirname}/server/index.js', CTX)).toMatch(
      /hello-1\.0\.0-abcd1234[/\\]server[/\\]index\.js/
    )
    expect(substituteMcpbString('${user_config.apiKey}', CTX)).toBe('sk-123')
    expect(substituteMcpbString('${HOME}/x', CTX)).toBe('C:/Users/t/x')
  })

  it('${pathSeparator} 与 ${/} 等价；未知变量抛错（不静默留壳）', () => {
    expect(substituteMcpbString('a${pathSeparator}b', CTX)).toContain('a\\b')
    expect(() => substituteMcpbString('${UNKNOWN_VAR}', CTX)).toThrow(/不认识的变量/)
    expect(() => substituteMcpbString('${user_config.not_there}', CTX)).toThrow(/未填写/)
  })

  it('args 里整参引用 multiple 配置展开成多个参数', () => {
    expect(substituteMcpbArgs(['--tag', '${user_config.tags}', 'tail'], CTX)).toEqual(['--tag', 'a', 'b', 'tail'])
  })

  it('原型链键（constructor/toString）不被当成已声明配置项（V4-Iter-593）', () => {
    expect(() => substituteMcpbString('${user_config.toString}', CTX)).toThrow(/未填写/)
    expect(() => substituteMcpbArgs(['${user_config.constructor}'], CTX)).toThrow(/未填写/)
  })
})

describe('command 白名单', () => {
  const SEP = process.platform === 'win32' ? '\\' : '/'

  it('裸命令名放行；解包目录内路径放行（分隔符按平台归一）', () => {
    expect(resolveMcpbCommand('node', CTX)).toBe('node')
    expect(resolveMcpbCommand('${__dirname}/server/run.exe', CTX)).toBe(
      ['C:', 'ext', 'bundles', 'hello-1.0.0-abcd1234', 'server', 'run.exe'].join(SEP)
    )
  })

  it('指向解包目录之外的命令拒绝（.. 越界 / 其他绝对路径）', () => {
    expect(() => resolveMcpbCommand('${__dirname}/../evil.exe', CTX)).toThrow(/解包目录之外/)
    expect(() => resolveMcpbCommand('C:/Windows/system32/evil.exe', CTX)).toThrow(/解包目录之外/)
  })

  it('裸命令名含非法字符拒绝（防带参命令名）', () => {
    expect(() => resolveMcpbCommand('node --evil', CTX)).toThrow(/裸命令名/)
  })

  it('V4-Iter-597：单个前导反斜杠按绝对路径拒绝；相对路径返回解包目录内绝对路径', () => {
    expect(() => resolveMcpbCommand('\\evil\\x.exe', { ...CTX, platform: 'win32' })).toThrow(/解包目录之外/)
    expect(resolveMcpbCommand('./bin/server', { ...CTX, platform: 'win32' })).toBe(
      ['C:', 'ext', 'bundles', 'hello-1.0.0-abcd1234', 'bin', 'server'].join('\\')
    )
    expect(resolveMcpbCommand('./bin/server', { ...CTX, platform: 'linux', bundleDir: '/bundle' })).toBe('/bundle/bin/server')
  })
})

describe('validateMcpbUserConfigValues', () => {
  it('required 缺失拒绝；未知键拒绝；number/boolean 归一', () => {
    const missing = validateMcpbUserConfigValues(valid(), {})
    expect(missing.error).toMatch(/必填配置项未填写/)
    const unknown = validateMcpbUserConfigValues(valid(), { apiKey: 'x', bogus: 1 })
    expect(unknown.error).toMatch(/包未声明配置项/)
    expect(validateMcpbUserConfigValues(valid(), { apiKey: 'x' }).values).toEqual({ apiKey: 'x' })
  })

  it('multiple 按行拆分（textarea 一行一个值）', () => {
    const r = validateMcpbUserConfigValues(valid(), { apiKey: 'x', tags: 'a\nb\n' })
    expect(r.values?.tags).toEqual(['a', 'b'])
  })

  it('未填的非必填项以 default 兜底（替换阶段才有值可代入）', () => {
    const m = valid({
      user_config: {
        apiKey: BASE_MANIFEST.user_config.apiKey,
        level: { type: 'number', title: 'L', description: 'd', default: 3, min: 1, max: 5 }
      }
    })
    const r = validateMcpbUserConfigValues(m, { apiKey: 'x' })
    expect(r.values?.level).toBe(3)
    const over = validateMcpbUserConfigValues(m, { apiKey: 'x', level: '9' })
    expect(over.error).toMatch(/不能大于/)
  })

  it('原型链键（constructor）不被当作已声明配置项（V4-Iter-593）', () => {
    const r = validateMcpbUserConfigValues(valid(), { apiKey: 'x', constructor: 'y' })
    expect(r.error).toMatch(/包未声明配置项/)
  })

  it('manifest 声明 __proto__ 配置项时必填/default/回填均按自有键生效', () => {
    // 字面量 __proto__ 会改原型，用 JSON.parse 造出真正的自有键
    const uc = JSON.parse(`{
      "apiKey": {"type":"string","title":"API Key","description":"d","required":true},
      "__proto__": {"type":"string","title":"Proto","description":"d","required":true}
    }`)
    const m = valid({ user_config: uc })
    expect(validateMcpbUserConfigValues(m, { apiKey: 'x' }).error).toMatch(/必填配置项未填写/)
    const filled = validateMcpbUserConfigValues(m, JSON.parse('{"apiKey":"x","__proto__":"v"}'))
    expect(filled.error).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(filled.values, '__proto__')).toBe(true)
    expect(filled.values?.['__proto__']).toBe('v')

    const withDefault = JSON.parse(`{
      "apiKey": {"type":"string","title":"API Key","description":"d","required":true},
      "__proto__": {"type":"string","title":"Proto","description":"d","default":"dflt"}
    }`)
    const d = validateMcpbUserConfigValues(valid({ user_config: withDefault }), { apiKey: 'x' })
    expect(d.values?.['__proto__']).toBe('dflt')
  })

  it('previewMcpbLaunch 对未填写的 __proto__ 引用原样留壳，不误判为已填写', () => {
    const raw = JSON.parse(JSON.stringify(BASE_MANIFEST))
    raw.server.mcp_config.args.push('${user_config.__proto__}')
    // 字面量/赋值 __proto__ 会改原型，用 defineProperty 造出真正的自有键
    Object.defineProperty(raw.user_config, '__proto__', {
      value: { type: 'string', title: 'Proto', description: 'd' },
      enumerable: true,
      writable: true,
      configurable: true
    })
    const m = valid(raw)
    const out = previewMcpbLaunch(m, {
      ...CTX,
      platform: 'linux',
      bundleDir: '/bundle',
      userConfig: { apiKey: 'x' }
    })
    expect(out).toBe('node /bundle/server/index.js ${user_config.__proto__}')
  })
})

describe('buildMcpbDraft / previewMcpbLaunch', () => {
  it('构建 stdio 草稿：runtime 按命令推断、env 完成替换、危险 env 键拒收并告警', () => {
    const m = valid({
      server: {
        ...BASE_MANIFEST.server,
        mcp_config: { ...BASE_MANIFEST.server.mcp_config, env: { PATH: 'x', OK: '${HOME}' } }
      }
    })
    const r = buildMcpbDraft(m, CTX)
    expect(r.error).toBeUndefined()
    expect(r.draft?.runtime).toBe('node')
    expect(r.draft?.args[0]).toMatch(/hello-1\.0\.0-abcd1234[/\\]server[/\\]index\.js/)
    expect(r.draft?.env.PATH).toBeUndefined()
    expect(r.warnings?.join()).toMatch(/PATH/)
    expect(r.draft?.env.OK).toBe('C:/Users/t')
  })

  it('引用未填配置项 → 构建报错（安装被拒，而不是把壳字符串交给 spawn）', () => {
    const r = buildMcpbDraft(valid(), { ...CTX, userConfig: {} })
    expect(r.error).toMatch(/未填写/)
  })

  it('preview 用 default 代入；未填的引用原样留壳', () => {
    // args 里引用 user_config 才看得到留壳形态（env 不进命令行预览）
    const m = valid({
      server: {
        ...BASE_MANIFEST.server,
        mcp_config: {
          ...BASE_MANIFEST.server.mcp_config,
          args: ['--key', '${user_config.apiKey}', '${__dirname}/server/index.js']
        }
      }
    })
    const s = previewMcpbLaunch(m, { ...CTX, userConfig: { apiKey: 'sk-9' } })
    expect(s).toContain('node')
    expect(s).toContain('sk-9')
    const s2 = previewMcpbLaunch(m, { ...CTX, userConfig: {} })
    expect(s2).toContain('${user_config.apiKey}')
    expect(s2).toContain('server/index.js')
  })
})

describe('zip 路径唯一性（大小写不敏感文件系统）', () => {
  it('仅大小写不同的两个路径 → 拒绝', () => {
    expect(() => assertNoCaseInsensitiveZipCollisions(['server/index.js', 'server/INDEX.JS']))
      .toThrow(/大小写不同/)
  })

  it('完全相同的路径重复 → 也拒绝', () => {
    expect(() => assertNoCaseInsensitiveZipCollisions(['a.dll', 'a.dll']))
      .toThrow(/重复路径/)
  })

  it('不同路径放行，反斜杠归一后仍按同一把尺比较', () => {
    expect(() => assertNoCaseInsensitiveZipCollisions(['server\\index.js', 'server/util.js'])).not.toThrow()
    expect(() => assertNoCaseInsensitiveZipCollisions(['server\\index.js', 'server/INDEX.js']))
      .toThrow(/大小写不同/)
  })
})

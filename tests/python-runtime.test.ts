// python-runtime 测试
//
// 覆盖 src/main/python-runtime.ts：
// - resolveUnder：路径越界防护（Zip Slip 同级）
// - verifyArchiveHash：SHA256 钉版校验（匹配/不匹配/平台缺失）
// - extractTarGz：tar 流式解压（文件+目录 / GNU 长名 / 符号链接绝对目标拒绝 /
//   符号链接 ../ 越界拒绝 / Zip Slip 拒绝）
// - detectSystemPython：候选探测与去重（posix / Windows / 全失败 / 无版本号）
// - existingPortablePythonExe：canonical 存在 / python3 symlink 缺失回退 python3.x /
//   全缺失 / Windows 不扫描
// - listPythonRuntimes：便携优先 + 系统补充
// - getPortablePythonInfo：便携版存在性
// - downloadPortablePython：不支持平台快速失败 + 并发 single-flight 共享同一 Promise
//
// 策略：vi.hoisted 集中 spawn/safeFetch impl；纯函数直接 import；
//      平台切换 Object.defineProperty + finally 还原；tar.gz 用 zlib 实时构造；
//      fs 用 vi.spyOn 按用例局部覆盖 existsSync

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  resolveUnder,
  verifyArchiveHash,
  extractTarGz,
  detectSystemPython,
  existingPortablePythonExe,
  portablePythonExe,
  listPythonRuntimes,
  getPortablePythonInfo,
  downloadPortablePython
} from '../src/main/python-runtime'

const mocks = vi.hoisted(() => {
  let spawnImpl: ((cmd: string, args: string[]) => unknown) | null = null
  let fetchImpl: ((url: string, opts: unknown) => Promise<unknown>) | null = null
  return {
    getSpawn: () => spawnImpl,
    setSpawn: (fn: typeof spawnImpl) => { spawnImpl = fn },
    getFetch: () => fetchImpl,
    setFetch: (fn: typeof fetchImpl) => { fetchImpl = fn },
    reset: () => { spawnImpl = null; fetchImpl = null }
  }
})

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => '/fake/exe',
    getAppPath: () => '/fake/app'
  }
}))

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} })
}))

vi.mock('node:child_process', () => ({
  spawn: (cmd: string, args: string[]) => {
    const impl = mocks.getSpawn()
    if (!impl) throw new Error('spawn impl 未设置')
    return impl(cmd, args)
  }
}))

vi.mock('../src/main/net/safe-fetch', () => ({
  safeFetch: (url: string, opts: unknown) => {
    const impl = mocks.getFetch()
    if (!impl) throw new Error('fetch impl 未设置')
    return impl(url, opts)
  }
}))

beforeEach(() => mocks.reset())

// 辅助：构造一个返回 stdout/stderr/close 事件的假 ChildProcess
function makeFakeProc(opts: { stdout?: string; stderr?: string; code?: number | 'error' }) {
  const proc = new EventEmitter()
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  Object.assign(proc, { stdout, stderr })
  process.nextTick(() => {
    if (opts.stdout) stdout.emit('data', Buffer.from(opts.stdout))
    if (opts.stderr) stderr.emit('data', Buffer.from(opts.stderr))
    if (opts.code === 'error') {
      proc.emit('error', new Error('spawn 失败'))
    } else {
      proc.emit('close', opts.code ?? 0)
    }
  })
  return proc
}

// 辅助：构造 512 字节 tar 头
function tarHeader(name: string, opts: { size?: number; type?: string; linkname?: string } = {}): Buffer {
  const buf = Buffer.alloc(512, 0)
  buf.write(name.slice(0, 100), 0, 100, 'utf8') // name
  buf.write('0000755', 100, 7, 'utf8') // mode
  buf.write('0000000', 108, 7, 'utf8') // uid
  buf.write('0000000', 116, 7, 'utf8') // gid
  const size = opts.size ?? 0
  buf.write(size.toString(8).padStart(11, '0'), 124, 11, 'utf8') // size (octal)
  buf.write('00000000000', 136, 11, 'utf8') // mtime
  buf.write(opts.type ?? '0', 156, 1, 'utf8') // typeflag
  if (opts.linkname) buf.write(opts.linkname.slice(0, 100), 157, 100, 'utf8') // linkname
  buf.write('ustar', 257, 5, 'utf8') // magic
  buf.write('00', 263, 2, 'utf8') // version
  // 校验和：先填 8 个空格，求和，写回
  for (let i = 148; i < 156; i++) buf[i] = 0x20
  let sum = 0
  for (let i = 0; i < 512; i++) sum += buf[i]!
  buf.write(sum.toString(8).padStart(6, '0'), 148, 6, 'utf8')
  buf[154] = 0 // NUL
  return buf
}

// 辅助：构造 tar.gz buffer
function makeTarGz(entries: Array<{ name: string; type?: string; content?: Buffer; linkname?: string }>): Buffer {
  const blocks: Buffer[] = []
  for (const e of entries) {
    const content = e.content ?? Buffer.alloc(0)
    blocks.push(tarHeader(e.name, { size: content.length, type: e.type, linkname: e.linkname }))
    if (content.length > 0) {
      blocks.push(content)
      const pad = (512 - (content.length % 512)) % 512
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0))
    }
  }
  // 结束块：两个全零 512 块
  blocks.push(Buffer.alloc(1024, 0))
  return zlib.gzipSync(Buffer.concat(blocks))
}

// ============ resolveUnder ============
describe('resolveUnder 路径越界防护', () => {
  const base = path.join(os.tmpdir(), 'py-runtime-resolve-' + process.pid)

  it('普通子路径：返回 base 内绝对路径', () => {
    const r = resolveUnder(base, 'foo/bar.txt')
    expect(r).toBe(path.join(base, 'foo', 'bar.txt'))
  })

  it('base 自身：返回 base', () => {
    const r = resolveUnder(base, '.')
    expect(r).toBe(base)
  })

  it('父目录逃逸：抛错', () => {
    expect(() => resolveUnder(base, '../escape.txt')).toThrow('tar 条目路径越界')
  })

  it('绝对路径：抛错', () => {
    expect(() => resolveUnder(base, '/etc/passwd')).toThrow('tar 条目路径越界')
  })
})

// ============ verifyArchiveHash ============
describe('verifyArchiveHash SHA256 钉版校验', () => {
  const tmpFile = path.join(os.tmpdir(), 'py-runtime-hash-' + process.pid + '.bin')
  afterEach(() => {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile)
  })

  it('哈希匹配：不抛错', async () => {
    const content = Buffer.from('hello python')
    fs.writeFileSync(tmpFile, content)
    const hash = createHash('sha256').update(content).digest('hex')
    await expect(verifyArchiveHash(tmpFile, hash)).resolves.toBeUndefined()
  })

  it('哈希不匹配：抛「校验和不匹配」', async () => {
    fs.writeFileSync(tmpFile, Buffer.from('tampered'))
    const wrongHash = '0'.repeat(64)
    await expect(verifyArchiveHash(tmpFile, wrongHash)).rejects.toThrow('校验和不匹配')
  })

  it('平台缺失钉版哈希：抛「缺少钉版 SHA256」', async () => {
    fs.writeFileSync(tmpFile, Buffer.from('x'))
    const orig = process.platform
    try {
      Object.defineProperty(process, 'platform', { value: 'mythical', configurable: true })
      await expect(verifyArchiveHash(tmpFile)).rejects.toThrow('缺少钉版 SHA256')
    } finally {
      Object.defineProperty(process, 'platform', { value: orig, configurable: true })
    }
  })
})

// ============ extractTarGz ============
describe('extractTarGz 流式解压', () => {
  let destDir: string
  let srcTgz: string
  beforeEach(() => {
    destDir = path.join(os.tmpdir(), 'py-runtime-extract-' + process.pid + '-' + Math.random().toString(36).slice(2))
    // 源压缩包不放进 destDir：拒绝路径下 extractTarGz 的读流句柄释放有延迟，
    // Windows 上锁着的文件会让 afterEach 的目录清理必败（ENOTEMPTY 存根）
    srcTgz = path.join(os.tmpdir(), 'py-runtime-src-' + process.pid + '-' + Math.random().toString(36).slice(2) + '.tgz')
    fs.mkdirSync(destDir, { recursive: true })
  })
  afterEach(() => {
    // extractTarGz 统一收口后 fd 在返回前已释放，且源压缩包在 destDir 之外：
    // 普通 rmSync 即可稳定清理（此前的 12×350ms 重试环兜的是当时拒绝路径的读流 fd 泄漏）
    fs.rmSync(destDir, { recursive: true, force: true })
    try { fs.rmSync(srcTgz, { force: true }) } catch { /* 临时文件，留给 OS 清理 */ }
  })

  it('普通文件 + 目录：正确写入', async () => {
    const content = Buffer.from('hello world')
    const tgz = makeTarGz([
      { name: 'mydir', type: '5' },
      { name: 'mydir/file.txt', type: '0', content }
    ])
    const tgzPath = srcTgz
    fs.writeFileSync(tgzPath, tgz)

    await extractTarGz(tgzPath, destDir)

    const written = path.join(destDir, 'mydir', 'file.txt')
    expect(fs.existsSync(written)).toBe(true)
    expect(fs.readFileSync(written)).toEqual(content)
  })

  it('GNU 长名（L typeflag）：使用扩展路径写入', async () => {
    const longName = 'a/'.repeat(60) + 'file.txt' // > 100 chars
    const nameBuf = Buffer.from(longName + '\0')
    const content = Buffer.from('long content')
    const tgz = makeTarGz([
      { name: './@LongLink', type: 'L', content: nameBuf },
      { name: 'truncated', type: '0', content }
    ])
    const tgzPath = srcTgz
    fs.writeFileSync(tgzPath, tgz)

    await extractTarGz(tgzPath, destDir)

    const expected = path.join(destDir, ...longName.split('/'))
    expect(fs.existsSync(expected)).toBe(true)
    expect(fs.readFileSync(expected)).toEqual(content)
  })

  it('符号链接绝对目标：拒绝', async () => {
    const tgz = makeTarGz([
      { name: 'evil.txt', type: '2', linkname: '/etc/passwd' }
    ])
    const tgzPath = srcTgz
    fs.writeFileSync(tgzPath, tgz)

    await expect(extractTarGz(tgzPath, destDir)).rejects.toThrow('符号链接指向绝对路径')
  })

  it('符号链接 ../ 目标越界：拒绝', async () => {
    const tgz = makeTarGz([
      { name: 'evil.txt', type: '2', linkname: '../escape.txt' }
    ])
    const tgzPath = srcTgz
    fs.writeFileSync(tgzPath, tgz)

    await expect(extractTarGz(tgzPath, destDir)).rejects.toThrow('符号链接目标越界')
  })

  it('Zip Slip 父目录逃逸：拒绝', async () => {
    const tgz = makeTarGz([
      { name: '../escape.txt', type: '0', content: Buffer.from('x') }
    ])
    const tgzPath = srcTgz
    fs.writeFileSync(tgzPath, tgz)

    await expect(extractTarGz(tgzPath, destDir)).rejects.toThrow('tar 条目路径越界')
  })

  it('拒绝路径收口：symlink 拒绝时读流/gunzip 均销毁且 close 落锤，错误语义不变', async () => {
    const destroyCalls: string[] = []
    const seen: {
      rs?: ReturnType<typeof fs.createReadStream>
      gz?: ReturnType<typeof zlib.createGunzip>
    } = {}
    const realRS = fs.createReadStream
    const realGZ = zlib.createGunzip
    vi.spyOn(fs, 'createReadStream').mockImplementation(((...args: Parameters<typeof realRS>) => {
      const s = realRS(...args)
      seen.rs = s
      const orig = s.destroy.bind(s)
      s.destroy = ((err?: Error) => { destroyCalls.push('readStream'); return orig(err) }) as typeof s.destroy
      return s
    }) as typeof fs.createReadStream)
    vi.spyOn(zlib, 'createGunzip').mockImplementation(((...args: Parameters<typeof realGZ>) => {
      const s = realGZ(...args)
      seen.gz = s
      const orig = s.destroy.bind(s)
      s.destroy = ((err?: Error) => { destroyCalls.push('gunzip'); return orig(err) }) as typeof s.destroy
      return s
    }) as typeof zlib.createGunzip)
    try {
      const tgz = makeTarGz([{ name: 'evil.txt', type: '2', linkname: '/etc/passwd' }])
      const tgzPath = srcTgz
      fs.writeFileSync(tgzPath, tgz)

      const err = await extractTarGz(tgzPath, destDir).then(() => null, (e: unknown) => e)
      // 错误语义不变：Error 类型 + 原文案
      expect(err).toBeInstanceOf(Error)
      expect(String((err as Error).message)).toContain('tar 符号链接指向绝对路径，已拒绝')
      // 统一收口：两条输入流都销毁。EOF autoClose 可能先经公开 destroy 走一遍，
      // finally 自己的调用一定追加在最后且顺序固定（读流先、gunzip 后）
      expect(destroyCalls.slice(-2)).toEqual(['readStream', 'gunzip'])
      // 且错误冒泡前 close 已落锤——fd 真正释放，不是只排队销毁
      expect(seen.rs!.destroyed).toBe(true)
      expect(seen.gz!.destroyed).toBe(true)
      expect(seen.rs!.closed).toBe(true)
      expect(seen.gz!.closed).toBe(true)
      // 行为面证据：源压缩包可立即删除（fd 未关时 Windows 上必 EPERM/EBUSY）
      expect(() => fs.rmSync(tgzPath, { force: true })).not.toThrow()
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('拒绝路径收口：tar 流提前结束时正在写入的目标流一并销毁', async () => {
    const destroyCalls: string[] = []
    const seen: {
      rs?: ReturnType<typeof fs.createReadStream>
      gz?: ReturnType<typeof zlib.createGunzip>
      ws?: ReturnType<typeof fs.createWriteStream>
    } = {}
    const realRS = fs.createReadStream
    const realGZ = zlib.createGunzip
    const realWS = fs.createWriteStream
    vi.spyOn(fs, 'createReadStream').mockImplementation(((...args: Parameters<typeof realRS>) => {
      const s = realRS(...args)
      seen.rs = s
      const orig = s.destroy.bind(s)
      s.destroy = ((err?: Error) => { destroyCalls.push('readStream'); return orig(err) }) as typeof s.destroy
      return s
    }) as typeof fs.createReadStream)
    vi.spyOn(zlib, 'createGunzip').mockImplementation(((...args: Parameters<typeof realGZ>) => {
      const s = realGZ(...args)
      seen.gz = s
      const orig = s.destroy.bind(s)
      s.destroy = ((err?: Error) => { destroyCalls.push('gunzip'); return orig(err) }) as typeof s.destroy
      return s
    }) as typeof zlib.createGunzip)
    vi.spyOn(fs, 'createWriteStream').mockImplementation(((...args: Parameters<typeof realWS>) => {
      const s = realWS(...args)
      seen.ws = s
      const orig = s.destroy.bind(s)
      s.destroy = ((err?: Error) => { destroyCalls.push('writeStream'); return orig(err) }) as typeof s.destroy
      return s
    }) as typeof fs.createWriteStream)
    try {
      // 头声明 1024 字节，实际只给 100 字节数据，gzip 流随后干净结束 → readAsync 拒绝
      const header = tarHeader('partial.txt', { size: 1024, type: '0' })
      const tgz = zlib.gzipSync(Buffer.concat([header, Buffer.alloc(100, 0x61)]))
      const tgzPath = srcTgz
      fs.writeFileSync(tgzPath, tgz)

      const err = await extractTarGz(tgzPath, destDir).then(() => null, (e: unknown) => e)
      // 错误语义不变：readAsync 的拒绝文案原样抛出
      expect(err).toBeInstanceOf(Error)
      expect(String((err as Error).message)).toContain('tar 流提前结束')
      // 正在写的目标流也在 finally 收口。输入流到达 EOF 时 Node 的
      // autoClose/autoDestroy 会经公开 destroy 先走一遍（见上一条用例），
      // finally 自己的调用一定在最后且顺序固定（写流先、读流、gunzip 最后）
      expect(destroyCalls.slice(-3)).toEqual(['writeStream', 'readStream', 'gunzip'])
      expect(seen.ws!.destroyed).toBe(true)
      expect(seen.ws!.closed).toBe(true)
      expect(seen.rs!.closed).toBe(true)
      expect(seen.gz!.closed).toBe(true)
    } finally {
      vi.restoreAllMocks()
    }
  })
})

// ============ detectSystemPython ============
describe('detectSystemPython 候选探测', () => {
  let origPlatform: string
  beforeEach(() => { origPlatform = process.platform })
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
  })

  it('posix：python3 找到，python 同路径去重', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    mocks.setSpawn((cmd, args) => {
      if (args[0] === '--version' && (cmd === 'python3' || cmd === 'python')) {
        return makeFakeProc({ stdout: 'Python 3.11.0\n' })
      }
      if (cmd === 'which') return makeFakeProc({ stdout: '/usr/bin/python3\n' })
      return makeFakeProc({ code: 1 })
    })
    const list = await detectSystemPython()
    expect(list).toHaveLength(1)
    expect(list[0]!.version).toBe('3.11.0')
    expect(list[0]!.source).toBe('system')
    expect(list[0]!.path).toBe('/usr/bin/python3')
  })

  it('Windows：py -3 找到', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    mocks.setSpawn((cmd, args) => {
      if (cmd === 'py' && args.includes('-3') && args.includes('--version')) {
        return makeFakeProc({ stdout: 'Python 3.12.0\n' })
      }
      if (cmd === 'where') return makeFakeProc({ stdout: 'C:\\Python312\\py.exe\n' })
      return makeFakeProc({ code: 1 })
    })
    const list = await detectSystemPython()
    expect(list).toHaveLength(1)
    expect(list[0]!.version).toBe('3.12.0')
    expect(list[0]!.path).toBe('C:\\Python312\\py.exe')
  })

  it('全部候选失败：返回空数组', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    mocks.setSpawn(() => makeFakeProc({ code: 1 }))
    const list = await detectSystemPython()
    expect(list).toEqual([])
  })

  it('输出无 Python 版本号：候选被跳过', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    mocks.setSpawn((_cmd, args) => {
      if (args[0] === '--version') return makeFakeProc({ stdout: 'no python here\n' })
      return makeFakeProc({ code: 1 })
    })
    const list = await detectSystemPython()
    expect(list).toEqual([])
  })
})

// ============ listPythonRuntimes ============
describe('listPythonRuntimes 便携优先 + 系统补充', () => {
  let origPlatform: string
  beforeEach(() => { origPlatform = process.platform })
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
    vi.restoreAllMocks()
  })

  it('便携版存在：置顶便携，后跟系统', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    // existingPortablePythonExe 用 statSync 判定 canonical 是普通文件
    vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true } as unknown as fs.Stats)
    mocks.setSpawn((cmd, args) => {
      // probe 便携：cmd 是绝对路径
      if (path.isAbsolute(cmd as string) && args[0] === '--version') {
        return makeFakeProc({ stdout: 'Python 3.12.0\n' })
      }
      if (cmd === 'which') return makeFakeProc({ stdout: '/opt/app/python3\n' })
      // detectSystemPython 候选都失败
      return makeFakeProc({ code: 1 })
    })
    const list = await listPythonRuntimes()
    expect(list).toHaveLength(1)
    expect(list[0]!.source).toBe('portable')
    expect(list[0]!.version).toBe('3.12.0')
  })

  it('便携版缺失：仅系统 Python', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    vi.spyOn(fs, 'statSync').mockImplementation(() => {
      throw new Error('ENOENT')
    })
    mocks.setSpawn((cmd, args) => {
      if (cmd === 'python3' && args[0] === '--version') {
        return makeFakeProc({ stdout: 'Python 3.10.0\n' })
      }
      if (cmd === 'which') return makeFakeProc({ stdout: '/usr/bin/python3\n' })
      return makeFakeProc({ code: 1 })
    })
    const list = await listPythonRuntimes()
    expect(list).toHaveLength(1)
    expect(list[0]!.source).toBe('system')
    expect(list[0]!.version).toBe('3.10.0')
  })
})

// ============ getPortablePythonInfo ============
describe('getPortablePythonInfo 便携版存在性', () => {
  afterEach(() => vi.restoreAllMocks())

  it('便携版已下载：返回 exists=true', () => {
    vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true } as unknown as fs.Stats)
    const info = getPortablePythonInfo()
    expect(info.exists).toBe(true)
    expect(info.path).toBeTruthy()
  })

  it('便携版未下载：返回 exists=false', () => {
    vi.spyOn(fs, 'statSync').mockImplementation(() => {
      throw new Error('ENOENT')
    })
    const info = getPortablePythonInfo()
    expect(info.exists).toBe(false)
    expect(info.path).toBeTruthy()
  })
})

// ============ existingPortablePythonExe ============
describe('existingPortablePythonExe 缺失 symlink 兜底', () => {
  let origPlatform: string
  beforeEach(() => { origPlatform = process.platform })
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
    vi.restoreAllMocks()
  })

  it('POSIX：canonical（bin/python3）存在时直接返回', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    const canonical = portablePythonExe()
    vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true } as unknown as fs.Stats)
    expect(existingPortablePythonExe()).toBe(canonical)
  })

  it('POSIX：python3 symlink 缺失时回退 bin/ 下真实的 python3.x（版本号新者优先）', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    const canonical = portablePythonExe()
    const binDir = path.dirname(canonical)
    const real311 = path.join(binDir, 'python3.11')
    const real312 = path.join(binDir, 'python3.12')
    vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike) => {
      const s = String(p)
      if (s === canonical) throw new Error('悬空 symlink')
      if (s === real311 || s === real312) return { isFile: () => true }
      throw new Error('ENOENT')
    }) as typeof fs.statSync)
    vi.spyOn(fs, 'readdirSync').mockImplementation(((d: fs.PathLike) => {
      if (String(d) === binDir) {
        return [
          { name: 'python3.11', isFile: () => true, isDirectory: () => false },
          { name: 'python3.12', isFile: () => true, isDirectory: () => false }
        ] as unknown as fs.Dirent<string>[]
      }
      throw new Error('ENOENT')
    }) as unknown as typeof fs.readdirSync)
    expect(existingPortablePythonExe()).toBe(real312)
  })

  it('POSIX：候选里混入悬空 symlink / 目录名不匹配时被剔除', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    const canonical = portablePythonExe()
    const binDir = path.dirname(canonical)
    const real312 = path.join(binDir, 'python3.12')
    vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike) => {
      const s = String(p)
      if (s === real312) return { isFile: () => true }
      throw new Error('悬空/缺失')
    }) as typeof fs.statSync)
    vi.spyOn(fs, 'readdirSync').mockImplementation(((d: fs.PathLike) => {
      if (String(d) === binDir) {
        return [
          { name: 'python3', isFile: () => true, isDirectory: () => false }, // 悬空 symlink
          { name: 'python3.12', isFile: () => true, isDirectory: () => false },
          { name: 'pyvenv.cfg', isFile: () => true, isDirectory: () => false } // 名字不匹配
        ] as unknown as fs.Dirent<string>[]
      }
      throw new Error('ENOENT')
    }) as unknown as typeof fs.readdirSync)
    expect(existingPortablePythonExe()).toBe(real312)
  })

  it('POSIX：bin 目录缺失 / 无候选：返回 null', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    vi.spyOn(fs, 'statSync').mockImplementation(() => {
      throw new Error('ENOENT')
    })
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw new Error('ENOENT')
    })
    expect(existingPortablePythonExe()).toBeNull()
  })

  it('Windows：canonical 缺失直接返回 null，不扫描 bin 目录', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    vi.spyOn(fs, 'statSync').mockImplementation(() => {
      throw new Error('ENOENT')
    })
    const readdir = vi.spyOn(fs, 'readdirSync')
    expect(existingPortablePythonExe()).toBeNull()
    expect(readdir).not.toHaveBeenCalled()
  })
})

// ============ downloadPortablePython ============
describe('downloadPortablePython 不支持平台快速失败', () => {
  let origPlatform: string
  beforeEach(() => { origPlatform = process.platform })
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
  })

  it('平台无 triple：抛「不支持的平台」', async () => {
    Object.defineProperty(process, 'platform', { value: 'mythical', configurable: true })
    await expect(downloadPortablePython()).rejects.toThrow('不支持的平台')
  })

  it('并发调用共享同一次下载 Promise（手动 IPC 与自动配置不会互相删目录）', async () => {
    Object.defineProperty(process, 'platform', { value: 'mythical', configurable: true })
    const p1 = downloadPortablePython()
    const p2 = downloadPortablePython()
    expect(p2).toBe(p1)
    await expect(p1).rejects.toThrow('不支持的平台')
    await expect(p2).rejects.toThrow('不支持的平台')
    // 失败后锁已释放，下一次调用拿到新 Promise，不会永久卡住
    const p3 = downloadPortablePython()
    expect(p3).not.toBe(p1)
    await expect(p3).rejects.toThrow('不支持的平台')
  })
})

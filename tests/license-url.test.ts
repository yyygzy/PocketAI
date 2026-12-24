// M2：激活服务器地址强制 HTTPS（仅回环允许 http）+ 卡密 POST 禁止重定向
import { describe, it, expect, vi, afterEach } from 'vitest'
import { safeFetchResponse } from '../src/main/net/safe-fetch'

const mocks = vi.hoisted(() => ({ safeFetchResponse: vi.fn() }))
vi.mock('../src/main/net/safe-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/net/safe-fetch')>()
  return { ...actual, safeFetchResponse: mocks.safeFetchResponse }
})

const mockSafeFetchResponse = vi.mocked(safeFetchResponse)
const ORIGINAL = process.env['POCKETAI_LICENSE_URL']

async function loadConfig(env?: string) {
  vi.resetModules()
  if (env === undefined) delete process.env['POCKETAI_LICENSE_URL']
  else process.env['POCKETAI_LICENSE_URL'] = env
  return import('../src/main/license/server-config')
}

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env['POCKETAI_LICENSE_URL']
  else process.env['POCKETAI_LICENSE_URL'] = ORIGINAL
  mockSafeFetchResponse.mockReset()
})

describe('激活服务器地址（server-config）', () => {
  it('未设置环境变量 → 本机开发默认值', async () => {
    const { ACTIVATION_BASE_URL } = await loadConfig()
    expect(ACTIVATION_BASE_URL).toBe('http://127.0.0.1:8787')
  })

  it('正式域名 https → 放行', async () => {
    const { ACTIVATION_BASE_URL } = await loadConfig('https://license.example.com/')
    expect(ACTIVATION_BASE_URL).toBe('https://license.example.com')
  })

  it('本机回环 http → 保留本地开发可用性', async () => {
    const { ACTIVATION_BASE_URL } = await loadConfig('http://localhost:8787')
    expect(ACTIVATION_BASE_URL).toBe('http://localhost:8787')
  })

  it('公网 http 与畸形地址 → 导入即抛错，拒绝启动', async () => {
    await expect(loadConfig('http://license.example.com')).rejects.toThrow(/https/)
    await expect(loadConfig('file:///etc/passwd')).rejects.toThrow()
  })

  it('127.evil.com 不是回环 IP：明文 http 必须拒绝；127.0.0.2 仍放行（V4-Iter-579）', async () => {
    await expect(loadConfig('http://127.evil.com:8787')).rejects.toThrow(/https/)
    const { ACTIVATION_BASE_URL } = await loadConfig('http://127.0.0.2:8787')
    expect(ACTIVATION_BASE_URL).toBe('http://127.0.0.2:8787')
  })
})

describe('卡密请求（activation-client）', () => {
  it('POST maxRedirects:0，不跟随跳转到内网/明文端点', async () => {
    vi.resetModules()
    process.env['POCKETAI_LICENSE_URL'] = 'https://license.example.com'
    vi.doMock('../src/main/license/license', () => ({
      licenseService: { loadFromString: () => ({ valid: true }) }
    }))
    mockSafeFetchResponse.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, license: 'LICENSE-TEXT' }), { status: 200 })
    )
    const { activateOnline } = await import('../src/main/license/activation-client')
    await activateOnline('CARD-1234', 'fingerprint')
    // 只有一次出网调用：302 未被跟随（不会跳到内网/明文端点）
    expect(mockSafeFetchResponse).toHaveBeenCalledTimes(1)
    expect(mockSafeFetchResponse.mock.calls[0]![1]).toMatchObject({
      method: 'POST',
      maxRedirects: 0
    })
  })
})

// V4-Iter-576 加固回归：
// 1) 截断的敏感 JSON 字符串值（缺闭合引号）仍打码，不把密钥明文落库
// 2) deriveOutputPath 碰撞次数封顶，不在同步主进程无限循环
// 3) 非有限数（1e400 / .inf）不再绕过安全整数闸门
// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const H = vi.hoisted(() => ({ collide: false }))

vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof import('node:fs')>()
  const base = (actual as { default?: typeof actual }).default ?? actual
  const existsSync = ((p: unknown) => {
    if (H.collide && String(p).includes('_optimized')) return true
    return (base.existsSync as (p: unknown) => boolean)(p)
  }) as typeof base.existsSync
  return { ...actual, default: { ...base, existsSync }, existsSync }
})

vi.mock('sharp', () => {
  class FakePipe {
    resize(): this { return this }
    png(): this { return this }
    toBuffer(): Promise<Buffer> { return Promise.resolve(Buffer.from('fake-image-bytes')) }
    metadata(): Promise<{ width: number; height: number; format: string }> {
      return Promise.resolve({ width: 2, height: 2, format: 'png' })
    }
  }
  const sharp = (_input: unknown): FakePipe => new FakePipe()
  return { default: sharp }
})

import { redactSecretsInText } from '../src/main/security/audit-redact'
import { runImageProcess } from '../src/main/tools/image-process'
import { convertFormat } from '../src/main/tools/format-convert'

afterEach(() => {
  H.collide = false
})

describe('audit-redact — 未闭合敏感 JSON 字符串值也必须打码（V4-Iter-576）', () => {
  it('{"api_key":"hunter2 不留密钥明文', () => {
    const out = redactSecretsInText('{"api_key":"hunter2')
    expect(out).toBe('{"api_key":"[redacted]"')
    expect(out).not.toContain('hunter2')
  })

  it('非敏感键的未闭合字符串值原样收尾', () => {
    expect(redactSecretsInText('{"name":"Alice')).toBe('{"name":"Alice')
  })

  it('闭合的敏感 JSON 值契约不变', () => {
    expect(redactSecretsInText('{"api_key":"hunter2","q":"天气"}')).toBe(
      '{"api_key":"[redacted]","q":"天气"}'
    )
  })
})

describe('image-process — 输出路径碰撞封顶（V4-Iter-576）', () => {
  it('超过 1000 个 _optimized 同名文件时报 [IMAGE_INVALID]，不无限循环', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketai-img-576-'))
    try {
      const input = path.join(dir, 'in.png')
      fs.writeFileSync(input, Buffer.from('src'))
      H.collide = true
      await expect(runImageProcess({ input, operations: [{ type: 'resize', width: 10 }] })).rejects.toThrow(
        /\[IMAGE_INVALID\] 输出路径冲突过多/
      )
    } finally {
      H.collide = false
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('format-convert — 非有限数不得绕过安全整数闸门（V4-Iter-576）', () => {
  it('JSON 输入 1e400 解析成 Infinity 时抛 [FORMAT_UNSAFE_INTEGER]', () => {
    expect(() => convertFormat({ from: 'json', to: 'yaml', input: '{"a":1e400}' })).toThrow(
      /\[FORMAT_UNSAFE_INTEGER\]/
    )
  })

  it('YAML 输入 .inf 解析成 Infinity 时抛 [FORMAT_UNSAFE_INTEGER]', () => {
    expect(() => convertFormat({ from: 'yaml', to: 'json', input: 'a: .inf\n' })).toThrow(
      /\[FORMAT_UNSAFE_INTEGER\]/
    )
  })

  it('普通有限小数与超安全整数仍按原口径', () => {
    expect(JSON.parse(convertFormat({ from: 'yaml', to: 'json', input: 'a: 1.5\n' }).output)).toEqual({ a: 1.5 })
    expect(() => convertFormat({ from: 'json', to: 'yaml', input: '{"a":9007199254740993}' })).toThrow(
      /\[FORMAT_UNSAFE_INTEGER\]/
    )
  })
})

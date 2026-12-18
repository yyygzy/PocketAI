// 文件上传：FileReader 原生 base64、上传中禁用入口并显示进度、防重复触发
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { screen, fireEvent, act, waitFor } from '@testing-library/react'
import { mountWithProviders, stubPocketai } from './helpers/renderer'
import { FilesModule } from '../src/renderer/src/modules/files/FilesModule'
import { zh } from '../src/renderer/src/i18n/zh'

const L = (key: string): string => (zh as unknown as Record<string, string>)[key]!

let uploadFile: ReturnType<typeof vi.fn<(dir: string, name: string, base64: string) => Promise<{ ok: boolean }>>>
let resolveUpload: ((v: { ok: boolean }) => void) | null

beforeEach(() => {
  resolveUpload = null
  uploadFile = vi.fn(
    () =>
      new Promise<{ ok: boolean }>((resolve) => {
        resolveUpload = resolve
      })
  )
  localStorage.clear()
  stubPocketai({
    listFiles: () => [],
    getPaths: () => ({ dataDir: 'data' }),
    uploadFile
  })
  mountWithProviders(<FilesModule />)
})

const pickFile = (name: string, content: string): void => {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  const file = new File([content], name, { type: 'text/plain' })
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  fireEvent.change(input)
}

describe('文件上传：进度、禁用与防重复', () => {
  it('用 FileReader 转 base64 上传；上传中禁用入口并显示进度；完成后提示', async () => {
    pickFile('a.txt', 'hello')
    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1)
      expect(screen.getByText(/正在上传 a\.txt（1\/1）/)).toBeTruthy()
    })
    const btn = screen.getByRole('button', { name: new RegExp(L('fm.upload')) }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)

    const [dir, name, b64] = uploadFile.mock.calls[0]!
    expect(dir).toBe('')
    expect(name).toBe('a.txt')
    expect(b64).toBe(Buffer.from('hello').toString('base64'))

    await act(async () => {
      resolveUpload?.({ ok: true })
    })
    await screen.findByText(L('fm.uploadDone'))
    expect((screen.getByRole('button', { name: new RegExp(L('fm.upload')) }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('上传未完成时再次选择文件 ⇒ 不重复触发', async () => {
    pickFile('a.txt', 'one')
    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1)
      expect(screen.getByText(/正在上传 a\.txt/)).toBeTruthy()
    })
    pickFile('b.txt', 'two')
    await act(async () => {
      await Promise.resolve()
    })
    expect(uploadFile).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolveUpload?.({ ok: true })
    })
    await screen.findByText(L('fm.uploadDone'))
  })
})

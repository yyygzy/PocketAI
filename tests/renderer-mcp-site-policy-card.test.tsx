// @vitest-environment jsdom
// B：MCP 站点级出网限制卡片（渲染层）
//
// 钉三件事：① 读回即如实上屏（收紧态 + 清单）；② 保存时把"勾选→allowOtherHosts"翻对、
// 空行不当条目；③ 保存失败要常驻点名，不能"点了保存什么都没发生"。
import { describe, it, expect, vi } from 'vitest'
import { act, screen } from '@testing-library/react'
import { stubPocketai, pocketaiCalls, mountWithProviders } from './helpers/renderer'
import { McpSitePolicyCard } from '../src/renderer/src/modules/agent/mcp/McpSitePolicyCard'

async function mountCard(over: Record<string, (...a: any[]) => unknown> = {}) {
  stubPocketai({
    getMcpSitePolicy: () => ({ allowedHosts: [], allowOtherHosts: true }),
    ...over
  })
  const notify = vi.fn()
  const r = mountWithProviders(<McpSitePolicyCard notify={notify} />)
  await act(async () => {})
  return { ...r, notify }
}

describe('McpSitePolicyCard', () => {
  it('读回严格策略：勾选态与域名清单如实上屏，并说明 stdio 拦不到', async () => {
    await mountCard({
      getMcpSitePolicy: () => ({ allowedHosts: ['api.example.com', 'localhost'], allowOtherHosts: false })
    })
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByTestId('mcp-site-policy-hosts') as HTMLTextAreaElement).value).toBe(
      'api.example.com\nlocalhost'
    )
    expect(screen.getByText(/stdio 子进程/)).toBeTruthy()
  })

  it('保存：勾选=只允许清单内，空行被剔除，成功后提示并回填归一化结果', async () => {
    const setCalls: unknown[] = []
    const { notify } = await mountCard({
      setMcpSitePolicy: (policy: unknown) => {
        setCalls.push(policy)
        return { allowedHosts: ['api.example.com'], allowOtherHosts: false }
      }
    })
    const box = screen.getByRole('checkbox') as HTMLInputElement
    await act(async () => {
      box.click()
    })
    await act(async () => {
      const ta = screen.getByTestId('mcp-site-policy-hosts') as HTMLTextAreaElement
      // 直接改受控值：两行域名 + 一个空行
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(ta, 'API.example.com\n\n')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      screen.getByRole('button', { name: '保存' }).click()
    })
    expect(setCalls).toEqual([{ allowedHosts: ['API.example.com'], allowOtherHosts: false }])
    expect(notify).toHaveBeenCalledWith('站点限制已保存')
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByTestId('mcp-site-policy-hosts') as HTMLTextAreaElement).value).toBe(
      'api.example.com'
    )
  })

  // V4-Iter-621：读失败的两条尾巴——①reject/同步抛侧原先只进 console，卡片把默认值当真实设置摆着；
  // ②读不到时「保存」仍可点，一按就把「空清单＋放行所有主机」写回，抹掉真实的严格域名清单。
  it('读失败（reject）：卡片点名「这是默认值」，且保存禁用——不许把默认值写回成设置', async () => {
    await mountCard({
      getMcpSitePolicy: () => Promise.reject(new Error('通道断了'))
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('站点级出网限制')
    expect(alert.textContent).toContain('通道断了')
    const saveBtn = screen.getByRole('button', { name: '保存' }) as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    await act(async () => {
      saveBtn.click()
    })
    expect(pocketaiCalls().some((c) => c.fn === 'setMcpSitePolicy')).toBe(false)
  })

  it('通道缺失（同步抛）：不带崩整张卡，同样留下「读不到」点名', async () => {
    await mountCard({
      getMcpSitePolicy: () => {
        throw new Error('桥没这根通道')
      }
    })
    expect(screen.getByRole('alert').textContent).toContain('桥没这根通道')
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('保存失败：主进程原因常驻显示（不是静默吞掉），也不冒充已保存', async () => {
    const { notify } = await mountCard({
      setMcpSitePolicy: () => ({ ok: false, error: '域名格式无效：http://' })
    })
    await act(async () => {
      screen.getByRole('button', { name: '保存' }).click()
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('域名格式无效：http://')
    expect(notify).not.toHaveBeenCalled()
    expect(pocketaiCalls().some((c) => c.fn === 'setMcpSitePolicy')).toBe(true)
  })
})

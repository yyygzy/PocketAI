// .mcpb 插件包安装弹窗（U-06 批次①，批次③接入包级验签展示）
//
// 两段式：inspectMcpb（主进程读 manifest 回预览数据）→ 用户填 user_config → installMcpb。
// manifest 的 tools/prompts 是作者**自申报**清单，运行时不强制——这里必须按「自报」口径
// 呈现，不能说成「该包只有这些工具」。信任等级三态（批次③）：
//  · verified   —— 包级签名在本地信任库验过 → 绿色展示 keyId+指纹；
//  · untrusted  —— 包带签名信封但签名者不在信任库 → 黄色明示「未验证来源」；
//  · unsigned   —— 无信封 → 原有的未知来源固定警告。
// invalid（信封损坏/内容被改/签名不符）在主进程 inspect 阶段就 fail-closed 拒绝，
// 预览页根本不会出现。
import React, { useEffect, useState } from 'react'
import { useI18n } from '../../../i18n'
import { useToast } from '../../../components/ToastProvider'
import type { McpbManifest, McpbUserConfigField } from '../../../../../shared/mcpb'
import type { McpbSignatureResult } from '../../../../../main/mcp/mcpb-signature'
import { errText } from '../../../utils/error'

interface InspectResult {
  ok: true
  /** SEC-6：inspect 签发的一次性路径令牌（路径本体只留主进程内存） */
  pathToken: string
  fileBytes: number
  manifest: McpbManifest
  platformSupported: boolean
  previewLaunch: string
  warnings: string[]
  /** 包级验签结论；invalid 在主进程 inspect 阶段已 fail-closed 拒绝，到这里只会有三态 */
  signature: McpbSignatureResult
}

interface Props {
  onClose: () => void
  onInstalled: () => Promise<void>
  /** 面板级拖入（U-06 补全）：把 OS 拖入的 .mcpb File 直接交给弹窗自动 inspect，复用同一预览确认流 */
  droppedFile?: File | null
  /** 初始 droppedFile 已被读取一次后通知父级清空，避免关掉重开重复触发 */
  onDropConsumed?: () => void
}

/** 只接管文件拖拽；拖动选中的文本进输入框时不要 preventDefault（无 types 的旧环境按文件拖拽处理） */
function isFileDrag(e: React.DragEvent): boolean {
  const types = (e.dataTransfer as DataTransfer | null)?.types
  return !types || Array.from(types).includes('Files')
}

type InstallResult = {
  ok: true
  serverName: string
  bundleDir: string
  launch: { command: string; args: string[]; env: Record<string, string> }
  warnings: string[]
}

/** 表单值统一按字符串收集（number/boolean 安装时由主进程归一） */
type FormValues = Record<string, string>

function FieldInput({
  field,
  value,
  onChange
}: {
  field: McpbUserConfigField
  value: string
  onChange: (v: string) => void
}) {
  const { t } = useI18n()
  if (field.type === 'boolean') {
    return (
      <label className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={value === 'true'}
          onChange={(e) => onChange(e.target.checked ? 'true' : 'false')}
        />
        <span className="text-[var(--color-text-muted)]">{field.description}</span>
      </label>
    )
  }
  if (field.type === 'number') {
    return (
      <input
        className="input text-xs w-full"
        type="number"
        value={value}
        min={field.min}
        max={field.max}
        onChange={(e) => onChange(e.target.value)}
        data-testid={`mcp-mcpb-field-${field.type}`}
      />
    )
  }
  if (field.multiple) {
    return (
      <>
        <textarea
          className="input font-mono text-xs w-full min-h-[56px]"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={t('agent.mcpbMultipleHint')}
          spellCheck={false}
        />
        <div className="text-[10px] text-[var(--color-text-muted)]">{t('agent.mcpbMultipleHint')}</div>
      </>
    )
  }
  // string / directory / file：批次①统一文本框（原生目录选择器后续批次补）
  return (
    <>
      <input
        className="input font-mono text-xs w-full"
        type={field.sensitive ? 'password' : 'text'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        spellCheck={false}
        autoComplete="off"
      />
      {(field.type === 'directory' || field.type === 'file') && (
        <div className="text-[10px] text-[var(--color-text-muted)]">{t('agent.mcpbPathHint')}</div>
      )}
    </>
  )
}

export const McpMcpbModal: React.FC<Props> = ({
  onClose,
  onInstalled,
  droppedFile = null,
  onDropConsumed
}) => {
  const { t } = useI18n()
  const toast = useToast()
  const [inspecting, setInspecting] = useState(false)
  const [inspected, setInspected] = useState<InspectResult | null>(null)
  const [values, setValues] = useState<FormValues>({})
  const [installing, setInstalling] = useState(false)
  const [result, setResult] = useState<InstallResult | null>(null)
  const [dragging, setDragging] = useState(false)

  /** 把 inspect 预览结果写入状态并预填 user_config（选择文件与拖入共用） */
  const applyInspection = (r: InspectResult) => {
    setInspected(r)
    const init: FormValues = {}
    for (const [k, f] of Object.entries(r.manifest.userConfig)) {
      if (f.default !== undefined && !f.sensitive) init[k] = Array.isArray(f.default) ? f.default.join('\n') : String(f.default)
      else init[k] = ''
    }
    setValues(init)
  }

  const handlePick = async () => {
    setInspecting(true)
    setResult(null)
    try {
      const r = await window.pocketai.inspectMcpb()
      if (!r.ok) {
        toast.error(r.error)
        return
      }
      // 'canceled' 变体没有 manifest；用 in 判断让 TS 把 r 收窄到预览结果
      if (!('manifest' in r)) return
      applyInspection(r)
    } catch (e) {
      toast.error(errText(e, t('common.unknownError')))
    } finally {
      setInspecting(false)
    }
  }

  /** 拖入文件读取（弹窗内拖拽与面板级拖入共用）：只把 File 交给 preload，不读路径、不读字节（SEC-6） */
  const runDroppedInspect = async (file: File) => {
    setInspecting(true)
    setResult(null)
    try {
      const r = await window.pocketai.inspectDroppedMcpb(file)
      if (!r.ok) {
        toast.error(r.error)
        return
      }
      applyInspection(r)
    } catch (err) {
      toast.error(errText(err, t('common.unknownError')))
    } finally {
      setInspecting(false)
    }
  }

  // 面板级拖入：挂载/收到新 File 时自动读取（父级随即清空 droppedFile，只触发一次）
  useEffect(() => {
    if (!droppedFile) return
    onDropConsumed?.()
    setDragging(false)
    void runDroppedInspect(droppedFile)
    // runDroppedInspect 每次渲染都是新函数，这里只按传入的 File 身份触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [droppedFile])

  /** U-06 拖入即安装：只把 OS 拖入的 File 交给 preload，不读路径、不读字节（SEC-6） */
  const handleDrop = async (e: React.DragEvent) => {
    if (!isFileDrag(e)) return
    e.preventDefault()
    setDragging(false)
    if (inspecting) return
    const files = Array.from(e.dataTransfer.files ?? [])
    // 多个文件一起拖入时优先挑 .mcpb，别让排在前面的杂文件白白浪费一次拖入
    const file = files.find((f) => f.name.toLowerCase().endsWith('.mcpb')) ?? files[0]
    if (!file) return
    await runDroppedInspect(file)
  }

  const handleInstall = async () => {
    if (!inspected || installing) return
    setInstalling(true)
    try {
      const r = await window.pocketai.installMcpb(inspected.pathToken, values)
      if (!r.ok) {
        toast.error(r.error)
        return
      }
      setResult(r)
      await onInstalled()
      toast.success(t('agent.mcpbInstalled', { name: r.serverName }))
    } catch (e) {
      toast.error(errText(e, t('common.unknownError')))
    } finally {
      setInstalling(false)
    }
  }

  const m = inspected?.manifest
  const entries = m ? Object.entries(m.userConfig) : []

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-overlay)]" onClick={onClose}>
      <div
        className={`bg-[var(--color-bg-elevated)] border rounded-[var(--radius-lg)] shadow-[var(--shadow-soft)] w-[620px] max-w-[95vw] max-h-[90vh] flex flex-col ${
          dragging ? 'border-[var(--color-accent)] ring-2 ring-[var(--color-accent)]' : 'border-[var(--color-border)]'
        }`}
        onClick={(e) => e.stopPropagation()}
        onDragEnter={(e) => { if (!isFileDrag(e)) return; e.preventDefault(); setDragging(true) }}
        onDragOver={(e) => { if (!isFileDrag(e)) return; e.preventDefault(); setDragging(true) }}
        onDragLeave={(e) => { if (!isFileDrag(e)) return; e.preventDefault(); if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false) }}
        onDrop={(e) => void handleDrop(e)}
        data-testid="mcp-mcpb-modal"
      >
        <div className="p-4 border-b border-[var(--color-border)] flex items-center justify-between">
          <h3 className="text-sm font-semibold">{t('agent.mcpbTitle')}</h3>
          <button className="text-[var(--color-text-muted)] hover:text-[var(--color-text)]" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="p-4 space-y-3 overflow-y-auto">
          {!inspected && (
            <div className="space-y-3">
              <p className="text-[11px] text-[var(--color-text-muted)]">{t('agent.mcpbHint')}</p>
              <button
                className="btn-primary w-full"
                onClick={() => void handlePick()}
                disabled={inspecting}
                data-testid="mcp-mcpb-pick"
              >
                {inspecting ? t('agent.mcpbInspecting') : t('agent.mcpbPick')}
              </button>
              <div
                className={`rounded border border-dashed p-3 text-center text-[11px] transition-colors ${
                  dragging
                    ? 'border-[var(--color-accent)] text-[var(--color-accent)]'
                    : 'border-[var(--color-border)] text-[var(--color-text-muted)]'
                }`}
                data-testid="mcp-mcpb-dropzone"
              >
                {t('agent.mcpbDropHint')}
              </div>
            </div>
          )}

          {m && inspected && !result && (
            <div className="space-y-3" data-testid="mcp-mcpb-preview">
              <div>
                <div className="text-sm font-semibold">
                  {m.displayName} <span className="text-[var(--color-text-muted)] text-xs">v{m.version}</span>
                </div>
                <div className="text-[11px] text-[var(--color-text-muted)]">
                  {t('agent.mcpbAuthor', { author: m.author.name })}
                  {m.author.email ? ` · ${m.author.email}` : ''}
                </div>
                <div className="text-xs mt-1">{m.description}</div>
                {m.longDescription && (
                  <div className="text-[11px] text-[var(--color-text-muted)] mt-1 whitespace-pre-wrap line-clamp-6">
                    {m.longDescription}
                  </div>
                )}
              </div>

              {!inspected.platformSupported && (
                <div className="rounded border border-[var(--color-danger)] p-2 text-[11px] text-[var(--color-danger)]">
                  {t('agent.mcpbPlatformMismatch')}
                </div>
              )}

              {/* 信任等级（批次③三态）：verified 绿 / untrusted 黄 / unsigned 未知来源 */}
              {inspected.signature.status === 'verified' ? (
                <div
                  className="rounded border border-[var(--color-success)] p-2 text-[11px] text-[var(--color-success)]"
                  data-testid="mcp-mcpb-sig-verified"
                >
                  {t('agent.mcpbSigVerified', {
                    keyId: inspected.signature.keyId ?? '',
                    fp: (inspected.signature.fingerprint ?? '').slice(0, 16)
                  })}
                </div>
              ) : inspected.signature.status === 'untrusted' ? (
                <div
                  className="rounded border border-[var(--color-warning)] p-2 text-[11px] text-[var(--color-warning)]"
                  data-testid="mcp-mcpb-sig-untrusted"
                >
                  {t('agent.mcpbSigUntrusted', { keyId: inspected.signature.keyId ?? '' })}
                </div>
              ) : (
                <div className="rounded border border-[var(--color-warning)] p-2 text-[11px] text-[var(--color-warning)]">
                  {t('agent.mcpbUntrustedWarning')}
                </div>
              )}

              {/* SEC-2：装完点启动会执行的命令行预览，原样摊开 */}
              <div>
                <div className="text-[11px] font-medium mb-1">{t('agent.mcpbLaunchHeader')}</div>
                <div className="font-mono text-[10px] text-[var(--color-text-muted)] break-all rounded border border-[var(--color-border)] p-2">
                  {inspected.previewLaunch}
                </div>
              </div>

              {m.tools.length > 0 && (
                <div>
                  <div className="text-[11px] font-medium mb-1">{t('agent.mcpbToolsHeader')}</div>
                  <div className="space-y-0.5">
                    {m.tools.map((tool) => (
                      <div key={tool.name} className="text-[10px]">
                        <span className="font-mono">{tool.name}</span>
                        {tool.description && (
                          <span className="text-[var(--color-text-muted)]"> — {tool.description}</span>
                        )}
                      </div>
                    ))}
                  </div>
                  <div className="text-[10px] text-[var(--color-text-muted)] mt-0.5">{t('agent.mcpbToolsDisclaimer')}</div>
                </div>
              )}

              {entries.length > 0 && (
                <div className="space-y-2">
                  <div className="text-[11px] font-medium">{t('agent.mcpbConfigHeader')}</div>
                  {entries.map(([key, field]) => (
                    <div key={key} className="space-y-1">
                      <div className="text-xs">
                        {field.title}
                        {field.required && <span className="text-[var(--color-danger)]"> *</span>}
                        {field.sensitive && (
                          <span className="text-[var(--color-text-muted)] text-[10px]"> ({t('agent.mcpbSensitive')})</span>
                        )}
                      </div>
                      <FieldInput
                        field={field}
                        value={values[key] ?? ''}
                        onChange={(v) => setValues((prev) => ({ ...prev, [key]: v }))}
                      />
                    </div>
                  ))}
                </div>
              )}

              {inspected.warnings.length > 0 && (
                <div className="text-[10px] text-[var(--color-warning)]">{inspected.warnings.join('；')}</div>
              )}
            </div>
          )}

          {result && (
            <div className="space-y-1 rounded border border-[var(--color-border)] p-2 text-[11px]" data-testid="mcp-mcpb-install-result">
              <div className="text-[var(--color-success)]">{t('agent.mcpbInstalled', { name: result.serverName })}</div>
              <div className="text-[var(--color-text-muted)]">{t('agent.mcpbLaunchHeader')}</div>
              <div className="font-mono text-[10px] break-all">
                {result.launch.command} {result.launch.args.join(' ')}
              </div>
              {result.warnings.length > 0 && (
                <div className="text-[var(--color-warning)]">{result.warnings.join('；')}</div>
              )}
              <div className="text-[var(--color-text-muted)]">{t('agent.mcpbInstallDoneHint')}</div>
            </div>
          )}
        </div>
        <div className="p-4 border-t border-[var(--color-border)] flex gap-2 justify-end">
          {result ? (
            <button className="btn-primary" onClick={onClose}>
              {t('common.close')}
            </button>
          ) : inspected ? (
            <>
              <button className="btn-ghost" onClick={() => setInspected(null)}>
                {t('agent.mcpbBack')}
              </button>
              <button
                className="btn-primary"
                onClick={() => void handleInstall()}
                disabled={installing || !inspected.platformSupported}
                data-testid="mcp-mcpb-install"
              >
                {installing ? t('agent.mcpbInstalling') : t('agent.mcpbInstallConfirm')}
              </button>
            </>
          ) : (
            <button className="btn-ghost" onClick={onClose}>
              {t('common.cancel')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

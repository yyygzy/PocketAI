// 知识库模块：KB 列表 / 创建编辑 / 文档管理 / 分块预览 / 检索测试
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type {
  KnowledgeBase,
  KbDocument,
  KbChunk,
  KbIngestStatus,
  KbReindexNotice,
  KbSaveResult,
  KbSource,
  RetrievedChunk,
  RetrievalDiagnostics,
  RetrievalLogRecord,
  RetrievalLogSource,
  ProviderRecord
} from '../../../../shared/types'
import { BUILTIN_EMBED_PROVIDER_ID, BUILTIN_EMBED_MODEL } from '../../../../shared/types'
import { mustSkipCloudEmbedding } from '../../../../shared/kb-privacy'
import KbAskPanel from './KbAskPanel'
import { KbAskRoam } from './KbAskRoam'
import { consumePendingSourceJump, KB_SOURCE_JUMP_EVENT } from './source-jump'
import { similarityStats, fmtSim } from './sim-stats'
import { DocBatchBar } from './DocBatchBar'
import { KbEvalPanel } from './KbEvalPanel'
import { cullStale, selectByMode, toggleSelected } from './doc-batch'
import { consumePendingKb, OPEN_KB_EVENT } from '../../utils/palette-nav'
import { useI18n } from '../../i18n'
import { useToast } from '../../components/ToastProvider'
import { hasIpcFailed, ipcFailText, logIpcError } from '../../utils/ipc'
import { errText } from '../../utils/error'
import { useConfirm } from '../../components/ConfirmDialog'
import { LoadFailNotice } from '../../components/LoadFailNotice'
import { Select } from '../../components/Select'

/** 时间展示（抓取/扫描时间）：跟随系统区域设置，不额外引入日期库 */
const fmtTime = (ms: number): string => new Date(ms).toLocaleString()

/** 本地模型（Ollama / 本机 OpenAI 兼容端点）跑检索改写或重排会明显拖慢检索 */
const isLocalProvider = (p: ProviderRecord | undefined): boolean =>
  !!p && (p.type === 'ollama' || /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(p.baseUrl))

export const KnowledgeModule: React.FC = () => {
  const { t } = useI18n()
  const [kbs, setKbs] = useState<KnowledgeBase[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [mode, setMode] = useState<'detail' | 'create' | 'roam'>('detail')
  /** 来源跳转待定位目标（聊天/KB 问答来源块 → 本模块定位分块） */
  const [jumpFocus, setJumpFocus] = useState<{ docId: string; seq: number } | null>(null)
  /** 跨库漫游跳转目标会话 id（KbDetail 消费后清空） */
  const [askJumpId, setAskJumpId] = useState<string | null>(null)
  // §254：这一读失败时以前只剩空态那句「还没有知识库」，把"没读到"演成"真没有"（闸门第四面）
  const [kbsErr, setKbsErr] = useState<string | null>(null)
  // KB 升级阶段 1：配置变更重建提示（按 kbId 归属，交给详情页显示；切库不串台）
  const [reindexNotice, setReindexNotice] = useState<KbReindexNotice | null>(null)
  // 路线④深化：隐私开关开着时，配云端 embedding 的库只剩关键词召回、且新文档无法入库。
  // 这件事原先只在表单里说，用户不点进表单就看不见 ⇒ 在库清单上直接点出来。
  const [privacyLocalEnabled, setPrivacyLocalEnabled] = useState(false)
  useEffect(() => {
    window.pocketai
      .getUsageBudget()
      .then((s) => {
        if (hasIpcFailed(s)) return
        setPrivacyLocalEnabled(s?.routePrivacyLocalEnabled === true)
      })
      .catch((e: unknown) => {
        // 读不到配置按关闭处理：不点标记，也不谎报"已开启"
        logIpcError('kb.getUsageBudget', e)
      })
  }, [])

  // 右侧滚动容器 ref + 可测高度：文档列表窗口化只在行数够多且高度可测时启用。
  // jsdom / 未挂载时 clientHeight=0 ⇒ 走全量渲染，现有按 index 取按钮的用例不受影响。
  const scrollBoxRef = useRef<HTMLDivElement>(null)
  const [viewportHeight, setViewportHeight] = useState(0)
  useEffect(() => {
    const el = scrollBoxRef.current
    if (!el) return
    const update = () => setViewportHeight(el.clientHeight)
    update()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const load = useCallback(
    () =>
      window.pocketai
        .listKnowledgeBases()
        .then((v) => {
          if (hasIpcFailed(v)) {
            setKbsErr(ipcFailText(v, t('common.unknownError')))
            return
          }
          setKbsErr(null)
          setKbs(v)
        })
        .catch((e: unknown) => {
          setKbsErr(errText(e, t('common.unknownError')))
          logIpcError('kb.list', e)
        }),
    [t]
  )
  useEffect(() => {
    load()
  }, [load])

  // 来源跳转：已挂载时即时消费事件；未挂载场景由 App 切模块后从 pending 消费
  useEffect(() => {
    const consume = (d: { kbId: string; docId: string; seq: number }) => {
      setMode('detail')
      setSelectedId(d.kbId)
      setJumpFocus({ docId: d.docId, seq: d.seq })
    }
    const handler = () => {
      const d = consumePendingSourceJump()
      if (d) consume(d)
    }
    window.addEventListener(KB_SOURCE_JUMP_EVENT, handler)
    const pending = consumePendingSourceJump()
    if (pending) consume(pending)
    return () => window.removeEventListener(KB_SOURCE_JUMP_EVENT, handler)
  }, [])

  // 命令面板：打开指定知识库（已挂载即时消费；未挂载由 pending 兜底）
  useEffect(() => {
    const openKb = (kbId: string) => {
      setMode('detail')
      setSelectedId(kbId)
    }
    const handler = (e: Event) => {
      const kbId = (e as CustomEvent<{ kbId: string }>).detail?.kbId
      if (kbId) openKb(kbId)
    }
    window.addEventListener(OPEN_KB_EVENT, handler)
    const pending = consumePendingKb()
    if (pending) openKb(pending)
    return () => window.removeEventListener(OPEN_KB_EVENT, handler)
  }, [])

  const selected = kbs.find((k) => k.id === selectedId) ?? null

  return (
    <div className="flex gap-4 h-full">
      {/* 左侧：知识库列表 */}
      <div className="w-60 shrink-0 flex flex-col">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-semibold">{t('kb.title')}</h3>
          <div className="flex items-center gap-1">
            <button
              onClick={() => {
                setMode('roam')
                setSelectedId(null)
              }}
              className={`text-xs px-2 py-1 rounded border transition-colors${
                mode === 'roam'
                  ? ' border-[var(--color-text-weak)] text-[var(--color-text)]'
                  : ' border-[var(--color-border)] text-[var(--color-text-muted)] hover:text-[var(--color-text)]'
              }`}
              title={t('kb.roamTitle')}
            >
              🕘
            </button>
            <button
              onClick={() => {
                setMode('create')
                setSelectedId(null)
              }}
              className="text-xs px-2 py-1 rounded bg-[var(--color-text)] text-[var(--color-surface)] hover:opacity-90"
            >
              {t('kb.new')}
            </button>
          </div>
        </div>
        <div className="space-y-1 overflow-y-auto">
          {/* §350：库清单首读失败时同屏没有重读这一发的键（`load()` 的重跑挂在**写流**尾部：新建／进详情后），
              "新建一个库"不是"重读"的出口。键在 alert 盒子外面（§268） */}
          {kbsErr && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <LoadFailNotice msg={kbsErr} />
              <button
                data-testid="kb-list-read-retry"
                className="text-xs underline text-[var(--color-text-muted)]"
                onClick={() => void load()}
              >
                {t('agent.retryRead')}
              </button>
            </div>
          )}
          {kbs.length === 0 && !kbsErr && (
            <p className="text-xs text-[var(--color-text-muted)]">{t('kb.empty')}</p>
          )}
          {kbs.map((k) => (
            <button
              key={k.id}
              onClick={() => {
                setMode('detail')
                setSelectedId(k.id)
              }}
              className={`w-full text-left px-3 py-2 rounded text-sm ${
                mode === 'detail' && selectedId === k.id
                  ? 'bg-[var(--color-surface-hover)] ring-1 ring-[var(--color-text-weak)]'
                  : 'hover:bg-[var(--color-hover-overlay)]'
              }`}
            >
              <div className="truncate" title={k.name}>{k.name}</div>
              {mustSkipCloudEmbedding(k.embeddingProviderId, privacyLocalEnabled) && (
                <div
                  className="text-[11px] text-[var(--color-warning)] mt-0.5 truncate"
                  data-testid="kb-list-privacy-embedding-badge"
                  title={t('kb.privacyEmbeddingHint')}
                >
                  {t('kb.privacyEmbeddingBadge')}
                </div>
              )}
              <div className="text-[11px] text-[var(--color-text-muted)] mt-0.5">
                {t('kb.counts', { n: k.documentCount, m: k.chunkCount })}
              </div>
            </button>
          ))}
        </div>
      </div>

      {/* 右侧 */}
      <div ref={scrollBoxRef} className="flex-1 overflow-y-auto">
        {mode === 'roam' ? (
          <KbAskRoam
            onOpen={(kbId, sessionId) => {
              setAskJumpId(sessionId)
              setMode('detail')
              setSelectedId(kbId)
            }}
          />
        ) : mode === 'create' ? (
          <KbForm
            defaultName={t('kb.defaultName', { n: kbs.length + 1 })}
            onSaved={(kb) => {
              setMode('detail')
              setSelectedId(kb.id)
              load()
            }}
            onNeedReindex={setReindexNotice}
            onCancel={() => setMode('detail')}
          />
        ) : selected ? (
          <KbDetail
            kb={selected}
            onChanged={load}
            reindexNotice={reindexNotice}
            onReindexNoticeChange={setReindexNotice}
            jumpFocus={jumpFocus}
            onJumpHandled={() => setJumpFocus(null)}
            askJumpId={askJumpId}
            onAskJumpHandled={() => setAskJumpId(null)}
            scrollBoxRef={scrollBoxRef}
            viewportHeight={viewportHeight}
          />
        ) : (
          <div className="flex items-center justify-center h-full text-sm text-[var(--color-text-muted)]">
            {t('kb.selectPrompt')}
          </div>
        )}
      </div>
    </div>
  )
}

// ---------- 知识库创建/编辑表单 ----------
/** 一键建库与表单默认值同源：别让「快速创建」和「手动新建」建出两套配置 */
const KB_RECOMMENDED = { chunkSize: 800, chunkOverlap: 200, topK: 20, topN: 5, minScore: 0 } as const

/** 保存载荷：一键建库与手动保存共用同一条写入路径（含 needReindex / 换模型确认的处理） */
type KbPayload = Partial<KnowledgeBase> & { name: string }

// 导出仅为了能在用例里真挂载「新建库」那一屏（一键建库／高级设置折叠是组件内部行为，
// 只从 KbDetail 进不去新建态：那里的 KbForm 永远带 kb）
export const KbForm: React.FC<{
  kb?: KnowledgeBase
  /** 新建时的默认库名（一键建库与表单预填都用它） */
  defaultName?: string
  onSaved: (kb: KbSaveResult) => void
  /** 配置变更导致旧索引失配时上抛提示，由详情页统一展示；不传则退回旧 toast */
  onNeedReindex?: (notice: KbReindexNotice) => void
  /** 换模型确认后立即重建全部文档的回调（详情页才有权访问文档列表） */
  onImmediateReindex?: () => Promise<void> | void
  onCancel: () => void
}> = ({ kb, defaultName, onSaved, onNeedReindex, onImmediateReindex, onCancel }) => {
  const { t } = useI18n()
  const toast = useToast()
  const { confirm, dialog } = useConfirm()
  const [providers, setProviders] = useState<ProviderRecord[]>([])
  const [name, setName] = useState(kb?.name ?? defaultName ?? '')
  const [description, setDescription] = useState(kb?.description ?? '')
  // 新建时预选内置离线模型：第一步不该是一道「选服务商/选模型」的技术选择题
  const [providerId, setProviderId] = useState(
    kb?.embeddingProviderId ?? (kb ? '' : BUILTIN_EMBED_PROVIDER_ID)
  )
  const [model, setModel] = useState(kb?.embeddingModel ?? (kb ? '' : BUILTIN_EMBED_MODEL))
  const [chunkSize, setChunkSize] = useState(kb?.chunkSize ?? KB_RECOMMENDED.chunkSize)
  const [chunkOverlap, setChunkOverlap] = useState(kb?.chunkOverlap ?? KB_RECOMMENDED.chunkOverlap)
  const [topK, setTopK] = useState(kb?.topK ?? KB_RECOMMENDED.topK)
  const [topN, setTopN] = useState(kb?.topN ?? KB_RECOMMENDED.topN)
  const [minScore, setMinScore] = useState(kb?.minScore ?? KB_RECOMMENDED.minScore)
  const [rerankProviderId, setRerankProviderId] = useState(kb?.rerankProviderId ?? '')
  const [rerankModel, setRerankModel] = useState(kb?.rerankModel ?? '')
  const [hydeProviderId, setHydeProviderId] = useState(kb?.hydeProviderId ?? '')
  const [hydeModel, setHydeModel] = useState(kb?.hydeModel ?? '')
  const [multiQueryProviderId, setMultiQueryProviderId] = useState(kb?.multiQueryProviderId ?? '')
  const [multiQueryModel, setMultiQueryModel] = useState(kb?.multiQueryModel ?? '')
  const [ocrProviderId, setOcrProviderId] = useState(kb?.ocrProviderId ?? '')
  const [ocrModel, setOcrModel] = useState(kb?.ocrModel ?? '')
  const [error, setError] = useState('')
  // §332：这颗键改前没有防重入（姊妹屏的批量导出早已带锁）⇒ 新建库连点两下＝两发 create，
  // `kb.repo.ts:90` 各拿一个 randomUUID ⇒ 左栏多一本同名孤儿库；免费版第二本还会被
  // assertCanCreateKb 拒掉，用户看的就是"点了两下没反应"
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    window.pocketai
      .listProviders()
      .then((ps) => {
        if (hasIpcFailed(ps)) {
          setError(t('common.loadFailed', { msg: ipcFailText(ps, t('common.unknownError')) }))
          return
        }
        setProviders(ps.filter((p) => p.enabled))
      })
      .catch((e: unknown) => {
        setError(t('common.loadFailed', { msg: errText(e) }))
        logIpcError('kb.listProviders', e)
      })
  }, [])

  // 路线④深化：隐私开关开启时，云端 embedding 会被拒绝（查询侧跳过向量路、入库直接失败），
  // 所以在选嵌入模型这一步就把后果说清楚，别等入库报错才发现。
  const [privacyLocalEnabled, setPrivacyLocalEnabled] = useState(false)
  useEffect(() => {
    window.pocketai
      .getUsageBudget()
      .then((s) => {
        if (hasIpcFailed(s)) return
        setPrivacyLocalEnabled(s?.routePrivacyLocalEnabled === true)
      })
      .catch((e: unknown) => {
        // 读不到配置按关闭处理（不打扰既有流程），但异常要留痕
        logIpcError('kb.getUsageBudget', e)
      })
  }, [])
  const privacyBlocksCloudEmbedding =
    privacyLocalEnabled && providerId !== '' && providerId !== BUILTIN_EMBED_PROVIDER_ID

  const selectedProvider = providers.find((p) => p.id === providerId)
  const selectedRerankProvider = providers.find((p) => p.id === rerankProviderId)
  const selectedHydeProvider = providers.find((p) => p.id === hydeProviderId)
  const selectedMultiQueryProvider = providers.find((p) => p.id === multiQueryProviderId)
  const selectedOcrProvider = providers.find((p) => p.id === ocrProviderId)

  /**
   * 选中本地模型跑三项检索增强前先确认：本地小模型会明显拖慢每次检索（真机 3B CPU 重排单次约 30s），
   * 且重排质量可能反而下降。取消则保持原选择，避免误选一次就长期拖慢检索。
   */
  const guardLocalProvider = async (nextId: string, apply: () => void): Promise<void> => {
    const p = providers.find((x) => x.id === nextId)
    if (!isLocalProvider(p)) {
      apply()
      return
    }
    const ok = await confirm({
      message: t('kb.localLlmConfirm', { name: p!.name }),
      danger: true
    })
    if (ok) apply()
  }

  /** 表单当前值 → 保存载荷 */
  const collect = (): KbPayload => ({
    id: kb?.id,
    name,
    description,
    embeddingProviderId: providerId,
    embeddingModel: model,
    chunkSize,
    chunkOverlap,
    topK,
    topN,
    minScore,
    rerankProviderId: rerankProviderId || null,
    rerankModel: rerankModel || null,
    hydeProviderId: hydeProviderId || null,
    hydeModel: hydeModel || null,
    multiQueryProviderId: multiQueryProviderId || null,
    multiQueryModel: multiQueryModel || null,
    ocrProviderId: ocrProviderId || null,
    ocrModel: ocrModel || null
  })

  const persist = async (payload: KbPayload) => {
    if (saving) return
    setSaving(true)
    try {
      const saved = await window.pocketai.saveKnowledgeBase(payload)
      // safeHandle 的失败是 resolve 的 {ok:false}：不判就 onSaved(失败对象) ⇒ 表单照常关、
      // 调用方拿 kb.id(undefined) 切详情视图（§214）
      if (hasIpcFailed(saved)) {
        setError(ipcFailText(saved, t('common.unknownError')))
        return
      }
      // A9 / KB 升级阶段 1：配置变更 ⇒ 旧索引失配，交给详情页统一提示条；
      // 没有 onNeedReindex 的调用方仍走原来的 toast，行为不倒退。
      if (saved.needReindex) {
        const notice = {
          kbId: saved.id,
          docCount: saved.needReindexDocCount ?? 0,
          embeddingChanged: !!saved.embeddingChanged,
          chunkingChanged: !!saved.chunkingChanged
        }
        onNeedReindex?.(notice)
        // U-12②：换模型不是普通配置变更——旧向量按 dim 分片失效，同维跨模型语义也会失真。
        // 显式问一次是否立即重建；拒绝后仍保留提示条，不把用户选择吞掉。
        if (saved.embeddingChanged && onImmediateReindex) {
          const rebuild = await confirm({
            message: t('kb.embeddingReindexConfirm', { n: notice.docCount })
          })
          if (rebuild) await onImmediateReindex()
        }
      } else if (saved.embeddingChanged && !onNeedReindex) {
        toast.warning(t('kb.embeddingChanged'))
      }
      onSaved(saved)
    } catch (e) {
      setError(errText(e))
    } finally {
      setSaving(false)
    }
  }

  const handleSave = async () => {
    if (!name.trim()) {
      setError(t('kb.nameRequired'))
      return
    }
    if (!providerId || !model.trim()) {
      setError(t('kb.embRequired'))
      return
    }
    await persist(collect())
  }

  /**
   * 一键建库：默认库名 + 内置离线模型 + 推荐参数，一个键直接建好（文本向量化在本机完成，不需要任何 key）。
   * 建完后父级切到详情页，由那里的新手引导把「添加文件」指出来。
   */
  const handleQuickCreate = async () => {
    const payload: KbPayload = {
      name: name.trim() || defaultName || t('kb.defaultName', { n: 1 }),
      embeddingProviderId: BUILTIN_EMBED_PROVIDER_ID,
      embeddingModel: BUILTIN_EMBED_MODEL,
      ...KB_RECOMMENDED,
      rerankProviderId: null,
      rerankModel: null,
      hydeProviderId: null,
      hydeModel: null,
      multiQueryProviderId: null,
      multiQueryModel: null,
      ocrProviderId: null,
      ocrModel: null
    }
    // 同步回表单：万一用户在详情页点「设置」，看到的就是刚建出来的那份配置
    setName(payload.name)
    setProviderId(BUILTIN_EMBED_PROVIDER_ID)
    setModel(BUILTIN_EMBED_MODEL)
    await persist(payload)
  }

  return (
    <div className="max-w-xl space-y-4">
      <h3 className="text-sm font-semibold">{kb ? t('kb.edit') : t('kb.create')}</h3>

      {/* 一键建库：不选服务商、不填参数，一个键拿到一个能直接用的库 */}
      {!kb && (
        <div className="rounded-lg border border-[var(--color-text-weak)] bg-[var(--color-surface-hover)] p-3 space-y-2">
          <p className="text-xs text-[var(--color-text-muted)]">{t('kb.quickCreateHint')}</p>
          <button
            data-testid="kb-quick-create"
            onClick={() => void handleQuickCreate()}
            disabled={saving}
            className="btn-primary text-xs disabled:opacity-50"
          >
            {t('kb.quickCreate')}
          </button>
        </div>
      )}

      <Field label={t('kb.name')}>
        <input
          className="input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t('kb.namePh')}
        />
      </Field>

      <Field label={t('kb.description')}>
        <input
          className="input"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={t('kb.descPh')}
        />
      </Field>

      <Field label={t('kb.embProvider')}>
        <Select
          className="input"
          value={providerId}
          onChange={(v) => {
            setProviderId(v)
            setModel(v === BUILTIN_EMBED_PROVIDER_ID ? BUILTIN_EMBED_MODEL : '')
          }}
          options={[
            { value: '', label: t('kb.pleaseSelect') },
            { value: BUILTIN_EMBED_PROVIDER_ID, label: t('kb.builtinProvider') },
            ...providers.map((p) => ({ value: p.id, label: p.name }))
          ]}
        />
      </Field>

      <Field label={t('kb.embModel')}>
        {providerId === BUILTIN_EMBED_PROVIDER_ID ? (
          <input className="input font-mono text-xs" value={BUILTIN_EMBED_MODEL} disabled readOnly />
        ) : selectedProvider && selectedProvider.models.length > 0 ? (
          <Select
            className="input"
            value={model}
            onChange={(v) => setModel(v)}
            options={[
              { value: '', label: t('kb.pleaseSelect') },
              ...selectedProvider.models
                .filter((m) => /embed|e5|bge|gte/i.test(m))
                .map((m) => ({ value: m, label: m })),
              ...(!selectedProvider.models.some((m) => /embed|e5|bge|gte/i.test(m))
                ? selectedProvider.models.map((m) => ({ value: m, label: m }))
                : [])
            ]}
          />
        ) : (
          <input
            className="input font-mono text-xs"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="text-embedding-3-small"
          />
        )}
      </Field>

      {privacyBlocksCloudEmbedding && (
        <p
          className="text-[11px] text-[var(--color-warning)]"
          data-testid="kb-privacy-embedding-hint"
        >
          {t('kb.privacyEmbeddingHint')}
        </p>
      )}

      {/* 高级设置：十余个参数全部收在这里且默认收起——新手建库不该先做技术选择题。
          用原生 <details> 而不是自管 state：不引入折叠状态，组件重挂载也不会丢「展开」以外的行为。 */}
      <details className="rounded-lg border border-[var(--color-border)] px-3 py-2">
        <summary className="cursor-pointer text-xs font-semibold">{t('kb.advanced')}</summary>
        <p className="mt-2 text-[11px] text-[var(--color-text-muted)]">{t('kb.advancedHint')}</p>
        <div className="mt-3 space-y-3">
        <p className="text-[11px] text-[var(--color-text-muted)]">{t('kb.advOptionalHint')}</p>

      {/* 重排序（可选）：用 LLM 对检索候选重排，提升精度 */}
      <div className="rounded-lg border border-[var(--color-border)] p-3 space-y-3">
        <div className="text-xs text-[var(--color-text-muted)]">{t('kb.rerankHint')}</div>
        {isLocalProvider(selectedRerankProvider) && (
          <p className="text-[11px] text-[var(--color-warning)]">{t('kb.localLlmHint')}</p>
        )}
        <Field label={t('kb.rerankProvider')}>
          <Select
            className="input"
            value={rerankProviderId}
            onChange={(v) => {
              void guardLocalProvider(v, () => {
                setRerankProviderId(v)
                setRerankModel('')
              })
            }}
            options={[
              { value: '', label: t('kb.rerankDisabled') },
              ...providers.map((p) => ({ value: p.id, label: p.name }))
            ]}
          />
        </Field>
        {rerankProviderId && (
          <Field label={t('kb.rerankModel')}>
            {selectedRerankProvider && selectedRerankProvider.models.length > 0 ? (
              <Select
                className="input"
                value={rerankModel}
                onChange={(v) => setRerankModel(v)}
                options={[
                  { value: '', label: t('kb.pleaseSelect') },
                  ...selectedRerankProvider.models.map((m) => ({ value: m, label: m }))
                ]}
              />
            ) : (
              <input
                className="input font-mono text-xs"
                value={rerankModel}
                onChange={(e) => setRerankModel(e.target.value)}
                placeholder="gpt-4o-mini"
              />
            )}
          </Field>
        )}
      </div>

      {/* HyDE 查询重写（可选）：用 LLM 生成假设文档做向量检索 */}
      <div className="rounded-lg border border-[var(--color-border)] p-3 space-y-3">
        <div className="text-xs text-[var(--color-text-muted)]">{t('kb.hydeHint')}</div>
        {isLocalProvider(selectedHydeProvider) && (
          <p className="text-[11px] text-[var(--color-warning)]">{t('kb.localLlmHint')}</p>
        )}
        <Field label={t('kb.hydeProvider')}>
          <Select
            className="input"
            value={hydeProviderId}
            onChange={(v) => {
              void guardLocalProvider(v, () => {
                setHydeProviderId(v)
                setHydeModel('')
              })
            }}
            options={[
              { value: '', label: t('kb.hydeDisabled') },
              ...providers.map((p) => ({ value: p.id, label: p.name }))
            ]}
          />
        </Field>
        {hydeProviderId && (
          <Field label={t('kb.hydeModel')}>
            {selectedHydeProvider && selectedHydeProvider.models.length > 0 ? (
              <Select
                className="input"
                value={hydeModel}
                onChange={(v) => setHydeModel(v)}
                options={[
                  { value: '', label: t('kb.pleaseSelect') },
                  ...selectedHydeProvider.models.map((m) => ({ value: m, label: m }))
                ]}
              />
            ) : (
              <input
                className="input font-mono text-xs"
                value={hydeModel}
                onChange={(e) => setHydeModel(e.target.value)}
                placeholder="gpt-4o-mini"
              />
            )}
          </Field>
        )}
      </div>

      {/* Multi-Query 多查询扩展（可选）：LLM 把问题改写成多个视角查询分别检索后融合 */}
      <div className="rounded-lg border border-[var(--color-border)] p-3 space-y-3">
        <div className="text-xs text-[var(--color-text-muted)]">{t('kb.multiQueryHint')}</div>
        {isLocalProvider(selectedMultiQueryProvider) && (
          <p className="text-[11px] text-[var(--color-warning)]">{t('kb.localLlmHint')}</p>
        )}
        <Field label={t('kb.multiQueryProvider')}>
          <Select
            className="input"
            value={multiQueryProviderId}
            onChange={(v) => {
              void guardLocalProvider(v, () => {
                setMultiQueryProviderId(v)
                setMultiQueryModel('')
              })
            }}
            options={[
              { value: '', label: t('kb.multiQueryDisabled') },
              ...providers.map((p) => ({ value: p.id, label: p.name }))
            ]}
          />
        </Field>
        {multiQueryProviderId && (
          <Field label={t('kb.multiQueryModel')}>
            {selectedMultiQueryProvider && selectedMultiQueryProvider.models.length > 0 ? (
              <Select
                className="input"
                value={multiQueryModel}
                onChange={(v) => setMultiQueryModel(v)}
                options={[
                  { value: '', label: t('kb.pleaseSelect') },
                  ...selectedMultiQueryProvider.models.map((m) => ({ value: m, label: m }))
                ]}
              />
            ) : (
              <input
                className="input font-mono text-xs"
                value={multiQueryModel}
                onChange={(e) => setMultiQueryModel(e.target.value)}
                placeholder="gpt-4o-mini"
              />
            )}
          </Field>
        )}
      </div>

      {/* OCR 文字识别（可选）：图片文档入库时用视觉模型识别文字后走常规索引 */}
      <div className="rounded-lg border border-[var(--color-border)] p-3 space-y-3">
        <div className="text-xs text-[var(--color-text-muted)]">{t('kb.ocrHint')}</div>
        <Field label={t('kb.ocrProvider')}>
          <Select
            className="input"
            value={ocrProviderId}
            onChange={(v) => {
              setOcrProviderId(v)
              setOcrModel('')
            }}
            options={[
              { value: '', label: t('kb.ocrDisabled') },
              ...providers.map((p) => ({ value: p.id, label: p.name }))
            ]}
          />
        </Field>
        {ocrProviderId && (
          <Field label={t('kb.ocrModel')}>
            {selectedOcrProvider && selectedOcrProvider.models.length > 0 ? (
              <Select
                className="input"
                value={ocrModel}
                onChange={(v) => setOcrModel(v)}
                options={[
                  { value: '', label: t('kb.pleaseSelect') },
                  ...selectedOcrProvider.models.map((m) => ({ value: m, label: m }))
                ]}
              />
            ) : (
              <input
                className="input font-mono text-xs"
                value={ocrModel}
                onChange={(e) => setOcrModel(e.target.value)}
                placeholder="gpt-4o-mini"
              />
            )}
          </Field>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Field label={t('kb.chunkSize')}>
          <input
            type="number"
            className="input"
            value={chunkSize}
            onChange={(e) => setChunkSize(Number(e.target.value))}
          />
          <p className="text-[11px] text-[var(--color-text-muted)]">{t('kb.advHintChunk')}</p>
        </Field>
        <Field label={t('kb.chunkOverlap')}>
          <input
            type="number"
            className="input"
            value={chunkOverlap}
            onChange={(e) => setChunkOverlap(Number(e.target.value))}
          />
          <p className="text-[11px] text-[var(--color-text-muted)]">{t('kb.advHintOverlap')}</p>
        </Field>
        <Field label={t('kb.topK')}>
          <input
            type="number"
            className="input"
            value={topK}
            onChange={(e) => setTopK(Number(e.target.value))}
          />
          <p className="text-[11px] text-[var(--color-text-muted)]">{t('kb.advHintTopK')}</p>
        </Field>
        <Field label={t('kb.topN')}>
          <input
            type="number"
            className="input"
            value={topN}
            onChange={(e) => setTopN(Number(e.target.value))}
          />
          <p className="text-[11px] text-[var(--color-text-muted)]">{t('kb.advHintTopN')}</p>
        </Field>
        <Field label={t('kb.minScore')}>
          <input
            type="number"
            className="input"
            step="0.05"
            min="0"
            max="1"
            value={minScore}
            onChange={(e) => setMinScore(Number(e.target.value))}
          />
          <p className="text-[11px] text-[var(--color-text-muted)]">{t('kb.advHintMinScore')}</p>
        </Field>
      </div>

      {/* 阈值的绝对值随 embedding 模型而变：0.3 在 A 模型上算相关，在 B 模型上可能全是噪声 */}
      <p className="text-xs text-[var(--color-text-muted)]">{t('kb.minScoreHint')}</p>
        </div>
      </details>

      {kb?.embeddingDim !== undefined && kb?.embeddingDim !== null && (
        <p className="text-xs text-[var(--color-text-muted)]">
          {t('kb.dim', { n: kb.embeddingDim })}
        </p>
      )}

      {error && <p className="text-xs text-[var(--color-danger)]">{error}</p>}

      <div className="flex gap-2 pt-2">
        <button onClick={handleSave} disabled={saving} className="btn-primary disabled:opacity-50">
          {saving ? t('common.saving') : t('common.save')}
        </button>
        <button onClick={onCancel} className="btn-ghost">
          {t('common.cancel')}
        </button>
      </div>
      {dialog}
    </div>
  )
}

// ---------- 知识库详情：文档 + 检索测试 ----------
// 导出仅为了能在用例里真挂载（同下面的 RetrievalTest）：批量模式的行首复选框换语义、
// 删除前的确认、切库清选择这些"接线"是组件内部行为，不导出就只能靠肉眼。
export const KbDetail: React.FC<{
  kb: KnowledgeBase
  onChanged: () => void
  /** 配置变更重建提示（父级保存后传入；按 kbId 归属） */
  reindexNotice?: KbReindexNotice | null
  onReindexNoticeChange?: (notice: KbReindexNotice | null) => void
  jumpFocus?: { docId: string; seq: number } | null
  onJumpHandled?: () => void
  /** 跨库漫游跳转目标会话 id（切到问答 tab 并透传给 KbAskPanel） */
  askJumpId?: string | null
  onAskJumpHandled?: () => void
  /** 文档列表窗口化：复用右侧滚动容器 ref + 可测高度（jsdom 下高度为 0 走全量渲染） */
  scrollBoxRef?: React.RefObject<HTMLDivElement | null>
  viewportHeight?: number
}> = ({
  kb,
  onChanged,
  reindexNotice,
  onReindexNoticeChange,
  jumpFocus,
  onJumpHandled,
  askJumpId = null,
  onAskJumpHandled,
  scrollBoxRef,
  viewportHeight = 0
}) => {
  const { t } = useI18n()
  const toast = useToast()
  const { confirm, dialog } = useConfirm()
  const [docs, setDocs] = useState<KbDocument[]>([])
  // 没配 Embedding 模型时入库必失败：入口直接禁用，别让用户白跑一遍批量导入再逐篇看 error
  const embeddingReady = Boolean(kb.embeddingProviderId && kb.embeddingModel)
  // E-1 新手引导：建库后指「添加文件」，首篇文档 ready 后再指「检索测试」。
  // 走完／关掉就记进 localStorage（渲染层偏好，不进 IPC/DB 契约）——只有一次，不给老用户刷常驻横幅。
  const guideKey = `kb.onboard.v1.${kb.id}`
  const [guideDone, setGuideDone] = useState<{ add?: boolean; test?: boolean }>(() => {
    try {
      return JSON.parse(localStorage.getItem(`kb.onboard.v1.${kb.id}`) || '{}') as {
        add?: boolean
        test?: boolean
      }
    } catch {
      return {}
    }
  })
  const retrievalRef = useRef<HTMLDivElement>(null)
  // 文档列表窗口化：仅当文档够多 + 容器高度可测时启用（jsdom 高度 0 ⇒ 全量渲染，测试不受影响）。
  // 用文档 id 作稳定 key；动态测量兜住 error 文案换行导致的行高浮动。
  const useWindowing = docs.length >= 80 && viewportHeight > 0
  const docVirtualizer = useVirtualizer({
    count: useWindowing ? docs.length : 0,
    getScrollElement: () => scrollBoxRef?.current ?? null,
    getItemKey: (index) => docs[index]!.id,
    estimateSize: () => 56,
    overscan: 8,
    measureElement: (el) => (el instanceof HTMLElement ? el.getBoundingClientRect().height : 56)
  })
  // §230：以前那一读失败是**静默**的（`if (!hasIpcFailed(v)) setDocs(v)`）——列表停在空数组，
  // 而界面上那句写的是「暂无文档，上传文件或添加 URL/文本开始入库」：把"没读到"说成"库里没有"。
  // 脸按有没有数据分：一条都没有 ⇒ 替代那句空态（§222）；已有数据 ⇒ 停在上一份并说清（复用 §229 那句）
  const [readErr, setReadErr] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [previewDoc, setPreviewDoc] = useState<KbDocument | null>(null)
  /** §331：要定位的那个分块号。`jumpFocus` 在消费那一趟就被父级清空，预览不能现场读它——见下面那条消费 effect */
  const [previewFocusSeq, setPreviewFocusSeq] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [askMode, setAskMode] = useState(false)
  /** 批量模式：行首那个复选框在批量模式下表示「选中要处理」，平时表示「参与检索」 */
  const [batchMode, setBatchMode] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  /** KB 升级阶段 1：源文件变更检测结果（取消确认也留在提示条上，给一键处理入口） */
  const [syncIssues, setSyncIssues] = useState<
    Array<{ docId: string; title?: string; source?: string; kind: 'changed' | 'missing' }>
  >([])
  /** 导入进度（队列 + 单篇阶段）：只在 busy 期间轮询，导入结束自动消失 */
  const [ingestStatus, setIngestStatus] = useState<KbIngestStatus | null>(null)
  /** 文件夹来源（v97）：路径 + 上次扫描时间，供「刷新文件夹」做增量 */
  const [sources, setSources] = useState<KbSource[]>([])
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // §311：`kb` 是 prop、`KbDetail` 在 :175 渲染时不带 key ⇒ 切库是**同一个实例**，docs/readErr 跨库存活。
  // 这里要挡的不是"旧 state"（那是另一族，见台账 §311 记的候选），而是**旧那一发的迟到响应**：
  // 点库 A（大库、读得慢）再点库 B，A 的清单会在 B 之后落回 `setDocs` ⇒ B 屏上摆着 A 的文档，
  // 左栏高亮的还是 B。判据抄 §309／§264：「这一发是不是还给当前选中项」。
  const kbIdRef = useRef(kb.id)
  kbIdRef.current = kb.id

  // 列表刷新后把已不存在的选中项丢掉（刚批量删完、或数据健康那边把重复收掉了），
  // 否则「已选 N 篇」数的是幽灵，动作还会发给不存在的 id
  useEffect(() => {
    setSelected((s) => (s.length === 0 ? s : cullStale(s, docs)))
  }, [docs])

  // 切库绝不带旧选择：跨库残留会误删另一个库的文档
  useEffect(() => {
    setBatchMode(false)
    setSelected([])
    setSyncIssues([])
  }, [kb.id])

  // 跨库漫游跳转：切到问答 tab（KbAskPanel 挂载/保活后自行消费 askJumpId）
  useEffect(() => {
    if (askJumpId) setAskMode(true)
  }, [askJumpId])

  const loadDocs = useCallback(() => window.pocketai.listKbDocuments(kb.id)
    .then((v) => {
      // §311：迟到的响应不许画进别的库（判据同 §309／§264）
      if (kbIdRef.current !== kb.id) return
      if (hasIpcFailed(v)) {
        setReadErr(ipcFailText(v, t('common.unknownError')))
        return
      }
      setReadErr(null)
      setDocs(v)
    })
    .catch((e: unknown) => {
      if (kbIdRef.current !== kb.id) return
      setReadErr(errText(e, t('common.unknownError')))
      logIpcError('kb.listDocuments', e)
    }), [kb.id])
  useEffect(() => {
    loadDocs()
    return () => stopPolling()
  }, [loadDocs])

  /** 文件夹来源列表：只影响「刷新文件夹」一块的展示，读失败不打断文档列表（留日志） */
  const loadSources = useCallback(() => window.pocketai.listKbSources(kb.id)
    .then((v) => {
      if (kbIdRef.current !== kb.id) return
      if (hasIpcFailed(v)) return
      setSources(v)
    })
    .catch((e: unknown) => {
      if (kbIdRef.current !== kb.id) return
      logIpcError('kb.listSources', e)
    }), [kb.id])
  useEffect(() => {
    void loadSources()
  }, [loadSources])

  // 导入进度条：只在导入/重建期间轮询（busy 由 startPolling 在全部 ready 后清掉）。
  // 1.5s 比文档列表的 2s 更快一档：分块/向量化阶段变化快，太慢会看着像卡住。
  useEffect(() => {
    if (!busy) {
      setIngestStatus(null)
      return
    }
    let alive = true
    const tick = async () => {
      let s: KbIngestStatus | null = null
      try {
        s = await window.pocketai.getKbIngestStatus()
      } catch (e) {
        // 进度条是辅助展示：读失败就这一拍不画，别让后台轮询把界面弄崩
        logIpcError('kb.ingestStatus', e)
        return
      }
      if (!alive || !s || hasIpcFailed(s)) return
      setIngestStatus(s)
    }
    void tick()
    const id = setInterval(() => void tick(), 1500)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [busy, kb.id])

  // 来源跳转消费：目标文档加载到后打开分块预览（含问答 tab 时先切回文档 tab）；
  // 文档不存在（已删除/不属于本库）则悬空不消费，无副作用
  useEffect(() => {
    if (!jumpFocus) return
    const doc = docs.find((d) => d.id === jumpFocus.docId)
    if (!doc) return
    // §331：**先取后清**。`onJumpHandled()` 是父级的 `setJumpFocus(null)`，与下面两行同一次批处理提交
    // ⇒ 渲染 ChunkPreview 时 `jumpFocus` 已经是 null，改前那句 `focusSeq={jumpFocus?.seq}` 恒为 null，
    // 「查看原文」只打开分块窗、既不滚动也不高亮（整条定位链失效，且 §282 那条用例因为把 jumpFocus
    // 当固定 prop 挂、没建模父级回清，一直是假绿）。所以现在把 seq 提成一份自己的读数再清 pending。
    const seq = jumpFocus.seq
    setAskMode(false)
    setPreviewFocusSeq(seq)
    setPreviewDoc(doc)
    onJumpHandled?.()
  }, [jumpFocus, docs, onJumpHandled])

  const refresh = async () => {
    await loadDocs()
    await loadSources()
    onChanged()
  }

  /** 启动轮询：每 2s 刷新文档列表，直到没有 pending/parsing/indexing 状态的文档 */
  const startPolling = () => {
    stopPolling()
    pollingRef.current = setInterval(async () => {
      // §229：这一发的 `.catch(() => null)` 是"把真抛错换成一个看起来正常的默认值"那一族的第三档——
      // 停轮询本身是对的（继续轮只会每 2s 再失败一次），但停下之后屏上留着旧状态、一句不说，
      // 用户看的就是"文档还在解析中"而实际上我们已经不晓得了。两个失败面都要说话＋留痕。
      let rejectMsg: string | null = null
      const list = await window.pocketai.listKbDocuments(kb.id).catch((e: unknown) => {
        rejectMsg = errText(e, t('common.unknownError'))
        logIpcError('kb.pollDocuments', e)
        return null
      })
      // `.catch` 只接得住 reject：safeHandle 的失败是 **resolve 的 {ok:false}**。
      // 不判就 setDocs(对象) ⇒ 下面 docs.map 崩；而 list?.some 抛错还会让这发轮询既不停也不刷新（§214）
      // §311：切库时这发可能还在飞（effect 清理只 clearInterval、拦不住已发出的那一发）⇒
      // 既不许把旧库的清单画进新库，也不许替旧库弹一句「刷新失败」
      if (kbIdRef.current !== kb.id) return
      if (!list || hasIpcFailed(list)) {
        const msg = rejectMsg ?? (list ? ipcFailText(list, t('common.unknownError')) : t('common.unknownError'))
        stopPolling()
        // §337：轮询因错误停下时也要解 busy——否则按钮永远灰着
        setBusy(false)
        toast.error(t('common.refreshFailed', { msg }))
        return
      }
      setDocs(list)
      const hasIndexing = list.some((d) => d.status === 'pending' || d.status === 'parsing' || d.status === 'indexing')
      if (!hasIndexing) {
        stopPolling()
        // §337：全部文档 ready/error 后解 busy——与 handleAddFiles/handleReindex 等的 try 块配对
        setBusy(false)
        onChanged()
      }
    }, 2000)
  }

  const stopPolling = () => {
    if (pollingRef.current) {
      clearInterval(pollingRef.current)
      pollingRef.current = null
    }
  }

  /** 被拦下的重复来源要说出来：只说「导入了几篇」等于把跳过的那半藏起来 */
  const toastSkippedDuplicates = (r: {
    docs: unknown[]
    skippedSameSource: number
    skippedSameContent: number
  }) => {
    const d = r.skippedSameSource + r.skippedSameContent
    if (d === 0) return
    toast.info(
      t('kb.addSkipped', { n: r.docs.length, d, p: r.skippedSameSource, c: r.skippedSameContent })
    )
  }

  const handleAddFiles = async () => {
    setBusy(true)
    try {
      const r = await window.pocketai.addKbFiles(kb.id)
      if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('common.unknownError')))
        setBusy(false)
        return
      }
      toastSkippedDuplicates(r)
      await refresh()
      // §337：busy 不在 finally 里清——索引异步进行，finally 清完用户就能再点⇒重复入队。
      // 改由 startPolling 检测到全部 ready 后清（见 :733）；全被判重时 hasIndexing=false 第一轮就清。
      startPolling()
    } catch (e) {
      toast.error(errText(e))
      setBusy(false)
    }
  }

  /** 批量导入文件夹：递归扫描支持的文档入队；无命中/被截断时给出提示 */
  const handleAddFolder = async () => {
    setBusy(true)
    try {
      const r = await window.pocketai.addKbFolder(kb.id)
      if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('common.unknownError')))
        await refresh()
        setBusy(false)
        return
      }
      // 「没有可导入的文件」只在真的是空命中时说——全被判重复的情况由下面那句交代
      if (r.docs.length === 0 && r.skippedSameSource + r.skippedSameContent === 0) {
        toast.warning(t('kb.folderNoMatch'))
      } else if (r.truncated) {
        toast.warning(t('kb.folderTruncated', { n: r.docs.length }))
      }
      toastSkippedDuplicates(r)
      // §331：另一本没人说的账——主进程扫描时跳过的文件（类型不支持、图片未开 OCR、超过单文件大小上限、
      // 读不到）。改前 `skippedCount` 渲染层从不读 ⇒ 一个文件夹里几十上百个文件被悄悄丢掉，屏上只报「已导入 N 篇」。
      if (r.skippedCount > 0) toast.warning(t('kb.folderSkipped', { n: r.skippedCount }))
      await refresh()
      // §337：busy 由 startPolling 检测到全部 ready 后清，不在 finally 里清（防索引期间重复点击）
      startPolling()
    } catch (e) {
      toast.error(errText(e))
      setBusy(false)
    }
  }

  // Electron 未实现 window.prompt（调用直接返回 null，不弹窗），
  // 添加 URL / 录入文本改用应用内弹窗 AddSourceDialog
  const [addSource, setAddSource] = useState<null | 'url' | 'text'>(null)
  // 文档重命名（全部类型）/ txt 文档原文编辑
  const [renameDoc, setRenameDoc] = useState<KbDocument | null>(null)
  const [editDoc, setEditDoc] = useState<KbDocument | null>(null)

  const handleDeleteDoc = async (docId: string) => {
    if (!(await confirm({ message: t('kb.delDocConfirm'), danger: true }))) return
    const r = await window.pocketai.deleteKbDocument(docId)
    // §217：失败不判就照常 refresh ⇒ 那条文档只是刷没了
    if (hasIpcFailed(r)) {
      toast.error(ipcFailText(r, t('common.unknownError')))
      return
    }
    await refresh()
  }

  const handleReindex = async (docId: string) => {
    setBusy(true)
    try {
      const r = await window.pocketai.reindexKbDocument(kb.id, docId)
      // safeHandle 失败是 resolve 的 {ok:false}：不判就照常刷新+轮询，用户看不到任何报错
      if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('common.unknownError')))
        return
      }
      await refresh()
      startPolling()
    } catch (e) {
      toast.error(errText(e))
    } finally {
      setBusy(false)
    }
  }

  /** 网页文档刷新：主进程按 etag/last-modified 条件抓取，内容没变时不重建索引 */
  const handleRefreshUrl = async (docId: string) => {
    setBusy(true)
    try {
      const r = await window.pocketai.refreshKbUrl(docId)
      if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('common.unknownError')))
        setBusy(false)
        return
      }
      toast.info(t('kb.refreshUrlQueued'))
      await refresh()
      startPolling()
    } catch (e) {
      toast.error(errText(e))
      setBusy(false)
    }
  }

  /** 增量刷新一个文件夹来源：只处理上次扫描后改动过的文件 */
  const handleRefreshSource = async (sourceId: string) => {
    setBusy(true)
    try {
      const r = await window.pocketai.refreshKbSource(kb.id, sourceId)
      if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('common.unknownError')))
        setBusy(false)
        return
      }
      toast.info(t('kb.sourceRefreshDone', { a: r.added, u: r.updated, m: r.changed }))
      await refresh()
      if (r.added + r.updated > 0) startPolling()
      else setBusy(false)
    } catch (e) {
      toast.error(errText(e))
      setBusy(false)
    }
  }

  const handleRemoveSource = async (sourceId: string) => {
    if (!(await confirm({ message: t('kb.sourceRemoveConfirm'), danger: true }))) return
    const r = await window.pocketai.removeKbSource(sourceId)
    if (hasIpcFailed(r)) {
      toast.error(ipcFailText(r, t('common.unknownError')))
      return
    }
    toast.success(t('kb.sourceRemoved'))
    await refresh()
  }

  /** 批量重建（「重试全部失败」也走它）：复用数据健康那条批量入队通道，一次 IPC 而不是逐篇排队 */
  const handleBatchReindex = async (ids: string[]) => {
    if (ids.length === 0) return
    setBusy(true)
    try {
      const r = await window.pocketai.reindexKbDocs(ids)
      // safeHandle 的失败是返回值不是 reject：不判它就会把一次没入队的操作报成"已处理"
      if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('common.unknownError')))
        setBusy(false)
        return
      }
      setSelected([])
      await refresh()
      // §337：busy 由 startPolling 检测到全部 ready 后清，防索引期间重复点击
      startPolling()
      // 队列只认库里还存在的文档：入队数少于选中的篇数就如实报差值，不假装全成功
      toast.info(t('kb.batchDone', { n: r.enqueued, m: ids.length - r.enqueued }))
      // 重建已入队 ⇒ 配置变更提示条完成使命（失败分支在上面提前 return，提示条保留）
      onReindexNoticeChange?.(null)
    } catch (e) {
      toast.error(errText(e))
      setBusy(false)
    }
  }

  /** 批量启用/停用：逐条走既有开关通道，失败几条就如实报几条，不假装全成功 */
  const handleBatchSetEnabled = async (ids: string[], enabled: boolean) => {
    if (ids.length === 0) return
    setBusy(true)
    let failed = 0
    try {
      for (const id of ids) {
        try {
          const r = await window.pocketai.setKbDocEnabled(kb.id, id, enabled)
          if (hasIpcFailed(r)) failed++
        } catch {
          failed++
        }
      }
      setSelected([])
      await refresh()
      toast.info(t('kb.batchDone', { n: ids.length - failed, m: failed }))
    } finally {
      setBusy(false)
    }
  }

  /** 批量删除：不可逆，先确认；逐条删，失败的如实报数（部分删除是真实可能发生的） */
  const handleBatchDelete = async (ids: string[]) => {
    if (ids.length === 0) return
    if (!(await confirm({ message: t('kb.batchDeleteConfirm', { n: ids.length }), danger: true }))) return
    setBusy(true)
    let failed = 0
    try {
      for (const id of ids) {
        try {
          const r = await window.pocketai.deleteKbDocument(id)
          if (hasIpcFailed(r)) failed++
        } catch {
          failed++
        }
      }
      setSelected([])
      await refresh()
      toast.info(t('kb.batchDone', { n: ids.length - failed, m: failed }))
    } finally {
      setBusy(false)
    }
  }

  const handleDeleteKb = async () => {
    if (!(await confirm({ message: t('kb.delKbConfirm', { name: kb.name }), danger: true }))) return
    const r = await window.pocketai.deleteKnowledgeBase(kb.id)
    if (hasIpcFailed(r)) {
      toast.error(ipcFailText(r, t('common.unknownError')))
      return
    }
    onChanged()
  }

  /** 文档级检索开关：停用后临时排除出检索范围（不删除、不重索引） */
  const handleToggleDoc = async (docId: string, enabled: boolean) => {
    try {
      const r = await window.pocketai.setKbDocEnabled(kb.id, docId, enabled)
      if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('common.unknownError')))
        return
      }
      await refresh()
    } catch (e) {
      toast.error(errText(e))
    }
  }

  /** 增量同步：检测 file 文档源文件变更，变更的重索引、丢失的移除（经确认） */
  const handleSyncCheck = async () => {
    setBusy(true)
    try {
      const r = await window.pocketai.checkKbUpdates(kb.id)
      // §223：不判就 `r.issues.filter(...)` ⇒ 失败对象上 issues 是 undefined，TypeError 被 catch 念成
      // 「…is not a function」而不是真原因（这颗按钮是用户主动点的，必须说人话）
      if (hasIpcFailed(r)) {
        toast.error(ipcFailText(r, t('common.unknownError')))
        setBusy(false)
        return
      }
      const changed = r.issues.filter((i) => i.kind === 'changed')
      const missing = r.issues.filter((i) => i.kind === 'missing')
      if (r.issues.length === 0) {
        setSyncIssues([])
        toast.info(t('kb.syncUpToDate', { n: r.checked }))
        setBusy(false)
        return
      }
      // 提示条先挂上：用户取消确认也还能从「处理源文件变更」再进来（只提示、不自动重建）
      setSyncIssues(r.issues)
      const ok = await confirm({
        message: t('kb.syncConfirm', { n: changed.length, m: missing.length }),
        danger: missing.length > 0
      })
      if (!ok) {
        setBusy(false)
        return
      }
      // §331：这一趟是 N 发独立请求，改前逐条 await 全不判、末尾无条件报「已重索引 n 个、移除 m 个」
      // ⇒ 全部失败也报全成功。现在两笔账各自数，失败那条单独说。
      let reindexed = 0
      let removed = 0
      let failed = 0
      for (const doc of changed) {
        const r = await window.pocketai.reindexKbDocument(kb.id, doc.docId)
        if (hasIpcFailed(r)) failed++
        else reindexed++
      }
      for (const doc of missing) {
        const r = await window.pocketai.deleteKbDocument(doc.docId)
        if (hasIpcFailed(r)) failed++
        else removed++
      }
      await refresh()
      setSyncIssues([])
      if (reindexed > 0) {
        // §337：busy 由 startPolling 检测到全部 ready 后清，防索引期间重复点击
        startPolling()
      } else {
        setBusy(false)
      }
      if (failed === 0) {
        toast.success(t('kb.syncDone', { n: reindexed, m: removed }))
      } else if (reindexed + removed === 0) {
        toast.error(t('kb.syncAllFailed', { n: failed }))
      } else {
        toast.warning(t('kb.syncPartial', { ok: reindexed + removed, failed }))
      }
    } catch (e) {
      toast.error(errText(e))
      setBusy(false)
    }
  }

  // 切库时把引导标记换成这本库自己的（KbDetail 不带 key，同一实例跨库复用）
  useEffect(() => {
    try {
      setGuideDone(
        JSON.parse(localStorage.getItem(`kb.onboard.v1.${kb.id}`) || '{}') as {
          add?: boolean
          test?: boolean
        }
      )
    } catch {
      setGuideDone({})
    }
  }, [kb.id])

  const markGuideDone = (step: 'add' | 'test'): void => {
    const next = { ...guideDone, [step]: true }
    setGuideDone(next)
    try {
      localStorage.setItem(guideKey, JSON.stringify(next))
    } catch {
      // 隐私模式写不进去：下次还会提示一次，不影响功能
    }
  }

  // 第一步看「库里一条都没有」，第二步看「已经有 ready 的分块」——
  // 用户自己把文件加进来时，第一步也就自然消失了，不需要额外埋点。
  const readyDocs = docs.filter((d) => d.status === 'ready').length
  const guide: 'add' | 'test' | null =
    docs.length === 0 && !guideDone.add ? 'add' : readyDocs > 0 && !guideDone.test ? 'test' : null

  if (editing) {
    // §332：`key` 与紧邻的 KbEvalPanel／KbAskPanel 同一个理由——KbDetail 不带 key，切库是同一个实例，
    // 而 KbForm 的二十来个字段只在 mount 时取初值、`handleSave` 传的却是**当前**那份 `kb?.id`：
    // 库 A 点「设置」→ 左栏点库 B → 保存 ⇒ 屏上是 A 的嵌入模型与分块参数，落库落进 B（A 没动、B 被覆盖，
    // 且 embeddingDim 保旧值 ⇒ B 的旧向量按 dim 分片表再也召不回来）
    return (
      <KbForm
        key={kb.id}
        kb={kb}
        onSaved={() => { setEditing(false); onChanged() }}
        onNeedReindex={(notice) => onReindexNoticeChange?.(notice)}
        onImmediateReindex={() => handleBatchReindex(docs.map((d) => d.id))}
        onCancel={() => setEditing(false)}
      />
    )
  }

  /** 文档行渲染：全量渲染与窗口化渲染共用同一份 JSX，避免两条分支行为漂移。 */
  const renderDoc = (d: KbDocument): React.ReactNode => (
    <div
      className={`flex items-center gap-3 px-3 py-2 rounded bg-[var(--color-sidebar)] border border-[var(--color-border)]${d.enabled ? '' : ' opacity-60'}`}
    >
      {/* 同一个复选框两种语义：批量模式下是「选中要处理」，平时是「参与检索」。
          批量模式里启用态仍由整行灰显（opacity-60）交代，不靠这个勾。 */}
      <input
        type="checkbox"
        checked={batchMode ? selected.includes(d.id) : d.enabled}
        onChange={() => {
          if (batchMode) setSelected((s) => toggleSelected(s, d.id))
          else void handleToggleDoc(d.id, !d.enabled)
        }}
        disabled={busy}
        className="shrink-0 cursor-pointer"
        title={batchMode ? t('kb.batchPick') : d.enabled ? t('kb.docEnabled') : t('kb.docDisabled')}
        aria-label={batchMode ? t('kb.batchPick') : d.enabled ? t('kb.docEnabled') : t('kb.docDisabled')}
      />
      <StatusBadge status={d.status} />
      <div className="flex-1 min-w-0">
        <div className="text-sm truncate" title={d.title || d.source}>{d.title || d.source}</div>
        <div className="text-[11px] text-[var(--color-text-muted)] truncate" title={`${d.sourceType} · ${d.chunkCount} ${t('kb.chunks')}`}>
          {d.sourceType} · {d.chunkCount} {t('kb.chunks')}
          {d.source.startsWith('msg_') && (
            <span className="ml-1.5 px-1 py-px rounded text-[10px] bg-[var(--color-text-weak)]/15 text-[var(--color-text-weak)]">
              {t('kb.fromAttachment')}
            </span>
          )}
          {d.sourceType === 'url' && d.fetchedAt ? (
            <span className="ml-1.5">· {t('kb.fetchedAt', { t: fmtTime(d.fetchedAt) })}</span>
          ) : null}
          {d.error && <span className="text-[var(--color-danger)]"> · {d.error}</span>}
        </div>
      </div>
      <button onClick={() => setPreviewDoc(d)} className="btn-ghost text-[11px]" title={t('kb.preview')}>
        {t('kb.chunks')}
      </button>
      {d.sourceType === 'txt' && (
        <button onClick={() => setEditDoc(d)} disabled={busy} className="btn-ghost text-[11px] disabled:opacity-50" title={t('kb.editText')}>
          {t('kb.editText')}
        </button>
      )}
      <button onClick={() => setRenameDoc(d)} disabled={busy} className="btn-ghost text-[11px] disabled:opacity-50" title={t('kb.rename')}>
        {t('kb.rename')}
      </button>
      {d.sourceType === 'url' && (
        <button
          onClick={() => handleRefreshUrl(d.id)}
          disabled={busy}
          className="btn-ghost text-[11px] disabled:opacity-50"
          title={t('kb.refreshUrlHint')}
        >
          {t('kb.refreshUrl')}
        </button>
      )}
      <button onClick={() => handleReindex(d.id)} disabled={busy} className="btn-ghost text-[11px] disabled:opacity-50">
        {t('kb.reindex')}
      </button>
      <button onClick={() => handleDeleteDoc(d.id)} className="btn-ghost text-[11px] text-[var(--color-danger)]">
        {t('common.delete')}
      </button>
    </div>
  )

  return (
    <div className="space-y-5 max-w-3xl">
      {/* 头部 */}
      <div className="flex items-start justify-between">
        <div>
          <h3 className="text-base font-bold">{kb.name}</h3>
          <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
            {kb.description || t('kb.noDesc')}
          </p>
          <p className="text-[11px] text-[var(--color-text-muted)] mt-1">
            {t('kb.counts', { n: kb.documentCount, m: kb.chunkCount })}
            {kb.embeddingModel && ` · ${kb.embeddingModel}`}
            {kb.embeddingDim && ` · ${kb.embeddingDim}d`}
          </p>
        </div>
        <div className="flex gap-2">
          <button onClick={() => setEditing(true)} className="btn-ghost text-xs">
            {t('kb.settings')}
          </button>
          <button onClick={handleDeleteKb} className="btn-ghost text-xs text-[var(--color-danger)]">
            {t('kb.deleteKb')}
          </button>
        </div>
      </div>

      {/* KB 升级阶段 1：配置变更 / 源文件变更统一提示条（只提示与一键处理，不自动重建） */}
      {reindexNotice?.kbId === kb.id && (
        <div
          role="status"
          data-testid="kb-reindex-notice"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-[var(--color-warning)] bg-[var(--color-warning-bg)] px-3 py-2 text-xs text-[var(--color-warning)]"
        >
          <span className="flex-1 min-w-0">
            {reindexNotice.embeddingChanged
              ? t('kb.reindexNoticeEmbedding', { n: reindexNotice.docCount })
              : t('kb.reindexNotice', { n: reindexNotice.docCount })}
          </span>
          <button
            data-testid="kb-reindex-all"
            onClick={() => void handleBatchReindex(docs.map((d) => d.id))}
            disabled={busy}
            className="btn-ghost text-xs disabled:opacity-50"
          >
            {t('kb.reindexAll')}
          </button>
          <button
            data-testid="kb-reindex-dismiss"
            onClick={() => onReindexNoticeChange?.(null)}
            className="btn-ghost text-xs"
          >
            {t('kb.dismissNotice')}
          </button>
        </div>
      )}
      {syncIssues.length > 0 && (
        <div
          role="status"
          data-testid="kb-sync-notice"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-[var(--color-warning)] bg-[var(--color-warning-bg)] px-3 py-2 text-xs text-[var(--color-warning)]"
        >
          <span className="flex-1 min-w-0">
            {t('kb.syncIssuesNotice', {
              n: syncIssues.filter((i) => i.kind === 'changed').length,
              m: syncIssues.filter((i) => i.kind === 'missing').length
            })}
          </span>
          <button
            data-testid="kb-sync-handle"
            onClick={() => void handleSyncCheck()}
            disabled={busy}
            className="btn-ghost text-xs disabled:opacity-50"
          >
            {t('kb.handleSyncIssues')}
          </button>
        </div>
      )}

      {/* 导入进度：队列（排队/进行中/失败）+ 每篇当前阶段，由 KB_INGEST_STATUS 轮询而来 */}
      {busy &&
        ingestStatus &&
        (ingestStatus.queue.pending + ingestStatus.queue.active > 0 ||
          ingestStatus.docs.length > 0) && (
          <div
            role="status"
            data-testid="kb-ingest-progress"
            className="rounded-lg border border-[var(--color-border)] bg-[var(--color-sidebar)] px-3 py-2 text-xs"
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>
                {t('kb.ingestQueue', {
                  p: ingestStatus.queue.pending,
                  a: ingestStatus.queue.active,
                  f: ingestStatus.queue.failed
                })}
              </span>
              {ingestStatus.docs.map((prog) => {
                const meta = docs.find((d) => d.id === prog.docId)
                const label = meta?.title || meta?.source || ''
                const phase =
                  prog.phase === 'embed'
                    ? t('kb.ingestPhaseEmbed', { done: prog.done, total: prog.total })
                    : prog.phase === 'chunk'
                      ? t('kb.ingestPhaseChunk')
                      : t('kb.ingestPhaseParse')
                return (
                  <span key={prog.docId} className="max-w-[18rem] truncate" title={label || undefined}>
                    {label ? `${label} · ` : ''}
                    {phase}
                  </span>
                )
              })}
            </div>
          </div>
        )}

      {/* 视图切换：文档管理 / 问答（hidden 保挂载，问答对话不丢） */}
      <div className="flex gap-1">
        <button onClick={() => setAskMode(false)} className={askMode ? 'chip' : 'chip chip-accent'}>
          {t('kb.docsTab')}
        </button>
        <button onClick={() => setAskMode(true)} className={askMode ? 'chip chip-accent' : 'chip'}>
          {t('kb.askTab')}
        </button>
      </div>

      {/* 文档管理 + 检索测试（文档 tab） */}
      <div hidden={askMode}>
      {/* E-1 新手引导：只出现一次的两步式提示（建库 → 加文件 → 看命中） */}
      {guide === 'add' && (
        <div
          data-testid="kb-guide-add"
          className="mb-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-sidebar)] px-3 py-2 text-xs"
        >
          <div className="font-semibold">{t('kb.guideAddTitle')}</div>
          <p className="mt-0.5 text-[var(--color-text-muted)]">{t('kb.guideAddBody')}</p>
          <button
            className="mt-1 underline text-[var(--color-text-muted)]"
            onClick={() => markGuideDone('add')}
          >
            {t('kb.guideGotIt')}
          </button>
        </div>
      )}
      {guide === 'test' && (
        <div
          data-testid="kb-guide-test"
          className="mb-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-sidebar)] px-3 py-2 text-xs"
        >
          <div className="font-semibold">{t('kb.guideTestTitle')}</div>
          <p className="mt-0.5 text-[var(--color-text-muted)]">{t('kb.guideTestBody')}</p>
          <div className="mt-1 flex items-center gap-3">
            <button
              data-testid="kb-guide-try"
              className="underline"
              onClick={() => {
                markGuideDone('test')
                // jsdom 没有 scrollIntoView：可有可无的滚动不能把界面弄崩
                retrievalRef.current?.scrollIntoView?.({ block: 'start' })
              }}
            >
              {t('kb.guideTrySearch')}
            </button>
            <button className="underline text-[var(--color-text-muted)]" onClick={() => markGuideDone('test')}>
              {t('kb.guideGotIt')}
            </button>
          </div>
        </div>
      )}
      <div>
        <div className="flex items-center justify-between mb-2">
          <h4 className="text-sm font-semibold">{t('kb.documents')}</h4>
          <div className="flex gap-1.5">
            <button
              onClick={handleAddFiles}
              disabled={busy || !embeddingReady}
              title={embeddingReady ? undefined : t('kb.embeddingRequiredHint')}
              className="btn-primary text-xs disabled:opacity-50"
            >
              {t('kb.upload')}
            </button>
            <button
              onClick={handleAddFolder}
              disabled={busy || !embeddingReady}
              title={embeddingReady ? undefined : t('kb.embeddingRequiredHint')}
              className="btn-ghost text-xs disabled:opacity-50"
            >
              {t('kb.importFolder')}
            </button>
            <button
              onClick={() => setAddSource('url')}
              disabled={busy || !embeddingReady}
              title={embeddingReady ? undefined : t('kb.embeddingRequiredHint')}
              className="btn-ghost text-xs disabled:opacity-50"
            >
              {t('kb.addUrl')}
            </button>
            <button
              onClick={() => setAddSource('text')}
              disabled={busy || !embeddingReady}
              title={embeddingReady ? undefined : t('kb.embeddingRequiredHint')}
              className="btn-ghost text-xs disabled:opacity-50"
            >
              {t('kb.addText')}
            </button>
            <button onClick={handleSyncCheck} disabled={busy} className="btn-ghost text-xs disabled:opacity-50">
              {t('kb.checkUpdates')}
            </button>
          </div>
        </div>

        {!embeddingReady && (
          <p
            data-testid="kb-embedding-missing"
            className="mb-2 rounded-lg border border-[var(--color-warning)] bg-[var(--color-warning-bg)] px-3 py-2 text-xs text-[var(--color-warning)]"
          >
            {t('kb.embeddingRequiredHint')}
          </p>
        )}

        {sources.length > 0 && (
          <div data-testid="kb-sources" className="mb-2 space-y-1">
            {sources.map((s) => (
              <div
                key={s.id}
                className="flex items-center gap-2 text-[11px] text-[var(--color-text-muted)]"
              >
                <span className="flex-1 min-w-0 truncate" title={s.path}>
                  {s.path}
                </span>
                <span className="shrink-0">
                  {s.lastScannedAt
                    ? t('kb.lastScannedAt', { t: fmtTime(s.lastScannedAt) })
                    : t('kb.neverScanned')}
                </span>
                <button
                  data-testid="kb-source-refresh"
                  onClick={() => void handleRefreshSource(s.id)}
                  disabled={busy}
                  className="btn-ghost text-[11px] shrink-0 disabled:opacity-50"
                >
                  {t('kb.refreshFolder')}
                </button>
                <button
                  onClick={() => void handleRemoveSource(s.id)}
                  disabled={busy}
                  className="btn-ghost text-[11px] text-[var(--color-danger)] shrink-0 disabled:opacity-50"
                >
                  {t('common.delete')}
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="mb-2">
          <DocBatchBar
            docs={docs}
            batchMode={batchMode}
            selected={selected}
            busy={busy}
            onEnter={() => setBatchMode(true)}
            onExit={() => {
              setBatchMode(false)
              setSelected([])
            }}
            onSelectMode={(mode) => setSelected(selectByMode(docs, mode))}
            onClear={() => setSelected([])}
            onReindex={handleBatchReindex}
            onSetEnabled={handleBatchSetEnabled}
            onDelete={handleBatchDelete}
          />
        </div>

        <div className="space-y-1">
          {/* §230：一条数据都没有又读不到 ⇒ 那句「暂无文档」是假话，换成「读不到：原因」；
              手里有数据时刷新失败 ⇒ 本体留着（用户还能照着行操作），另挂一句交代它停在上一份 */}
          {/* §350：文档清单首读失败（一条都没读到）时，`loadDocs()` 的重跑只有两个来源：切库／挂载，
              以及上传·重索引·删除这些**写流**尾部——读不到那一屏里那些键都不算"重读这一发"的出口。
              有值那一支（下面那句）§230 已写，本批给它补同级重试，与 §345 的一句一键对齐 */}
          {readErr && docs.length === 0 && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <LoadFailNotice msg={readErr} />
              <button
                data-testid="kb-docs-read-retry"
                className="text-xs underline text-[var(--color-text-muted)]"
                onClick={() => void loadDocs()}
              >
                {t('agent.retryRead')}
              </button>
            </div>
          )}
          {readErr && docs.length > 0 && (
            <div role="alert" className="text-xs px-3 py-2 rounded bg-[var(--color-danger-bg)] text-[var(--color-danger)]">
              {t('common.refreshFailed', { msg: readErr })}
            </div>
          )}
          {docs.length === 0 && !readErr && (
            <p className="text-xs text-[var(--color-text-muted)] py-4 text-center">
              {t('kb.noDocs')}
            </p>
          )}
          {useWindowing ? (
            <div style={{ position: 'relative', height: docVirtualizer.getTotalSize(), width: '100%' }}>
              {docVirtualizer.getVirtualItems().map((vi) => (
                <div
                  key={vi.key}
                  data-index={vi.index}
                  ref={docVirtualizer.measureElement}
                  style={{ position: 'absolute', top: 0, left: 0, transform: `translateY(${vi.start}px)`, width: '100%', paddingBottom: 4 }}
                >
                  {renderDoc(docs[vi.index]!)}
                </div>
              ))}
            </div>
          ) : (
            docs.map((d) => <React.Fragment key={d.id}>{renderDoc(d)}</React.Fragment>)
          )}
        </div>
      </div>

      {/* 检索测试 */}
      {/* §332：同下面两颗 key——改前切库不重挂载，query／results／诊断徽标全是 RetrievalTest 自己的 state
          ⇒ 库 A 点「搜索」→ 左栏点库 B：标题与 topN 已是 B 的，屏上还摆着 A 的命中（B 其实一条都没测） */}
      <div ref={retrievalRef}>
        <RetrievalTest key={kb.id} kbId={kb.id} topN={kb.topN} />
      </div>
      {/* 检索评测集：同一套检索，换一份卷子看指标。
          §328：key 与下面的 KbAskPanel 同一个理由——KbDetail 不带 key，切库是同一个实例，
          卷子/分数/`busy` 会跨库存活（库 A 的 recall@k 画在库 B 屏上，跑一半切库更是把 A 的结果落到 B） */}
      <KbEvalPanel key={kb.id} kbId={kb.id} />
      </div>

      {/* KB 问答（问答 tab；key 保证切库重挂载，会话状态不跨库串数据） */}
      <div hidden={!askMode}>
        <h4 className="text-sm font-semibold mb-1">{t('kb.askTitle')}</h4>
        <p className="text-[11px] text-[var(--color-text-muted)] mb-3">{t('kb.askHint')}</p>
        <KbAskPanel
          key={kb.id}
          kb={kb}
          openSessionId={askJumpId}
          onSessionOpened={onAskJumpHandled}
        />
      </div>

      {/* 分块预览弹层 */}
      {previewDoc && (
        <ChunkPreview
          doc={previewDoc}
          onClose={() => {
            setPreviewDoc(null)
            setPreviewFocusSeq(null)
          }}
          focusSeq={previewFocusSeq}
        />
      )}

      {/* 添加 URL / 录入文本弹窗 */}
      {addSource && (
        // §332：同一族的第三张脸——弹窗不随切库重挂载，粘在里面的网址带着旧库的来路，
        // 而 `kbId` 已经是新库 ⇒ 库 A 点「添加 URL」→ 粘好网址 → 左栏点库 B → 确定，抓进来的文档落到 B
        <AddSourceDialog
          key={kb.id}
          kbId={kb.id}
          mode={addSource}
          onClose={() => setAddSource(null)}
          onDone={async () => { await refresh(); startPolling() }}
        />
      )}

      {/* 文档重命名（不重建） */}
      {renameDoc && (
        <RenameDocDialog
          doc={renameDoc}
          onClose={() => setRenameDoc(null)}
          onDone={async () => { await refresh() }}
        />
      )}

      {/* txt 文档编辑标题+原文（保存后重建索引） */}
      {editDoc && (
        <EditTextDocDialog
          doc={editDoc}
          onClose={() => setEditDoc(null)}
          onDone={async () => { await refresh(); startPolling() }}
        />
      )}

      {dialog}
    </div>
  )
}

const STATUS_STYLES: Record<string, string> = {
  pending: 'text-[var(--color-text-muted)] bg-[var(--color-hover-overlay)]',
  parsing: 'text-[var(--color-info)] bg-[var(--color-info-bg)]',
  indexing: 'text-[var(--color-warning)] bg-[var(--color-warning-bg)]',
  ready: 'text-[var(--color-success)] bg-[var(--color-success-bg)]',
  error: 'text-[var(--color-danger)] bg-[var(--color-danger-bg)]'
}

const StatusBadge: React.FC<{ status: string }> = ({ status }) => {
  const { t } = useI18n()
  const label = t(`kb.st.${status}`)
  const cls = STATUS_STYLES[status] ?? STATUS_STYLES.pending
  return (
    <span className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${cls}`}>{label}</span>
  )
}

// ---------- 检索测试 ----------

/** 匹配词高亮：按空格拆分查询词，逐个 split/join 包 mark（chunk 短文本，无性能问题） */
function highlightQuery(content: string, query: string): React.ReactNode[] {
  const terms = query.split(/\s+/).filter((s) => s.length > 0)
  if (terms.length === 0) return [content]
  let nodes: React.ReactNode[] = [content]
  let key = 0
  for (const term of terms) {
    const next: React.ReactNode[] = []
    for (const node of nodes) {
      if (typeof node !== 'string') {
        next.push(node)
        continue
      }
      const parts = node.split(term)
      parts.forEach((p, i) => {
        if (p) next.push(p)
        if (i < parts.length - 1) next.push(<mark key={key++} className="bg-[var(--color-text-weak)]/30 text-inherit rounded-sm">{term}</mark>)
      })
    }
    nodes = next
  }
  return nodes
}

/** 检索记录区一次取最近多少条 */
const RETRIEVAL_LOG_LIMIT = 20

// 导出仅为可测：整模块没有挂载先例（依赖太多），而这个子组件只吃 kbId/topN + 一条 IPC，
// 挂得起——界面断言（降级徽标、阈值滤掉条数、sim 数值）就靠它搬进 CI。
export const RetrievalTest: React.FC<{ kbId: string; topN: number }> = ({ kbId, topN }) => {
  const { t } = useI18n()
  const { confirm, dialog } = useConfirm()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<RetrievedChunk[] | null>(null)
  const [diag, setDiag] = useState<RetrievalDiagnostics | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  // 最近检索记录（跨重启可查）：只存摘要/指纹，不存查询原文与分块正文
  const [logs, setLogs] = useState<RetrievalLogRecord[]>([])
  const [logsErr, setLogsErr] = useState<{ kind: 'load' | 'clear'; msg: string } | null>(null)
  const [logsLoading, setLogsLoading] = useState(false)
  const [clearingLogs, setClearingLogs] = useState(false)
  const logsSeqRef = useRef(0)

  // 来源标签：逐项字面量 t() 调用，供 i18n 死键扫描识别，也不新增动态 key 调用点
  const sourceLabel = (source: RetrievalLogSource): string => {
    switch (source) {
      case 'chat': return t('kb.logSrcChat')
      case 'agent': return t('kb.logSrcAgent')
      case 'ask': return t('kb.logSrcAsk')
      case 'tool': return t('kb.logSrcTool')
      case 'debug': return t('kb.logSrcDebug')
      case 'eval': return t('kb.logSrcEval')
      default: return t('kb.logSrcOther')
    }
  }

  const loadLogs = useCallback(async () => {
    const seq = ++logsSeqRef.current
    setLogsLoading(true)
    setLogsErr(null)
    try {
      const r = await window.pocketai.listRetrievalLogs(kbId, RETRIEVAL_LOG_LIMIT)
      if (seq !== logsSeqRef.current) return
      if (hasIpcFailed(r)) {
        setLogsErr({ kind: 'load', msg: ipcFailText(r, t('common.unknownError')) })
        return
      }
      setLogs(r.logs)
    } catch (e) {
      if (seq !== logsSeqRef.current) return
      setLogsErr({ kind: 'load', msg: errText(e) })
    } finally {
      if (seq === logsSeqRef.current) setLogsLoading(false)
    }
  }, [kbId, t])

  useEffect(() => {
    setLogs([])
    setLogsErr(null)
    void loadLogs()
    return () => {
      // 卸载/切库后让在飞请求的回包失效，避免把上一个库的记录画到当前库
      logsSeqRef.current++
    }
  }, [loadLogs])

  const handleClearLogs = async () => {
    if (clearingLogs) return
    const ok = await confirm({ message: t('kb.logsClearConfirm'), danger: true })
    if (!ok) return
    setClearingLogs(true)
    setLogsErr(null)
    try {
      const r = await window.pocketai.clearRetrievalLogs(kbId)
      if (hasIpcFailed(r)) {
        setLogsErr({ kind: 'clear', msg: ipcFailText(r, t('common.unknownError')) })
        return
      }
      await loadLogs()
    } catch (e) {
      setLogsErr({ kind: 'clear', msg: errText(e) })
    } finally {
      setClearingLogs(false)
    }
  }

  const handleSearch = async () => {
    // `disabled` 只管得住浏览器真点；Enter 与程序化派发不走它 ⇒ 守卫要在这一层也有一份
    if (!query.trim() || loading) return
    setLoading(true)
    setError('')
    setResults(null)
    setDiag(null)
    try {
      const r = await window.pocketai.retrieveKbDebug([kbId], query)
      // §219：不判就在失败对象上读 `r.result.chunks` ⇒ TypeError 被下面那个 catch 接住，界面显示的是「Cannot read properties of undefined」而不是主进程给的原因
      if (hasIpcFailed(r)) {
        setError(ipcFailText(r, t('common.unknownError')))
        return
      }
      setResults(r.result.chunks)
      setDiag(r.diagnostics)
    } catch (e) {
      setError(errText(e))
    } finally {
      setLoading(false)
      // 这次检索已经落库（成功/失败都记），刷新最近记录区
      void loadLogs()
    }
  }

  // 相似度分布（阈值该调到多少的唯一依据）：results 一换就重算，纯函数无副作用
  const stats = results ? similarityStats(results.map((c) => c.similarity)) : null

  return (
    <div>
      <h4 className="text-sm font-semibold mb-2">{t('kb.retrievalTest')}</h4>
      <div className="flex gap-2">
        <input
          className="input flex-1"
          value={query}
          disabled={loading}
          onChange={(e) => setQuery(e.target.value)}
          // §332：改前只有一颗 `disabled={loading}` 的按钮，输入框不设防 ⇒ Enter 这条路由绕过在飞守卫
          // （连按三次＝三发并发，最后回来的那发画进屏，而 `highlightQuery(c.content, query)` 拿**当前**
          // 输入框的词去高亮**旧那一发**的结果）；输入法确认候选词的那次 Enter 也照样发一发（同屏
          // `KbAskPanel.tsx:834` 早已判 `isComposing`，这一行没有）
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && handleSearch()}
          placeholder={t('kb.searchPh')}
        />
        <button onClick={handleSearch} disabled={loading} className="btn-primary text-xs disabled:opacity-50">
          {loading ? t('kb.searching') : t('kb.search')}
        </button>
      </div>
      {error && <p className="text-xs text-[var(--color-danger)] mt-2">{error}</p>}
      {/* 诊断摘要条：查询变体 + 生效策略 + 各路命中数 */}
      {diag && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10px]">
          {/* 降级徽标：这一路没跑成时别再让用户以为「命中数就是全部召回」 */}
          {diag.degradations.length > 0 && (
            <span
              className="px-1.5 py-0.5 rounded bg-[var(--color-danger)]/15 text-[var(--color-danger)]"
              title={diag.degradations.map((d) => `${d.stage}${d.kbId ? `(${d.kbId})` : ''}：${d.reason}`).join('\n')}
            >
              {t('kb.diagDegraded', { n: diag.degradations.length })}
            </span>
          )}
          {diag.hydeUsed && (
            <span className="px-1.5 py-0.5 rounded bg-[var(--color-text-weak)]/15 text-[var(--color-text-weak)]">HyDE</span>
          )}
          {diag.rerankUsed && (
            <span className="px-1.5 py-0.5 rounded bg-[var(--color-text-weak)]/15 text-[var(--color-text-weak)]">
              {diag.rerankChunkChars
                ? t('kb.diagRerankChars', { n: diag.rerankChunkChars })
                : 'Rerank'}
            </span>
          )}
          {diag.lexicalRerankUsed && (
            <span className="px-1.5 py-0.5 rounded bg-[var(--color-text-weak)]/15 text-[var(--color-text-weak)]">
              {t('kb.diagLexical')}
            </span>
          )}
          {((diag.mergedChunks ?? 0) > 0 || (diag.dedupedChunks ?? 0) > 0) && (
            <span className="px-1.5 py-0.5 rounded bg-[var(--color-text-weak)]/15 text-[var(--color-text-weak)]">
              {t('kb.diagAssembled', { m: diag.mergedChunks ?? 0, d: diag.dedupedChunks ?? 0 })}
            </span>
          )}
          {diag.contextTruncated && (
            <span className="px-1.5 py-0.5 rounded bg-[var(--color-danger)]/15 text-[var(--color-danger)]">
              {t('kb.diagContextTruncated', { c: diag.contextInjectedChunks ?? 0, n: diag.contextChars ?? 0 })}
            </span>
          )}
          {diag.queryVariants.length > 1 && (
            <span
              className="px-1.5 py-0.5 rounded bg-[var(--color-text-weak)]/15 text-[var(--color-text-weak)]"
              title={diag.queryVariants.join('\n')}
            >
              {t('kb.diagVariants', { n: diag.queryVariants.length })}
            </span>
          )}
          <span className="text-[var(--color-text-muted)]">
            {t('kb.diagHits', { v: diag.vectorHits, b: diag.bm25Hits, c: diag.candidateCount })}
          </span>
          {/* 阈值滤掉了多少条：这是 B4 唯一能被量化的地方，不说出来就等于「悄悄少注入」 */}
          {diag.filteredByThreshold > 0 && (
            <span className="px-1.5 py-0.5 rounded bg-[var(--color-text-weak)]/15 text-[var(--color-text-weak)]">
              {t('kb.diagFiltered', { n: diag.filteredByThreshold })}
            </span>
          )}
          {diag.timings && (
            <span className="text-[var(--color-text-muted)]">
              {t('kb.diagTime', {
                s: diag.timings['searchMs'] ?? 0,
                r: diag.timings['rerankMs'] ?? 0,
                t: diag.timings['totalMs'] ?? 0
              })}
            </span>
          )}
        </div>
      )}
      {results && (
        <div className="mt-2 space-y-2">
          {results.length === 0 && (
            <p className="text-xs text-[var(--color-text-muted)]">{t('kb.noMatch')}</p>
          )}
          {/* 相似度分布：设阈值的人真正要的是「断层在哪」，不是排名分（RRF 分是名次量级，看不出内容相关性） */}
          {stats && (
            <p className="text-[10px] text-[var(--color-text-muted)]" title={t('kb.simStatsHint')}>
              {t('kb.simStats', {
                n: stats.count,
                min: fmtSim(stats.min),
                med: fmtSim(stats.median),
                max: fmtSim(stats.max)
              })}
            </p>
          )}
          {results.map((c, i) => (
            <div
              key={c.chunkId}
              className="p-2 rounded bg-[var(--color-input-bg)] border border-[var(--color-border)]"
            >
              <div className="flex items-center justify-between mb-1">
                <span className="text-[11px] text-[var(--color-text)] truncate">
                  #{i + 1} {c.docTitle}
                </span>
                <span className="flex items-center gap-1 shrink-0">
                  {/* 来源路徽标（vector-variant / bm25-variant 是 Multi-Query 变体命中，同属两路） */}
                  {c.sources?.some((s) => s.startsWith('vector')) && (
                    <span className="px-1 py-px rounded text-[9px] bg-[var(--color-text-weak)]/15 text-[var(--color-text-weak)]">{t('kb.srcVector')}</span>
                  )}
                  {c.sources?.some((s) => s.startsWith('bm25')) && (
                    <span className="px-1 py-px rounded text-[9px] bg-[var(--color-warning-bg)] text-[var(--color-warning)]">{t('kb.srcBm25')}</span>
                  )}
                  {/* 与本次检索所用查询向量的余弦相似度（阈值就是按它判的；算不出来的片段不显示，别给个假数） */}
                  {c.similarity !== undefined && (
                    <span className="text-[10px] text-[var(--color-text-muted)]" title={t('kb.simValueHint')}>
                      {t('kb.simValue', { v: fmtSim(c.similarity) })}
                    </span>
                  )}
                  <span className="text-[10px] text-[var(--color-text-muted)]">
                    score {c.score.toFixed(4)}
                  </span>
                </span>
              </div>
              <p className="text-xs text-[var(--color-text)] line-clamp-3 whitespace-pre-wrap">
                {highlightQuery(c.content, query)}
              </p>
            </div>
          ))}
          <p className="text-[10px] text-[var(--color-text-muted)]">
            {t('kb.injectHint', { n: topN })}
          </p>
        </div>
      )}
      {/* 最近检索记录：关掉面板/重启后仍能回看每次检索的摘要（查询只显示指纹，不显示原文） */}
      <div className="mt-3 pt-3 border-t border-[var(--color-border)]">
        <div className="flex items-center justify-between mb-1">
          <span className="text-xs font-medium text-[var(--color-text)]">{t('kb.logsTitle')}</span>
          {logs.length > 0 && (
            <button
              onClick={handleClearLogs}
              disabled={clearingLogs}
              className="text-[10px] text-[var(--color-text-muted)] hover:text-[var(--color-danger)] disabled:opacity-50"
            >
              {t('kb.logsClear')}
            </button>
          )}
        </div>
        {logsErr && (
          <p className="text-[10px] text-[var(--color-danger)]">
            {logsErr.kind === 'clear'
              ? t('kb.logsClearFail', { msg: logsErr.msg })
              : t('kb.logsLoadFail', { msg: logsErr.msg })}
            <button onClick={() => void loadLogs()} className="ml-1 underline">
              {t('kb.logsRetry')}
            </button>
          </p>
        )}
        {!logsErr && !logsLoading && logs.length === 0 && (
          <p className="text-[10px] text-[var(--color-text-muted)]">{t('kb.logsEmpty')}</p>
        )}
        {logs.length > 0 && (
          <ul className="space-y-1">
            {logs.map((rec) => (
              <li
                key={rec.id}
                className="flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--color-text-muted)]"
              >
                <span>{fmtTime(rec.createdAt)}</span>
                <span className="px-1 py-px rounded bg-[var(--color-text-weak)]/15 text-[var(--color-text-weak)]">
                  {sourceLabel(rec.source)}
                </span>
                <span className="text-[var(--color-text)]" title={rec.queryDigest}>
                  {t('kb.logsQueryDigest', { digest: rec.queryDigest, n: rec.queryChars })}
                </span>
                <span>{t('kb.logsMeta', { ms: rec.durationMs, c: rec.chunkCount })}</span>
                {!rec.ok && (
                  <span className="px-1 py-px rounded bg-[var(--color-danger)]/15 text-[var(--color-danger)]">
                    {t('kb.logsFailed')}
                    {rec.error ? `：${rec.error}` : ''}
                  </span>
                )}
                {rec.degradedCount > 0 && (
                  <span
                    className="px-1 py-px rounded bg-[var(--color-danger)]/15 text-[var(--color-danger)]"
                    title={rec.degradations
                      .map((d) => `${d.stage}${d.kbId ? `(${d.kbId})` : ''}：${d.reason}`)
                      .join('\n')}
                  >
                    {t('kb.logsDegraded', { n: rec.degradedCount })}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      {dialog}
    </div>
  )
}

// ---------- 分块预览 ----------
const ChunkPreview: React.FC<{ doc: KbDocument; onClose: () => void; focusSeq?: number | null }> = ({
  doc,
  onClose,
  focusSeq
}) => {
  const { t } = useI18n()
  const [chunks, setChunks] = useState<KbChunk[]>([])
  const [loading, setLoading] = useState(true)
  /** 来源跳转命中的分块高亮（短暂闪烁后恢复） */
  const [hlSeq, setHlSeq] = useState<number | null>(null)
  // §254：读不到 ≠「这个文档没有分块」——那句空态得让位给原因
  const [chunkErr, setChunkErr] = useState<string | null>(null)

  // §355：这一发提成具名 loader（依赖照旧那份：只有换文档才重读），让「分块读不到」那张脸有出口
  const loadChunks = useCallback(() => {
    window.pocketai
      .listKbChunks(doc.id)
      .then((v) => {
        if (hasIpcFailed(v)) {
          setChunkErr(ipcFailText(v, t('common.unknownError')))
          return
        }
        setChunkErr(null)
        setChunks(v)
      })
      .catch((e: unknown) => {
        setChunkErr(errText(e, t('common.unknownError')))
        logIpcError('kb.listChunks', e)
      })
      .finally(() => setLoading(false))
  }, [doc.id, t])

  useEffect(() => {
    loadChunks()
  }, [loadChunks])

  // 来源跳转定位：滚动到目标分块并高亮闪烁
  useEffect(() => {
    if (focusSeq == null || loading || chunks.length === 0) return
    const el = document.getElementById(`kb-chunk-${focusSeq}`)
    if (!el) return
    el.scrollIntoView({ block: 'center' })
    setHlSeq(focusSeq)
    const timer = setTimeout(() => setHlSeq(null), 1800)
    return () => clearTimeout(timer)
  }, [focusSeq, loading, chunks])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-overlay)]"
      onClick={onClose}
    >
      <div
        className="w-[640px] max-h-[80vh] bg-[var(--color-sidebar)] rounded-lg border border-[var(--color-border)] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
          <h3 className="text-sm font-semibold truncate">{t('kb.chunkPreview', { title: doc.title })}</h3>
          <button onClick={onClose} className="btn-ghost text-xs">
            {t('common.close')}
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-3 space-y-2">
          {loading && <p className="text-xs text-[var(--color-text-muted)]">{t('common.loading')}</p>}
          {chunkErr && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <LoadFailNotice msg={chunkErr} />
              {/* §355：弹窗里除「关闭」没有别的键会重发这一发，而空态那句「没有分块」已在 §254 让位给原因 */}
              <button data-testid="kb-chunks-read-retry" className="text-xs underline text-[var(--color-text-muted)]" onClick={loadChunks}>
                {t('agent.retryRead')}
              </button>
            </div>
          )}
          {!loading && chunks.length === 0 && !chunkErr && (
            <p className="text-xs text-[var(--color-text-muted)]">{t('kb.noChunks')}</p>
          )}
          {chunks.map((c) => (
            <div
              key={c.id}
              id={`kb-chunk-${c.sequence}`}
              className={`p-2 rounded bg-[var(--color-input-bg)] border transition-colors ${
                hlSeq === c.sequence
                  ? 'border-[var(--color-text-weak)] ring-1 ring-[var(--color-text-weak)]'
                  : 'border-[var(--color-border)]'
              }`}
            >
              <div className="text-[10px] text-[var(--color-text-muted)] mb-1">
                #{c.sequence}
              </div>
              <p className="text-xs whitespace-pre-wrap">{c.content}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

// ---------- 添加 URL / 录入文本（替代 Electron 不支持的 window.prompt） ----------
const RenameDocDialog: React.FC<{
  doc: KbDocument
  onClose: () => void
  onDone: () => Promise<void> | void
}> = ({ doc, onClose, onDone }) => {
  const { t } = useI18n()
  const toast = useToast()
  const [title, setTitle] = useState(doc.title)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async () => {
    const trimmed = title.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError('')
    try {
      const r = await window.pocketai.renameKbDocument(doc.id, trimmed)
      // §331：safeHandle 的失败是 resolve 的 `{ok:false}`（文档已被删／标题超 500 字被 zod 整条拒）——
      // 改前这一发完全不判，失败也照弹「已重命名」并关窗，用户以为改上了而库里还是旧标题
      if (hasIpcFailed(r)) {
        setError(ipcFailText(r, t('common.unknownError')))
        return
      }
      toast.success(t('kb.renameOk'))
      await onDone()
      onClose()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-overlay)]"
      onClick={onClose}
    >
      <div
        className="w-[480px] bg-[var(--color-sidebar)] rounded-lg border border-[var(--color-border)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
          <h3 className="text-sm font-semibold">{t('kb.renameTitle')}</h3>
          <button onClick={onClose} className="btn-ghost text-xs">
            {t('common.close')}
          </button>
        </div>
        <div className="p-4 space-y-3">
          <Field label={t('kb.promptTitle')}>
            <input
              className="input w-full"
              value={title}
              autoFocus
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && submit()}
            />
          </Field>
          {error && <p className="text-xs text-[var(--color-danger)]">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 px-4 py-3 border-t border-[var(--color-border)]">
          <button onClick={onClose} className="btn-ghost text-xs">
            {t('common.cancel')}
          </button>
          <button onClick={submit} disabled={!title.trim() || busy} className="btn-accent text-xs disabled:opacity-50">
            {t('common.save')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** txt 文档编辑：挂载时拉原文；v42 前无原文的旧文本返回 null，禁用提交并引导删除重加 */
const EditTextDocDialog: React.FC<{
  doc: KbDocument
  onClose: () => void
  onDone: () => Promise<void> | void
}> = ({ doc, onClose, onDone }) => {
  const { t } = useI18n()
  const toast = useToast()
  const [title, setTitle] = useState(doc.title)
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(true)
  const [unavailable, setUnavailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const r = await window.pocketai.getKbDocText(doc.id)
        if (cancelled) return
        if (!r) {
          setUnavailable(true)
        } else if (hasIpcFailed(r)) {
          // 失败对象过不了 `if (!r)`（它是真值），不单独判就会 setTitle(r.title)/setText(r.text)
          // 把标题与正文抹成 undefined，提交时 text.trim() 再抛一次（§214）
          setError(ipcFailText(r, t('common.unknownError')))
        } else {
          setTitle(r.title)
          setText(r.text)
        }
      } catch (e) {
        if (!cancelled) setError(errText(e))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [doc.id])

  const submit = async () => {
    const trimmedTitle = title.trim()
    if (!trimmedTitle || !text.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      const r = await window.pocketai.updateKbDocText(doc.id, trimmedTitle, text)
      // §331：失败绝不关窗——改前不判信封，界面报「已保存」然后 onClose 把这个 textarea 卸载，
      // 刚敲进去的原文（粘贴超 100 万字符被 zod 拒、或文档已不在）就此永久丢失
      if (hasIpcFailed(r)) {
        setError(ipcFailText(r, t('common.unknownError')))
        return
      }
      toast.success(t('kb.editOk'))
      await onDone()
      onClose()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-overlay)]"
      onClick={onClose}
    >
      <div
        className="w-[560px] max-h-[80vh] bg-[var(--color-sidebar)] rounded-lg border border-[var(--color-border)] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
          <h3 className="text-sm font-semibold">{t('kb.editTextTitle')}</h3>
          <button onClick={onClose} className="btn-ghost text-xs">
            {t('common.close')}
          </button>
        </div>
        <div className="p-4 space-y-3 overflow-y-auto">
          {unavailable ? (
            <p className="text-xs text-[var(--color-danger)] py-2">{t('kb.editTextLegacy')}</p>
          ) : (
            <>
              <Field label={t('kb.promptTitle')}>
                <input
                  className="input w-full"
                  value={title}
                  disabled={loading}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </Field>
              <Field label={t('kb.promptText')}>
                <textarea
                  className="input w-full h-64 resize-y"
                  value={loading ? '' : text}
                  placeholder={loading ? t('common.loading') : ''}
                  disabled={loading}
                  onChange={(e) => setText(e.target.value)}
                />
              </Field>
            </>
          )}
          {error && <p className="text-xs text-[var(--color-danger)]">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 px-4 py-3 border-t border-[var(--color-border)]">
          <button onClick={onClose} className="btn-ghost text-xs">
            {t('common.cancel')}
          </button>
          {!unavailable && (
            <button
              onClick={submit}
              disabled={loading || !title.trim() || !text.trim() || busy}
              className="btn-accent text-xs disabled:opacity-50"
            >
              {t('common.save')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

const AddSourceDialog: React.FC<{
  kbId: string
  mode: 'url' | 'text'
  onClose: () => void
  onDone: () => Promise<void> | void
}> = ({ kbId, mode, onClose, onDone }) => {
  const { t } = useI18n()
  const toast = useToast()
  const [url, setUrl] = useState('')
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const valid = mode === 'url' ? !!url.trim() : !!title.trim() && !!text.trim()

  const submit = async () => {
    if (!valid || busy) return
    setBusy(true)
    setError('')
    try {
      if (mode === 'url') {
        const r = await window.pocketai.addKbUrl(kbId, url.trim())
        if (hasIpcFailed(r)) {
          setError(ipcFailText(r, t('common.unknownError')))
          return
        }
        // 同一网址不会再抓一遍：说清楚，别让用户以为点了没反应
        if (r.duplicated) toast.info(t('kb.dupUrl'))
      } else {
        const r = await window.pocketai.addKbText(kbId, text, title.trim())
        if (hasIpcFailed(r)) {
          setError(ipcFailText(r, t('common.unknownError')))
          return
        }
      }
      await onDone()
      onClose()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-overlay)]"
      onClick={onClose}
    >
      <div
        className="w-[520px] max-h-[80vh] bg-[var(--color-sidebar)] rounded-lg border border-[var(--color-border)] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
          <h3 className="text-sm font-semibold">
            {mode === 'url' ? t('kb.addUrl') : t('kb.addText')}
          </h3>
          <button onClick={onClose} className="btn-ghost text-xs">
            {t('common.close')}
          </button>
        </div>
        <div className="p-4 space-y-3 overflow-y-auto">
          {mode === 'url' ? (
            <Field label={t('kb.promptUrl')}>
              <input
                className="input w-full"
                value={url}
                autoFocus
                onChange={(e) => setUrl(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && submit()}
                placeholder="https://example.com/article"
              />
            </Field>
          ) : (
            <>
              <Field label={t('kb.promptTitle')}>
                <input
                  className="input w-full"
                  value={title}
                  autoFocus
                  onChange={(e) => setTitle(e.target.value)}
                />
              </Field>
              <Field label={t('kb.promptText')}>
                <textarea
                  className="input w-full h-56 resize-y"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              </Field>
            </>
          )}
          {error && <p className="text-xs text-[var(--color-danger)]">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 px-4 py-3 border-t border-[var(--color-border)]">
          <button onClick={onClose} className="btn-ghost text-xs" disabled={busy}>
            {t('common.cancel')}
          </button>
          <button
            onClick={submit}
            disabled={!valid || busy}
            className="btn-primary text-xs disabled:opacity-50"
          >
            {t('common.confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}

const Field: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div>
    <label className="block text-xs text-[var(--color-text-muted)] mb-1">{label}</label>
    {children}
  </div>
)

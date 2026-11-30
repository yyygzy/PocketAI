// FirstRunWizard：首次启动向导 / 换电脑重检向导
//
// 两种变体：
// - full：首次启动（未完成过向导）。欢迎 → 快速配置 → 完成
// - recheck：换电脑检测命中（便携盘插到新机器）。硬件可能变化 → 精简重检单页
//
// 重构说明：原 4 步（欢迎→模型→加密→完成）合并为 3 步，把 provider + API key + assistant
// 聚合到单页「快速配置」，加密降级为完成页的可选卡片，目标新用户 3 分钟内跑通。
import { useCallback, useEffect, useState } from 'react'
import { useI18n } from '../../i18n'
import { assistantDisplayName, assistantDisplayDescription } from '../../utils/assistant-display'
import { OllamaPanel } from '../../components/OllamaPanel'
import { LoadFailNotice } from '../../components/LoadFailNotice'
import { ShowingDefaultsNotice } from '../../components/ShowingDefaultsNotice'
import { logIpcError, reportIpcError, isIpcFail, hasIpcFailed, ipcFailText } from '../../utils/ipc'
import { errText } from '../../utils/error'
import { formatBytes } from '../../utils/format'
import { NEW_MASTER_PASSWORD_MIN } from '../../../../shared/schemas/encryption'
import { PROVIDER_PRESETS } from '../settings/ProviderSettings'
import { modelRecKey } from '../../../../shared/model-rec-codes'
import { DELEGATE_CAPABILITY_LABEL_KEY, delegateNoticeText } from '../settings/DelegateCapabilityBadge'
import type { DelegateProbeResult } from '../../../../shared/delegate-capability'
import type {
  HardwareInfo,
  HardwareProbeState,
  ModelRecommendation,
  EncryptionStatus,
  CredentialProtection,
  ProviderRecord,
  AssistantRecord,
  ProviderType,
} from '../../../../shared/types'

export type WizardVariant = 'full' | 'recheck'

const FULL_STEPS = 4

// 向导里优先展示的预设（按中文用户常用度排序）
const WIZARD_PRESET_LABELS = ['DeepSeek', 'OpenAI', 'Anthropic Claude', 'Moonshot 月之暗面', 'Ollama', 'LM Studio']

export const FirstRunWizard: React.FC<{ variant: WizardVariant; onClose: () => void }> = ({
  variant,
  onClose,
}) => {
  const { t } = useI18n()
  const [step, setStep] = useState(0)
  const [hardware, setHardware] = useState<HardwareInfo | null>(null)
  const [recommendation, setRecommendation] = useState<ModelRecommendation | null>(null)
  const [encStatus, setEncStatus] = useState<EncryptionStatus | null>(null)
  // §256：这两发挂载读的失败面以前是「什么都不显示」——
  // 加密状态读不到 ⇒ 照常摆出「设主密码」那张表单（屏上没说这不是你当前的状态）；
  // 模型推荐读不到 ⇒ 那一行硬件档位整行消失，看着像这台机器没有画像。
  const [encFail, setEncFail] = useState<{ error?: string } | null>(null)
  const [recFail, setRecFail] = useState<{ error?: string } | null>(null)
  // §258：这一发以前失败侧只有一句 `return`（闸门把它算作接管，屏上却什么都没说的桶）
  const [hwFail, setHwFail] = useState<{ error?: string } | null>(null)
  // 向导必须等真数据再出模型建议：检测中显示进度，等满 30s 还没测到就明说「没测到」并给「重新检测」，
  // 绝不允许拿降级快照（gpus: [] / disk: unknown）去算推荐——那等于指着错模型让用户选。
  const [hwLoading, setHwLoading] = useState(true)
  const [hwIncomplete, setHwIncomplete] = useState(false)
  /** 哪些硬件字段是真采到的（false ＝「没测到」，不是「没有」） */
  const [hwGot, setHwGot] = useState<HardwareProbeState>({ gpus: true, disk: true })
  const [isPortable, setIsPortable] = useState(false)
  const [busy, setBusy] = useState(false)

  // Step 1: Quick Setup state
  const [providers, setProviders] = useState<ProviderRecord[]>([])
  const [assistants, setAssistants] = useState<AssistantRecord[]>([])
  /** 助手清单那一读失败的原因（§264 第五面）：读不到时那块摆的是「加载中…」＝把没读到谎称成还在读 */
  const [assistantsUnread, setAssistantsUnread] = useState<{ error?: string } | null>(null)
  const [selectedPreset, setSelectedPreset] = useState<{ type: ProviderType; baseUrl: string; label: string; needKey: boolean } | null>(null)
  const [apiKey, setApiKey] = useState('')
  const [selectedAssistantId, setSelectedAssistantId] = useState<string | null>(null)
  const [setupErr, setSetupErr] = useState('')
  // §328：「完成 / 跳过」那两发的落库结果（向导是否已完成记在 app_config）。
  // 改前 `finish()` 只看 catch，而 safeHandle 把抛错转成 resolve 的 `{ok:false}` ⇒ catch 永不进，
  // 屏上零提示就把向导关了，代价是下次开机整趟重走。
  const [finishErr, setFinishErr] = useState('')
  // §229：完成页那句「内置技能: ✓ 自动启用前 3 个」原本是**无条件渲染**的，
  // 而启用这一步在读不到技能列表时会被整步跳过 ⇒ 那一句就在替用户撒谎。这一步的结果要留下，完成页按结果说。
  const [skillOutcome, setSkillOutcome] = useState<{
    state: 'enabled' | 'skipped' | 'failed' | 'enableFailed'
    msg?: string
    done?: number
    total?: number
  } | null>(null)
  // §412：「技能启用了」与「这位助手用得上」是两件事——前者只写 skills.enabled，
  // 后者才把它写进助手的 skillIds；缺了后半句，装完的技能在会话里根本不会出现（P0-1 的断链）。
  // 单独一档回执，是因为绑 provider 那一发只在"这位助手还没配 provider"时才发，
  // 挂在那一发上就等于"第二次跑向导的人什么都没绑，完成页还照样画 ✓"＝§328 记过的那族谎。
  const [skillBindOutcome, setSkillBindOutcome] = useState<{
    state: 'bound' | 'already' | 'failed'
    msg?: string
  } | null>(null)
  // B1 闸门触发后开放「回安全步设主密码」的入口（配置步内专用）
  const [jumpToSecurity, setJumpToSecurity] = useState(false)
  // 存下的整条 provider 记录（147 起完成页的可选探针要用它的 models；只存 id 会看不出有没有缓存模型）
  const [savedProvider, setSavedProvider] = useState<ProviderRecord | null>(null)
  // 首启探针（V4-Iter-147）：可选、可跳过、失败不阻塞完成
  const [probeModel, setProbeModel] = useState('')
  const [probing, setProbing] = useState(false)
  const [probeOut, setProbeOut] = useState<DelegateProbeResult | null>(null)
  // §328：判定与报错都带着"测的是哪一台"（载荷里本来就有 providerId/model）。
  // 改前换 select 不收回旧结论 ⇒ 那句「可当管控者」会跟着用户指到另一台模型上。
  const [probeErr, setProbeErr] = useState<{ model: string; text: string } | null>(null)
  const [probeSkipped, setProbeSkipped] = useState(false)

  // Step 2: Encryption state
  const [pwd, setPwd] = useState('')
  const [pwd2, setPwd2] = useState('')
  const [encDone, setEncDone] = useState(false)
  // §385：这一发同样是换钥（fixed key → 主密码密钥）；没能跟着重写的凭据条数必须在「已设置」旁边说一句
  const [encUndecryptable, setEncUndecryptable] = useState(0)
  const [encErr, setEncErr] = useState('')
  // U-01：首启必须显式选择凭据保护方式；null=还没选，不能静默当「不保护」。
  const [securityChoice, setSecurityChoice] = useState<CredentialProtection | null>(null)
  const [securityDone, setSecurityDone] = useState(false)
  const [unprotectAck, setUnprotectAck] = useState(false)
  const [protectErr, setProtectErr] = useState('')

  /**
   * §264 第五面（收 `wizard.listAssistants` 那一发）：旧写法失败侧只有一句 `return`，`assistants` 停在 `[]`，
   * 而那一格摆的是「加载中…」（`common.loading`）——把"没读到"谎称成"还在读"（§222 抓过的同一件事）。
   * 现在：那一格换成「助手列表读不到：原因」＋一次重试（这一发本来就能重拉），读到即收回、才替用户挑内置助手。
   */
  const loadAssistants = useCallback(() => {
    setAssistantsUnread(null)
    window.pocketai.listAssistants('market').then((list) => {
      if (hasIpcFailed(list)) {
        setAssistantsUnread({ error: list.error })
        return
      }
      setAssistants(list)
      // 默认选中第一个内置助手（只有真读到才替用户挑）
      const firstBuiltin = list.find((a) => a.isBuiltin)
      if (firstBuiltin) setSelectedAssistantId(firstBuiltin.id)
    }).catch((e: unknown) => {
      // reject 面同一张脸（旧写法 `.catch(reportIpcError(...))`＝只进 console）
      setAssistantsUnread({ error: errText(e, '') })
      logIpcError('wizard.listAssistants', e)
    })
  }, [])

  // §355：这两发从挂载 effect 体内联提成具名 loader（依赖照旧 `[]`），好让那两张「读不到」的脸各有一颗
  // 按下去真再发一发的键；加密态与 provider 快照那两发不动（前者有自己的落点，后者 §256 判过设计内静默）
  const loadRecommendation = useCallback(() => {
    // 模型推荐含一次 Ollama 端口探测，较轻，后台加载。
    // **只在硬件真采到之后才发**：降级快照（gpus: [] / disk: unknown）算出来的档位是错的，
    // 而用户下一步就是拿这份推荐去选模型。
    window.pocketai
      .recommendModels()
      .then((r) => {
        if (!r.ok || !r.data) {
          setRecFail(r)
          return
        }
        setRecFail(null)
        setRecommendation(r.data)
      })
      .catch((e: unknown) => {
        setRecFail({ error: errText(e, '') })
        logIpcError('wizard.recommendModels', e)
      })
  }, [])

  /**
   * 硬件检测（向导必须等真数据）：
   * - `waitMs: 30000`——磁盘那条 Get-Partition/Get-PhysicalDisk 在这台机器上就要 ~24s，8s 必超时；
   * - 等到了才发推荐（见上面 loadRecommendation）；
   * - 显卡没采到 ⇒ `hwIncomplete`，界面明说「没测到」并给「重新检测」；
   * - 磁盘单独没采到不拦推荐，但那一行画「没测到」（不许把 unknown 当结论）。
   */
  const loadHardware = useCallback((force = false) => {
    setHwLoading(true)
    window.pocketai
      .getHardwareInfo({ force, waitMs: 30000 })
      .then((hw) => {
        setHwLoading(false)
        if (hasIpcFailed(hw) || !hw.data) {
          setHwFail(hw)
          return
        }
        setHwFail(null)
        setHardware(hw.data)
        setIsPortable(hw.data.disk.removable)
        const got = hw.got ?? { gpus: true, disk: true }
        setHwGot(got)
        if (!got.gpus) {
          setHwIncomplete(true)
          return
        }
        setHwIncomplete(false)
        loadRecommendation()
      })
      .catch((e: unknown) => {
        setHwLoading(false)
        setHwFail({ error: errText(e, '') })
        logIpcError('wizard.getHardwareInfo', e)
      })
  }, [loadRecommendation])

  useEffect(() => {
    loadHardware()
    window.pocketai.getEncryptionStatus().then((v) => {
      if (hasIpcFailed(v)) {
        setEncFail(v)
        return
      }
      setEncFail(null)
      setEncStatus(v)
      if (v.mode === 'db') {
        setSecurityChoice('master')
        setSecurityDone(true)
      } else if (v.credentialProtection === 'keychain') {
        setSecurityChoice('keychain')
        setSecurityDone(true)
      }
    }).catch((e: unknown) => {
      setEncFail({ error: errText(e, '') })
      logIpcError('wizard.getEncryptionStatus', e)
    })

    // 加载已有 provider + assistant（向导 Step 1 用）
    // §256 复核：这份 provider 快照**没有任何渲染消费者**，只在保存那步用来判「已有同 baseUrl 就追加 key」；
    // 保存前还会现取一次（下面那段），两道都失败才退回这份空快照，而 repo 侧另有 foundByDedupe 兜底
    // （`provider.repo.ts`，`tests/provider-save-models-preserve.test.ts` 守着）⇒ 判设计内静默、继续计数，不为清零改产品码。
    window.pocketai.listProviders().then((v) => { if (!hasIpcFailed(v)) setProviders(v) }).catch(reportIpcError('wizard.listProviders'))
    loadAssistants()
    // 依赖照旧 `[]`（原文如此；`loadAssistants` 是组件里的普通函数，进了依赖会让整段 effect 逐渲染重跑＝§347 那档缺陷）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function finish() {
    // U-01：安全选择是不可跳过的显式步骤；「跳过向导」只能跳过配置页，不能跳过保护方式。
    if (variant === 'full' && !securityDone) {
      setStep(1)
      setProtectErr(t('wizard.securityRequired'))
      return
    }
    setBusy(true)
    setFinishErr('')
    // §328：这一发的结果原本无人看。`safeHandle` 把写库失败转成 resolve 的 `{ok:false}` ⇒ 下面那个 catch
    // 是死支路，改前等于"没记住向导已完成"也要静默关窗，代价是下次开机整趟重走、屏上零提示。
    let markFail: string | null = null
    try {
      const done = await window.pocketai.completeWizard()
      if (hasIpcFailed(done)) {
        markFail = ipcFailText(done, t('common.unknownError'))
        logIpcError('wizard.complete', new Error(markFail))
      }
    } catch (e) {
      markFail = errText(e, t('common.unknownError'))
      logIpcError('wizard.complete', e)
    }
    setBusy(false)
    // 失败就不关：那一句话要留在屏上，那两颗键留着再点一次
    if (markFail) {
      setFinishErr(t('wizard.markFailed', { msg: markFail }))
      return
    }
    onClose()
  }

  async function saveProviderAndAssistant() {
    setSetupErr('')
    if (!selectedPreset) {
      setSetupErr(t('wizard.pickProvider'))
      return
    }
    if (!selectedAssistantId) {
      setSetupErr(t('wizard.pickAssistant'))
      return
    }
    if (selectedPreset.needKey && !apiKey.trim()) {
      setSetupErr(t('wizard.apiKeyRequired'))
      return
    }

    setBusy(true)
    try {
      // 1. 保存 provider
      //   决定"要不要新建"之前**现取一次清单**：挂载时那份快照会过期——这一步之前用户可能刚在
      //   OllamaPanel 里拉完模型，而拉取成功会由主进程建好/追加这条 provider（`ipc/handlers/ollama.ts:52`）。
      //   拿旧快照判"没有"就会发一份 `models: []` 的"新建"载荷，把刚拉到的那台清空（V4-Iter-151 的根因）。
      //   取失败不致命：退回挂载时那一份继续走（向导是首启必经路，不许因为一次清单刷新失败把用户卡在这儿），
      //   repo 侧另有一道守护兜底（`provider.repo.ts` 的 foundByDedupe 那条）。
      let latest = providers
      try {
        const refreshed = await window.pocketai.listProviders()
        // §256 复核：这一发失败只进 console＝设计内静默——向导是首启必经路，一次清单刷新失败不许把用户卡在这儿，
        // 且此刻屏上是「保存中」而不是读数屏；真用旧快照判错由 repo 的 foundByDedupe 兜底（同上面那条）。
        // §219：这条 try…catch 早就在，但 catch 只管真抛错；失败对象若被赋给 latest，下一步 `latest.find` 直接 TypeError，向导（首启必经路）就卡死
        if (!hasIpcFailed(refreshed)) latest = refreshed
        else logIpcError('wizard.listProviders.refresh', new Error(ipcFailText(refreshed, t('common.unknownError'))))
      } catch (e) {
        logIpcError('wizard.listProviders.refresh', e)
      }
      setProviders(latest)
      let saved: ProviderRecord
      if (selectedPreset.needKey) {
        const existing = latest.find((p) => p.baseUrl === selectedPreset.baseUrl)
        if (existing) {
          // 已有同 baseUrl 的 provider，追加新 key
          const updated = await window.pocketai.saveProvider({
            ...existing,
            apiKeys: [...existing.apiKeys, apiKey.trim()],
          })
          if (isIpcFail(updated)) {
            setSetupErr(ipcFailText(updated, t('common.unknownError')))
            return
          }
          saved = updated
        } else {
          const newP = await window.pocketai.saveProvider({
            id: '',
            type: selectedPreset.type,
            name: selectedPreset.label,
            baseUrl: selectedPreset.baseUrl,
            apiKeys: [apiKey.trim()],
            models: [],
            enabled: true,
            createdAt: Date.now(),
          })
          if (isIpcFail(newP)) {
            setSetupErr(ipcFailText(newP, t('common.unknownError')))
            return
          }
          saved = newP
        }
      } else {
        // 本地 provider（Ollama/LM Studio）— 只要 ensure 存在
        const existing = latest.find((p) => p.baseUrl === selectedPreset.baseUrl)
        if (existing) {
          saved = existing
        } else {
          const newP = await window.pocketai.saveProvider({
            id: '',
            type: selectedPreset.type,
            name: selectedPreset.label,
            baseUrl: selectedPreset.baseUrl,
            apiKeys: [],
            models: [],
            enabled: true,
            createdAt: Date.now(),
          })
          if (isIpcFail(newP)) {
            setSetupErr(ipcFailText(newP, t('common.unknownError')))
            return
          }
          saved = newP
        }
      }
      setSavedProvider(saved)
      const providerId = saved.id
      // 记录向导选中的 provider，供 ChatModule 初始化回填默认对话模型
      window.pocketai.setLastProvider(providerId).catch(reportIpcError('wizard.setLastProvider'))

      // 2. 把 assistant 绑定到刚保存的 provider
      //    内置助手只读，需先复制为「我的助手」再绑定 provider
      let effectiveAssistantId = selectedAssistantId
      // §412：这一步之后还要拿这条记录写 skillIds，所以把记录本身也带出去（副本，不是内置模板）
      let effectiveAssistant: AssistantRecord | null = null
      const assistant = assistants.find((a) => a.id === selectedAssistantId)
      if (assistant) {
        let target = assistant
        effectiveAssistant = assistant
        if (assistant.isBuiltin) {
          const dup = await window.pocketai.duplicateAssistant(assistant.id, `${assistantDisplayName(assistant, t)} ${t('assistant.copySuffix')}`)
          // §223：不判就把失败对象当助手用 ⇒ `target.id` 是 undefined，向导后面几步
          // （saveAssistant／setAssistantPinned）拿着假 id 写库，助手列表还被塞进一条 `{ok:false}`
          if (hasIpcFailed(dup)) throw new Error(ipcFailText(dup, t('common.unknownError')))
          target = dup
          effectiveAssistantId = target.id
          effectiveAssistant = target
          setSelectedAssistantId(target.id)
          // 把副本加入本地列表，供后续摘要展示
          setAssistants((prev) => {
            if (prev.some((a) => a.id === target.id)) return prev
            return [...prev, target]
          })
        }
        if (!target.defaultProviderId) {
          // §328：这一发不判 ⇒ safeHandle 的 `{ok:false}` 只是被 await 掉，向导照样前进、
          // 完成页照画 ✓ 助手，而那位助手其实没绑上 provider（对话页挑不到）。
          // 用 hasIpcFailed：成功载荷是记录（没有 ok 字段），失败载荷才有。
          const bound = await window.pocketai.saveAssistant({
            ...target,
            defaultProviderId: providerId,
          })
          if (hasIpcFailed(bound)) throw new Error(ipcFailText(bound, t('common.unknownError')))
          // §412：技能那一步在后面，它还要拿这条记录写 `skillIds`——必须换成刚写回的这一份，
          // 拿着绑 provider 之前的旧记录再存一次会把刚绑上的 provider 抹掉（`save()` 是全列覆盖）
          effectiveAssistant = bound
        }
      }
      // 3. pin 选中的助手（内置的 pin 副本）
      // §328 同族：这一发成功载荷就是 `{ok:true}`，所以判据必须是 hasIpcFailed（isIpcFail 会把成功读成失败，同 139）
      const pinned = await window.pocketai.setAssistantPinned(effectiveAssistantId, true)
      if (hasIpcFailed(pinned)) throw new Error(ipcFailText(pinned, t('common.unknownError')))

      // 4. 自动启用前 3 个内置 skill（轻量，让新用户开箱有技能）
      // §229：这一步读不到不该打断首启（模型与助手都已经存好），但必须把结果留给完成页——
      // 原本是 `.catch(() => [])` 再加完成页那句无条件的 ✓，等于把"没读到"演成"没有内置技能要启用"
      // §328：另一半脸是"读到了、写没做成"——那几发 saveSkill 原本无人判，✓ 那句同样在替用户撒谎
      let skillReject: string | null = null
      const skills = await window.pocketai.listSkills().catch((e: unknown) => {
        skillReject = errText(e, t('common.unknownError'))
        logIpcError('wizard.listSkills', e)
        return null
      })
      if (!skills || hasIpcFailed(skills)) {
        setSkillOutcome({
          state: 'failed',
          msg: skillReject ?? (skills ? ipcFailText(skills, t('common.unknownError')) : t('common.unknownError'))
        })
      } else {
        // §223 那条 TypeError 的防法从"吞成空表"换成"判过再用"
        const builtinSkills = skills.filter((s) => s.isBuiltin).slice(0, 3)
        let enableFail: string | null = null
        // 数「现在开着几条」而不是"写了几个请求"：本来就开着的也要算进来，
        // 否则三条里两条原本已开、只新写一条成功也会报成 1/3（部分成功的数字要诚实）
        let enabledCount = 0
        // 现在确实开着的那几条（本来就开着的＋这次写成功的）＝下一步能绑的集合
        const nowOn: string[] = []
        for (const sk of builtinSkills) {
          if (!sk.enabled) {
            const saved = await window.pocketai.saveSkill({ ...sk, enabled: true })
            // 不在这几发上 throw：模型与助手已经存好，技能这一格"没全做成"不该把用户卡在配置步
            if (hasIpcFailed(saved)) {
              enableFail ??= ipcFailText(saved, t('common.unknownError'))
            } else {
              enabledCount++
              nowOn.push(sk.id)
            }
          } else {
            enabledCount++
            nowOn.push(sk.id)
          }
        }
        // 一个内置技能都没有（`extensions/skills` 目录缺失时主进程就回空表）：
        // 「自动启用前 3 个」同样不能说 ⇒ 标成 skipped，完成页那一行整条不显示。
        // 绑定那一发也跳过——没东西可绑，不能报"已绑定"。
        if (builtinSkills.length === 0) setSkillOutcome({ state: 'skipped' })
        else if (enableFail)
          setSkillOutcome({
            state: 'enableFailed',
            msg: enableFail,
            done: enabledCount,
            total: builtinSkills.length
          })
        else setSkillOutcome({ state: 'enabled' })

        // 5. §412：把这次开着的内置技能绑到向导选中的那位助手（内置的＝上一步复制出的副本）。
        //    单独一发 saveAssistant：上面那发只在助手没配 provider 时才发，绑技能不能借它的条件。
        //    `effectiveAssistant` 为空只可能是"没选中助手"，那条在配置步的入口就被拦了（wizard.pickAssistant）。
        if (nowOn.length > 0 && effectiveAssistant) {
          const prev = effectiveAssistant.skillIds ?? []
          const merged = [...new Set([...prev, ...nowOn])]
          if (merged.length === prev.length) {
            setSkillBindOutcome({ state: 'already' })
          } else {
            const linked = await window.pocketai.saveAssistant({
              ...effectiveAssistant,
              // 上面刚 pin 过这位助手，而手里这份快照还是 pin 之前的（`isPinned: false`）；
              // `assistant.repo.save()` 只在 input.isPinned **缺省**时才回落到库里那条，
              // 把旧值原样写回等于绑个技能顺手把助手取消固定 ⇒ 这里显式留空
              isPinned: undefined,
              skillIds: merged
            })
            // 同样不 throw：技能没绑上不等于首启失败，但完成页那一句必须换成失败脸（§328 口径）
            if (hasIpcFailed(linked))
              setSkillBindOutcome({ state: 'failed', msg: ipcFailText(linked, t('common.unknownError')) })
            else setSkillBindOutcome({ state: 'bound' })
          }
        }
      }
    } catch (e) {
      setSetupErr(errText(e, t('common.unknownError')))
      return
    } finally {
      setBusy(false)
    }
    return true // 成功
  }

  async function enableEncryption() {
    setEncErr('')
    if (pwd.length < NEW_MASTER_PASSWORD_MIN) return setEncErr(t('unlock.pwdTooShort'))
    if (pwd !== pwd2) return setEncErr(t('unlock.pwdMismatch'))
    setBusy(true)
    try {
      const r = await window.pocketai.enableEncryption(pwd)
      if (!r.ok) {
        setEncErr(r.error ?? t('enc.fail'))
        return
      }
      setEncDone(true)
      setSecurityChoice('master')
      setSecurityDone(true)
      setPwd(''); setPwd2('')
      setEncUndecryptable(r.undecryptableCount ?? 0)
      setEncStatus({ ...(encStatus ?? { mode: 'none' as const }), mode: 'db', credentialProtection: 'master' } as EncryptionStatus)
      // 这一发读现在有了**当场知道**的状态 ⇒ 「读不到」那句必须收回（不然它会挂在「已设置」旁边）
      setEncFail(null)
    } catch (e) {
      setEncErr(errText(e, t('enc.fail')))
    } finally {
      setBusy(false)
    }
  }

  /** U-01：显式选择 OS 钥匙串 / 不保护；主密码走上面的 enableEncryption。 */
  async function chooseProtection(value: 'keychain' | 'unprotected') {
    setProtectErr('')
    if (value === 'keychain' && encStatus && !encStatus.keychainAvailable) {
      setProtectErr(t('wizard.protectUnavailable'))
      return
    }
    if (value === 'unprotected' && !unprotectAck) {
      setProtectErr(t('wizard.protectNoneAckRequired'))
      return
    }
    setBusy(true)
    try {
      const r = await window.pocketai.setCredentialProtection(value)
      if (!r.ok) {
        setProtectErr(r.error ?? t('wizard.protectFail'))
        return
      }
      setSecurityChoice(value)
      setSecurityDone(true)
      setEncStatus({
        ...(encStatus ?? { mode: 'none' as const }),
        credentialProtection: value
      } as EncryptionStatus)
    } catch (e) {
      setProtectErr(errText(e, t('wizard.protectFail')))
    } finally {
      setBusy(false)
    }
  }

  /**
   * 探针候选 = 这家 provider **已缓存**的模型。一家都没有 ⇒ 完成页整块不出现
   * （向导里不自动「拉取模型」，那是用户的事；缺数据时宁可不给这一格，也不摆个点了必错的按钮）。
   */
  const probeCandidates = (savedProvider?.models ?? []).filter((m) => typeof m === 'string' && m.trim() !== '')
  // 当前要测的那台按派生值走（候选换了就回落第一条），不为此再写一个 effect
  const activeProbeModel = probeCandidates.includes(probeModel) ? probeModel : (probeCandidates[0] ?? '')
  // §328 归属判据：旧结论只对它自己那一台成立 ⇒ 换了 select，不属于当前那台的结论一律不画。
  // 只比 model、不比 providerId：完成页没有回配置步的路径，那一屏里 savedProvider 不会在半路换掉
  // （要换得先重新走「下一步」，而那条路重新 mount 不了这一格），所以 providerId 那一支不可达，不写防御句。
  const probeVerdict = probeOut && probeOut.entry.model === activeProbeModel ? probeOut : null
  const probeErrShown = probeErr && probeErr.model === activeProbeModel ? probeErr.text : null

  /**
   * 首启跑一次 142 探针（V4-Iter-147，用户 2026-10-16 选定"可选、可跳过、失败不阻塞"）。
   * 三条口径写在这儿而不是文案里：
   *  · **只在用户点名时发请求**（探针是 3 发真推理，跑在用户显存上，不许在挂载时自动跑）；
   *  · 失败只落 `probeErr`，不碰 `busy` ⇒ 「完成 / 跳过」始终可点，这就是"不阻塞"的实现方式；
   *  · `error` 不为空时**不许**写成"这台不行"（探针侧有传输失败就不下结论、也不改写旧判定），
   *    所以这里照实说"这次没测出结论"。
   */
  async function runProbe(): Promise<void> {
    if (!savedProvider || !activeProbeModel) return
    const probed = { providerId: savedProvider.id, model: activeProbeModel } as const
    setProbing(true)
    setProbeErr(null)
    try {
      const r = await window.pocketai.probeDelegateCapability(probed.providerId, probed.model)
      // 探针成功载荷是 {entry, error}，没有 ok ⇒ 必须用 hasIpcFailed（isIpcFail 会把成功读成失败，同 139）
      if (hasIpcFailed(r)) setProbeErr({ model: probed.model, text: ipcFailText(r, t('common.unknownError')) })
      else {
        setProbeOut(r)
        // 152：`r.error` 是**码 + 数**（不是中文句子），句子在这儿按当前语言拼——
        // 这一格在首启、面向新用户，中英夹排比设置页更容易撞上（147 的真机自测就是这么发现的）
        if (r.error) setProbeErr({ model: probed.model, text: delegateNoticeText(t, r.error, t('common.unknownError')) })
      }
    } catch (e) {
      setProbeErr({ model: probed.model, text: errText(e, t('common.unknownError')) })
    } finally {
      setProbing(false)
    }
  }

  async function handleSetupNext() {
    // B1：主进程在「无有效保护」下拒存任何新 API Key。keychain 模式虽然 DB 仍是 none，
    // 但字段密钥受 OS 账户保护，必须视作已保护，否则用户选了推荐档仍被拦住。
    const protectedEnough = encDone || encStatus?.mode === 'db' || encStatus?.credentialProtection === 'keychain'
    const needsProtection = !protectedEnough && !!selectedPreset?.needKey && !!apiKey.trim()
    if (needsProtection) {
      setSetupErr(t('wizard.keyNeedsMaster'))
      setJumpToSecurity(true)
      return
    }
    setJumpToSecurity(false)
    const ok = await saveProviderAndAssistant()
    if (ok) setStep((s) => s + 1)
  }

  // ─── 硬件摘要（step0 / recheck 共用） ───
  // 硬件档位那一行在重检页与欢迎页各渲染一次 ⇒ 句式只在这一处定义（§256 补失败档时没第三份可抄）
  const recSummary = recommendation ? (
    <div className="mt-3 rounded-lg border border-[var(--color-border)] p-3 text-[12px]">
      <span className="text-[var(--color-accent)] font-medium">{t(modelRecKey('tier', recommendation.tier))}</span>
      <span className="text-[var(--color-text-muted)]"> — {t(modelRecKey('summary', recommendation.summary), recommendation.summaryParams)}</span>
    </div>
  ) : recFail ? (
    // §355：这一份 JSX 同时挂在 step0 与 recheck 两个槽位（两个 variant 互斥⇒一屏只一颗），
    // 而两处都没有别的键会重发 recommendModels
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <LoadFailNotice msg={ipcFailText(recFail, t('common.unknownError'))} />
      <button data-testid="wizard-rec-read-retry" className="text-xs underline text-[var(--color-text-muted)]" onClick={loadRecommendation}>
        {t('agent.retryRead')}
      </button>
    </div>
  ) : null

  // 顺序有讲究：检测中先摆进度（不许让「加载中…」在 30s 里一动不动），
  // 采到了才摆读数，没采到（显卡）就明说「没测到」并给「重新检测」——绝不拿空 gpus 冒充「没有独显」。
  const hardwareSummary = hwLoading ? (
    <div className="text-[12px] text-[var(--color-text-muted)] py-4 text-center">
      {t('wizard.hwDetecting')}
    </div>
  ) : hardware && !hwIncomplete ? (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[12px]">
      <Summary label={t('wizard.cpu')} value={`${hardware.cpu.model} × ${hardware.cpu.cores}`} />
      <Summary
        label={t('wizard.memory')}
        value={`${formatBytes(hardware.memory.free)} / ${formatBytes(hardware.memory.total)}`}
      />
      <Summary
        label={t('wizard.gpu')}
        value={
          hardware.gpus.length === 0
            ? t('wizard.noGpu')
            : hardware.gpus
                .map((g) => `${g.name}${g.memory ? ` · ${formatBytes(g.memory)}` : ''}`)
                .join('；')
        }
      />
      <Summary
        label={t('wizard.disk')}
        value={
          !hwGot.disk
            ? t('wizard.notMeasured')
            : [
                hardware.disk.type,
                hardware.disk.freeSpace != null ? `${t('wizard.free')} ${formatBytes(hardware.disk.freeSpace)}` : '',
                hardware.disk.removable ? t('wizard.removable') : '',
              ]
                .filter(Boolean)
                .join(' · ')
        }
      />
    </div>
  ) : hwFail ? (
    // §258：这一发读不到时以前永远停在「加载中…」——把"没读到"演成"还在读"
    // §355：同一份两槽位；这一屏（欢迎页与换电脑重检页）都没有会重发 getHardwareInfo 的键
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <LoadFailNotice msg={ipcFailText(hwFail, t('common.unknownError'))} />
      <button data-testid="wizard-hardware-read-retry" className="text-xs underline text-[var(--color-text-muted)]" onClick={() => loadHardware()}>
        {t('agent.retryRead')}
      </button>
    </div>
  ) : hwIncomplete ? (
    // 等满 30s 仍没测到显卡：明说「没测到」，模型建议这一屏不给（宁可没有，也不给错的）
    <div className="rounded-lg border border-[var(--color-warning-bg)] bg-[var(--color-warning-bg)] p-3 text-[12px] leading-relaxed">
      <p className="text-[var(--color-warning)]">{t('wizard.hwNotMeasured')}</p>
      <button
        data-testid="wizard-hardware-retry"
        className="mt-1 text-xs underline text-[var(--color-accent)]"
        onClick={() => loadHardware(true)}
      >
        {t('wizard.hwRetry')}
      </button>
    </div>
  ) : (
    <div className="text-[12px] text-[var(--color-text-muted)] py-4 text-center">
      {t('common.loading')}
    </div>
  )

  // ─── 换电脑重检：单页 ───
  if (variant === 'recheck') {
    return (
      <Overlay>
        <h1 className="text-lg font-semibold text-[var(--color-text)] mb-1">
          {t('wizard.recheckTitle')}
        </h1>
        <p className="text-[12px] text-[var(--color-text-muted)] leading-relaxed mb-4">
          {t('wizard.recheckSubtitle')}
        </p>
        {hardwareSummary}
        {recSummary}
        <div className="flex justify-end gap-2 mt-5">
          <button className="btn-primary" disabled={busy} onClick={finish}>
            {t('wizard.recheckDone')}
          </button>
        </div>
      </Overlay>
    )
  }

  // ─── 完整向导（3 步） ───
  // 从 PRESETS 里筛出向导优先展示的
  const wizardPresets = WIZARD_PRESET_LABELS.map((lbl) =>
    PROVIDER_PRESETS.find((p) => p.label === lbl)
  ).filter(Boolean) as typeof PROVIDER_PRESETS

  const builtinAssistants = assistants.filter((a) => a.isBuiltin)

  return (
    <Overlay>
      {/* 步骤指示 */}
      <div className="flex items-center justify-center gap-1.5 mb-4">
        {Array.from({ length: FULL_STEPS }).map((_, i) => (
          <span
            key={i}
            className={`h-1.5 rounded-full transition-all ${
              i === step
                ? 'w-6 bg-[var(--color-accent)]'
                : i < step
                ? 'w-1.5 bg-[var(--color-accent)] opacity-50'
                : 'w-1.5 bg-[var(--color-border)]'
            }`}
          />
        ))}
      </div>

      {/* ── Step 0: Welcome + Hardware ── */}
      {step === 0 && (
        <>
          <h1 className="text-lg font-semibold text-[var(--color-text)] mb-1">
            {t('wizard.welcomeTitle')}
          </h1>
          <p className="text-[12px] text-[var(--color-text-muted)] leading-relaxed mb-4">
            {t('wizard.welcomeSubtitle')}
          </p>
          {hardwareSummary}
          {isPortable && (
            <p className="unlock-recovery-warn mt-3">{t('wizard.portableNote')}</p>
          )}
          {recSummary}
        </>
      )}

      {/* ── Step 1: 安全（放在填 Key 之前；U-01：三选一必须显式确认） ── */}
      {step === 1 && (
        <>
          <h1 className="text-lg font-semibold text-[var(--color-text)] mb-1">
            {t('wizard.secTitle')}
          </h1>
          <p className="text-[12px] text-[var(--color-text-muted)] leading-relaxed mb-4">
            {t('wizard.secSubtitle')}
          </p>
          {encFail && <ShowingDefaultsNotice what={t('enc.dbEnc')} msg={ipcFailText(encFail, t('common.unknownError'))} />}
          {protectErr && (
            <div className="text-[11px] text-[var(--color-danger)] mb-2" data-wizard-protect-error>
              {protectErr}
            </div>
          )}

          <div className="flex flex-col gap-2" data-wizard-security-choices>
            <button
              type="button"
              className={`rounded-lg border p-3 text-left ${securityChoice === 'keychain' ? 'border-[var(--color-accent)]' : 'border-[var(--color-border)]'}`}
              data-wizard-security="keychain"
              disabled={busy || encStatus?.mode === 'db' || encStatus?.keychainAvailable === false}
              onClick={() => setSecurityChoice('keychain')}
            >
              <div className="text-[12px] font-medium">🔐 {t('wizard.protectKeychain')}</div>
              <div className="text-[11px] text-[var(--color-text-muted)] leading-relaxed mt-1">{t('wizard.protectKeychainHint')}</div>
            </button>
            <button
              type="button"
              className={`rounded-lg border p-3 text-left ${securityChoice === 'master' ? 'border-[var(--color-accent)]' : 'border-[var(--color-border)]'}`}
              data-wizard-security="master"
              disabled={busy}
              onClick={() => setSecurityChoice('master')}
            >
              <div className="text-[12px] font-medium">🔑 {t('wizard.protectMaster')}</div>
              <div className="text-[11px] text-[var(--color-text-muted)] leading-relaxed mt-1">{t('wizard.protectMasterHint')}</div>
            </button>
            <button
              type="button"
              className={`rounded-lg border p-3 text-left ${securityChoice === 'unprotected' ? 'border-[var(--color-danger)]' : 'border-[var(--color-border)]'}`}
              data-wizard-security="unprotected"
              disabled={busy || encStatus?.mode === 'db'}
              onClick={() => setSecurityChoice('unprotected')}
            >
              <div className="text-[12px] font-medium text-[var(--color-warning)]">⚠️ {t('wizard.protectNone')}</div>
              <div className="text-[11px] text-[var(--color-text-muted)] leading-relaxed mt-1">{t('wizard.protectNoneHint')}</div>
            </button>
          </div>

          {securityChoice === 'keychain' && (
            <div className="rounded-lg border border-[var(--color-border)] p-3 mt-3">
              {securityDone ? (
                <div className="text-[12px] text-[var(--color-success)]">✅ {t('wizard.protectKeychainDone')}</div>
              ) : (
                <button className="btn-primary" disabled={busy || !encStatus?.keychainAvailable} onClick={() => void chooseProtection('keychain')}>
                  {busy ? t('common.processing') : t('wizard.protectApply')}
                </button>
              )}
            </div>
          )}

          {securityChoice === 'master' && (
            <div className="rounded-lg border border-[var(--color-border)] p-3 mt-3">
              {encDone || encStatus?.mode === 'db' ? (
                <div className="text-[12px] text-[var(--color-success)]">
                  ✅ {encDone ? t('wizard.encDone') : t('wizard.encAlready')}
                  {encDone && encUndecryptable > 0 && (
                    <div className="unlock-recovery-warn text-[11px] mt-1 leading-relaxed">
                      {t('enc.rotateUndecryptable', { n: encUndecryptable })}
                    </div>
                  )}
                  {encDone && (
                    <div className="text-[11px] text-[var(--color-text-muted)] mt-1 leading-relaxed">{t('wizard.encDoneHint')}</div>
                  )}
                </div>
              ) : (
                <>
                  <p className="text-[11px] text-[var(--color-text-muted)] leading-relaxed mb-2">{t('wizard.encOptionalHint')}</p>
                  {isPortable && (
                    <p className="unlock-recovery-warn mb-2 text-[11px]">{t('wizard.portableEncWarn')}</p>
                  )}
                  {/* 两个框必须常驻：输一个字符就把确认框藏掉会让 pwd2 永远为空 */}
                  <div className="flex gap-2">
                    <input type="password" className="input flex-1" value={pwd} onChange={(e) => setPwd(e.target.value)} placeholder={t('unlock.phNewPwd')} disabled={busy} />
                    <input type="password" className="input flex-1" value={pwd2} onChange={(e) => setPwd2(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && void enableEncryption()} placeholder={t('unlock.phConfirm')} disabled={busy} />
                  </div>
                  {encErr && <div className="text-[11px] text-[var(--color-danger)] mt-2">{encErr}</div>}
                  <div className="flex justify-end gap-2 mt-2">
                    {pwd.length > 0 && (
                      <button className="btn-primary" disabled={busy} onClick={enableEncryption}>
                        {busy ? t('common.processing') : t('wizard.encBtn')}
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {securityChoice === 'unprotected' && (
            <div className="unlock-recovery-warn rounded-lg p-3 mt-3 text-[11px] leading-relaxed">
              <label className="flex items-start gap-2">
                <input type="checkbox" checked={unprotectAck} onChange={(e) => setUnprotectAck(e.target.checked)} disabled={busy || securityDone} />
                <span>{t('wizard.protectNoneAck')}</span>
              </label>
              {securityDone ? (
                <div className="text-[var(--color-success)] mt-2">✅ {t('wizard.protectNoneDone')}</div>
              ) : (
                <button className="btn-primary mt-2" disabled={busy || !unprotectAck} onClick={() => void chooseProtection('unprotected')}>
                  {busy ? t('common.processing') : t('wizard.protectNoneConfirm')}
                </button>
              )}
            </div>
          )}
        </>
      )}

      {/* ── Step 2: Quick Setup ── */}
      {step === 2 && (
        <>
          <h1 className="text-lg font-semibold text-[var(--color-text)] mb-1">
            {t('wizard.setupTitle')}
          </h1>
          <p className="text-[12px] text-[var(--color-text-muted)] leading-relaxed mb-4">
            {t('wizard.setupSubtitle')}
          </p>

          {/* A. Provider 选择 */}
          <div className="mb-4">
            <label className="text-[12px] text-[var(--color-text)] font-medium block mb-2">
              {t('wizard.providerLabel')}
            </label>
            <div className="grid grid-cols-2 gap-2">
              {wizardPresets.map((p) => {
                const active = selectedPreset?.label === p.label
                return (
                  <button
                    key={p.label}
                    onClick={() => {
                      setSelectedPreset(p)
                      setSetupErr('')
                    }}
                    className={`px-3 py-2 rounded-lg border text-[12px] text-left transition-colors ${
                      active
                        ? 'border-[var(--color-accent)] bg-[var(--color-accent)]/10 text-[var(--color-accent)]'
                        : 'border-[var(--color-border)] hover:border-[var(--color-border)] hover:bg-[var(--color-hover-overlay)] text-[var(--color-text)]'
                    }`}
                  >
                    <div className="font-medium">{p.label}</div>
                    <div className="text-[10px] text-[var(--color-text-muted)] mt-0.5">
                      {p.needKey ? t('wizard.needKey') : t('wizard.localNoKey')}
                    </div>
                  </button>
                )
              })}
            </div>
          </div>

          {/* B. API Key 输入 / Ollama 引导 */}
          {selectedPreset?.needKey ? (
            <div className="mb-4">
              <label className="text-[12px] text-[var(--color-text)] font-medium block mb-1">
                {t('wizard.apiKeyLabel')}
              </label>
              <input
                type="password"
                className="input w-full"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={t('wizard.apiKeyPh', { p: selectedPreset?.label ?? '' })}
                disabled={busy}
              />
              <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                {t('wizard.apiKeyHint')}
              </p>
            </div>
          ) : selectedPreset && (selectedPreset.type === 'ollama') ? (
            <div className="mb-4">
              <label className="text-[12px] text-[var(--color-text)] font-medium block mb-2">
                {t('wizard.localSetupLabel')}
              </label>
              <OllamaPanel compact />
              {/* B7：Ollama 安装在后台进行，用户可不必等待直接进入下一步 */}
              <button
                type="button"
                className="btn-ghost text-[11px] mt-2"
                disabled={busy}
                onClick={handleSetupNext}
              >
                {t('wizard.ollamaLater')}
              </button>
            </div>
          ) : null}

          {/* C. Assistant 选择 */}
          <div className="mb-2">
            <label className="text-[12px] text-[var(--color-text)] font-medium block mb-2">
              {t('wizard.assistantLabel')}
            </label>
            {assistantsUnread ? (
              <div className="flex flex-wrap items-center gap-2 py-2">
                <LoadFailNotice what={t('common.assistantsList')} msg={ipcFailText(assistantsUnread, t('common.unknownError'))} />
                <button className="text-[11px] px-1.5 py-0.5 rounded border border-[var(--color-border)]" onClick={loadAssistants}>
                  {t('agent.retryRead')}
                </button>
              </div>
            ) : builtinAssistants.length === 0 ? (
              <div className="text-[11px] text-[var(--color-text-muted)] py-2 text-center">
                {t('common.loading')}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {builtinAssistants.map((a) => {
                  const active = selectedAssistantId === a.id
                  return (
                    <button
                      key={a.id}
                      onClick={() => setSelectedAssistantId(a.id)}
                      className={`px-3 py-2 rounded-lg border text-left transition-colors ${
                        active
                          ? 'border-[var(--color-accent)] bg-[var(--color-accent)]/10'
                          : 'border-[var(--color-border)] hover:bg-[var(--color-hover-overlay)]'
                      }`}
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="text-base leading-none">{a.avatar || '🤖'}</span>
                        <span className="text-[12px] font-medium text-[var(--color-text)] truncate">
                          {assistantDisplayName(a, t)}
                        </span>
                      </div>
                      {a.description && (
                        <div className="text-[10px] text-[var(--color-text-muted)] mt-0.5 line-clamp-2">
                          {assistantDisplayDescription(a, t)}
                        </div>
                      )}
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {setupErr && <div className="text-[11px] text-[var(--color-danger)] mt-2">{setupErr}</div>}
          {jumpToSecurity && (
            <button className="btn-ghost text-[11px] mt-2" onClick={() => setStep(1)}>
              {t('wizard.goSetMaster')}
            </button>
          )}
        </>
      )}

      {/* ── Step 3: Done ── */}
      {step === 3 && (
        <>
          <h1 className="text-lg font-semibold text-[var(--color-text)] mb-1">
            {t('wizard.doneTitle')}
          </h1>
          <p className="text-[12px] text-[var(--color-text-muted)] leading-relaxed mb-4">
            {t('wizard.doneSubtitle')}
          </p>

          {/* 配置摘要 */}
          <div className="rounded-lg border border-[var(--color-border)] p-3 text-[11px] space-y-1.5 mb-4">
            {savedProvider && (
              <div className="flex items-center gap-2">
                <span className="text-[var(--color-text-muted)]">{t('wizard.summaryProvider')}:</span>
                <span className="font-mono text-[var(--color-success)]">✓ {savedProvider.name}</span>
              </div>
            )}
            {selectedAssistantId && (
              <div className="flex items-center gap-2">
                <span className="text-[var(--color-text-muted)]">{t('wizard.summaryAssistant')}:</span>
                <span className="text-[var(--color-success)]">
                  ✓ {(() => { const a = assistants.find((x) => x.id === selectedAssistantId); return a ? assistantDisplayName(a, t) : '' })()}
                </span>
              </div>
            )}
            {skillOutcome?.state === 'enabled' && (
              <div className="flex items-center gap-2" data-wizard-skill-row>
                <span className="text-[var(--color-text-muted)]">{t('wizard.summarySkills')}:</span>
                <span className="text-[var(--color-success)]">✓ {t('wizard.summarySkillsAuto')}</span>
              </div>
            )}
            {/* §229：这一步没读到 ⇒ 那一格说「读不到：原因」；读到了但一个内置技能都没有 ⇒ 整行不显示。
                两种都不许留着那句 ✓「自动启用前 3 个」（它原本是 unconditional 的） */}
            {skillOutcome?.state === 'failed' && (
              <div className="flex items-center gap-2" data-wizard-skill-row>
                <span className="text-[var(--color-text-muted)]">{t('wizard.summarySkills')}:</span>
                <span className="text-[var(--color-danger)]">
                  {t('common.loadFailed', { msg: skillOutcome.msg ?? t('common.unknownError') })}
                </span>
              </div>
            )}
            {/* §328：读到了、写没做成 ⇒ 不许留着那句 ✓「自动启用前 3 个」，报数也不许四舍五入成"全做成" */}
            {skillOutcome?.state === 'enableFailed' && (
              <div className="flex items-center gap-2" data-wizard-skill-row>
                <span className="text-[var(--color-text-muted)]">{t('wizard.summarySkills')}:</span>
                <span className="text-[var(--color-danger)]">
                  {t('wizard.summarySkillsEnableFailed', {
                    done: skillOutcome.done ?? 0,
                    total: skillOutcome.total ?? 0,
                    msg: skillOutcome.msg ?? t('common.unknownError')
                  })}
                </span>
              </div>
            )}
            {/* §412：「启用」与「绑到这位助手」分两行说。绑上了才等于"装完即用"，
                上面那行 ✓ 只说启用，不许替这一行说话 */}
            {skillBindOutcome?.state === 'bound' && (
              <div className="flex items-center gap-2" data-wizard-skill-bind-row>
                <span className="text-[var(--color-text-muted)]">{t('wizard.summarySkills')}:</span>
                <span className="text-[var(--color-success)]">✓ {t('wizard.summarySkillsBound')}</span>
              </div>
            )}
            {skillBindOutcome?.state === 'already' && (
              <div className="flex items-center gap-2" data-wizard-skill-bind-row>
                <span className="text-[var(--color-text-muted)]">{t('wizard.summarySkills')}:</span>
                <span className="text-[var(--color-success)]">✓ {t('wizard.summarySkillsBoundAlready')}</span>
              </div>
            )}
            {skillBindOutcome?.state === 'failed' && (
              <div className="flex items-center gap-2" data-wizard-skill-bind-row>
                <span className="text-[var(--color-text-muted)]">{t('wizard.summarySkills')}:</span>
                <span className="text-[var(--color-danger)]">
                  {t('wizard.summarySkillsBindFailed', { msg: skillBindOutcome.msg ?? t('common.unknownError') })}
                </span>
              </div>
            )}
          </div>

          {/* 凭据保护状态（选择入口已前移到 step 1） */}
          {securityChoice === 'keychain' || encStatus?.credentialProtection === 'keychain' ? (
            <div className="rounded-lg border border-[var(--color-success)] p-3 text-[12px] text-[var(--color-success)]">
              ✅ {t('wizard.protectKeychainDone')}
            </div>
          ) : encStatus?.mode === 'db' || encDone ? (
            <div className="rounded-lg border border-[var(--color-success)] p-3 text-[12px] text-[var(--color-success)]">
              ✅ {t('wizard.encDone')}
            </div>
          ) : (
            <div className="unlock-recovery-warn rounded-lg p-3 text-[11px] leading-relaxed">
              <span className="font-medium">⚠️ {t('secret.unprotectedBadge')}</span> {t('wizard.doneEncOff')}
            </div>
          )}

          {/* 小贴士 */}
          {!securityDone && (
            <div className="rounded-lg bg-[var(--color-hover-overlay)] p-3 text-[11px] text-[var(--color-text-muted)] leading-relaxed mt-3">
              {t('wizard.doneTips')}
            </div>
          )}

          {/*
            首启探针（V4-Iter-147）：放在完成页**最末**——这一页的主信息是"配好了 + 加密状态"，
            这一格是顺手的可选项，不许挤在它前面。整块只在有缓存模型时出现，点「以后再说」就收起。
          */}
          {probeCandidates.length > 0 && !probeSkipped && (
            <div className="rounded-lg border border-[var(--color-border)] p-3 mt-3" data-probe-block>
              <div className="text-[12px] text-[var(--color-text)] font-medium mb-1">🧪 {t('wizard.probeTitle')}</div>
              <p className="text-[11px] text-[var(--color-text-muted)] leading-relaxed mb-2">
                {t('wizard.probeHint')}
              </p>
              <div className="flex items-center gap-2 flex-wrap">
                {probeCandidates.length > 1 ? (
                  <label className="text-[11px] text-[var(--color-text-muted)]">
                    {t('wizard.probeModelLabel')}
                    <select
                      className="select-mini ml-2"
                      value={activeProbeModel}
                      disabled={probing}
                      onChange={(e) => setProbeModel(e.target.value)}
                    >
                      {probeCandidates.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <span className="text-[11px] font-mono text-[var(--color-text)]">{activeProbeModel}</span>
                )}
                <button className="btn-primary text-[11px]" disabled={probing || busy} onClick={runProbe}>
                  {probing ? t('wizard.probeRunning') : t('wizard.probeBtn')}
                </button>
                <button className="btn-ghost text-[11px]" disabled={probing} onClick={() => setProbeSkipped(true)}>
                  {t('wizard.probeLater')}
                </button>
              </div>
              {probeErrShown && (
                <div className="text-[11px] text-[var(--color-danger)] mt-2 leading-relaxed" data-probe-error>
                  {t('wizard.probeFailed', { e: probeErrShown })}
                </div>
              )}
              {probeVerdict && !probeErrShown && (
                <div className="text-[11px] text-[var(--color-text)] mt-2 leading-relaxed" data-probe-verdict>
                  {t('wizard.probeVerdict', {
                    label: t(DELEGATE_CAPABILITY_LABEL_KEY[probeVerdict.entry.capability])
                  })}
                  {/* 判定与开关是两件事（决策③：默认关、逐台点名）。这一句不许省，也不许写成"已开启" */}
                  <div className="text-[var(--color-text-muted)] mt-1">{t('wizard.probeNotEnabled')}</div>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* §328：「完成 / 跳过」那两发的落库结果留在屏上（改前静默关窗 ⇒ 下次开机整趟重走、零提示） */}
      {finishErr && (
        <div className="text-[11px] text-[var(--color-danger)] mt-4" data-wizard-finish-error>
          {finishErr}
        </div>
      )}
      {/* 底部操作 */}
      <div className="flex items-center justify-between mt-6">
        <button className="btn-ghost text-[12px]" disabled={busy} onClick={finish}>
          {t('wizard.skip')}
        </button>
        <div className="flex gap-2">
          {step < FULL_STEPS - 1 ? (
            <button
              className="btn-primary"
              disabled={busy}
              onClick={step === 2 ? handleSetupNext : () => setStep((s) => s + 1)}
            >
              {t('wizard.next')}
            </button>
          ) : (
            <button className="btn-primary" disabled={busy} onClick={finish}>
              {busy ? t('common.processing') : t('wizard.finish')}
            </button>
          )}
        </div>
      </div>
    </Overlay>
  )
}

const Overlay: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="fixed inset-0 z-[9998] flex items-center justify-center bg-[var(--color-modal-overlay)] backdrop-blur-sm">
    <div className="w-[580px] max-w-[92vw] max-h-[88vh] overflow-y-auto rounded-xl bg-[var(--color-surface)] border border-[var(--color-border)] p-6 shadow-2xl">
      {children}
    </div>
  </div>
)

const Summary: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="rounded-lg border border-[var(--color-border)] px-3 py-2">
    <div className="text-[10px] text-[var(--color-text-muted)]">{label}</div>
    <div className="text-[var(--color-text)] mt-0.5 break-all" title={value}>
      {value}
    </div>
  </div>
)

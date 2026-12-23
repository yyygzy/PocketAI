# 墨匣 Moxia / PocketAI — 后续升级台账（2026-11）

> 建立日期：2026-11-30。基准 HEAD `e937af8`（本地、`origin/main`、`gitee/main` 一致）。
> 状态标记：`待决策` / `待运维` / `已规划` / `进行中` / `已落地` / `已否决`
> 优先级：`P0` = 先做（安全/可达性/发布闭合）；`P1` = 高价值（体验/效率）；`P2` = 战略型（协议/商业化/体积）。
> 工作量：`S` ≤ 2 人日；`M` 3–7 人日；`L` 2–4 周；`XL` > 4 周。估算含实现、定向测试与文档回写，不含真机长周期等待。
> 证据口径：内部证据只回源仓库文档/代码；外部证据已回源官方页面（核对日期 2026-11-30）。行号会漂移，关键处同时写函数名或常量名。
> 本台账只建立升级清单，**不代表已排期**；建立时未改动代码、未提交、未推送。

---

## 0. 结论摘要

按“用户价值 / 风险”排序：

1. **先做三件**：`U-06` `.mcpb` 一键安装、`U-01` 本地 MCP 沙箱 + 系统钥匙串、`U-04` 已实现能力的用户入口。
2. **安全底座同步补**：`U-02` 工具定义变更检测、`U-03` 授权根收口、`U-05` 发布资产一致性。
3. **效率项随后**：`U-07` 渐进式工具发现、`U-08` 结构化审计 + Trace。
4. **协议/商业化暂缓**：`U-09` 双栈已落地（部分，`server/discover` 半边已否决，见对应小节）、`U-11` 已落地；`U-10`（OAuth 2.1）已落地（部分：`resource` + 换 AS 重置，CIMD 与增量 scope 暂缓）。

产品当前已有但不要推倒重来的能力：模板 / 连接器目录 / 导入导出、启动命令确认、MCP 工具逐助手勾选、工具默认需确认、注解只收紧不放宽、运行时日志 / 调用记录、环境变量白名单、站点出网策略。这些与 OWASP MCP 安全建议的方向一致。

---

## 一、P0：先做

### U-01 本地 MCP Server 沙箱 + 凭据进系统钥匙串（P0 / L / 代码侧收口，OS 强制已否决）

- **现状**：stdio 启动前的命令确认、每 server 独立 cwd（`serverDir()` 严格校验）、危险 env 键拦截与启动审计已落地。凭据以字段密文落库；Electron `safeStorage` 封装随机字段密钥（Windows Credential Manager / macOS Keychain / Linux Secret Service），首启向导 OS 钥匙串 / 主密码 / 不保护三选一，跳过按钮不再静默选择不保护。v89 为每 server 增加 `allowed_dirs` / `allowed_hosts` / `network_mode` 策略列（默认空 + deny），McpForm 可编辑，启动确认弹窗与启动审计如实标注「尚未由 OS 强制」。
- **收口决策（2026-11-30，用户拍板）**：接受「OS 级强制的可移植性不成立」的现实——探针实测 AC 子进程创建被本机安全软件（腾讯电脑管家系统防护）拦截返回伪造 193，且 per-domain 网络强制需要管理员权限（防火墙规则被拒）。OS 级沙箱 enforcement 不再作为本项的实现目标，转为 U-05 真机清单的评估项；第 1/2 条验收按「策略已保存 + 启动确认/审计留痕 + UI 如实标注未强制」收口，不宣称隔离。
- **已更新决策（2026-11-30）**：新安装在 `safeStorage.isEncryptionAvailable()` 为真时默认推荐 OS 钥匙串保护，覆盖原先“保留 none 默认”的口径；老库缺省仍按 `unprotected` 兼容。钥匙串范围仅为字段密钥，不把每条凭据拆成系统凭据项，以复用现有 reveal、备份与换钥链。
- **Windows 可行性探针（2026-11-30，`scripts/u01-sandbox-probe/win-sandbox-probe.ps1`）**：
  - **已实锤（Q2）**：不提权创建出站防火墙规则直接被拒（"拒绝访问"）⇒ per-domain 网络白名单的 enforcement 需要**管理员权限**（或 WFP/驱动方案）。按既定决策这需要回来重新拍板：默认断网 + 显式全放/不放，或接受安装期一次提权。
  - **已实锤（Q1，本机）**：零能力 AppContainer 档案可按当前用户创建；但带 `SECURITY_CAPABILITIES` 的 `CreateProcessW` 一律 GLE=193。已系统排除：镜像 ACL（cmd.exe 有 ALL APPLICATION PACKAGES RX）、镜像位置（放已授权目录同败）、cwd（换 C:\Windows 同败）、属性表机制（C-7 仅句柄表成功）、本会话沙箱（无沙箱复跑同败）。当前令牌为正常 Medium 完整性。本机 SecurityCenter 显示**腾讯电脑管家系统防护**活跃（Defender 已停用）——第三方安全软件进程钩子拦截 AC 子进程并返回伪造 193 是已知模式，**高度疑似元凶**。
  - **判定办法**：临时退出腾讯电脑管家后复跑探针，C-2/C-3 转成功即坐实；若退出后仍 193，则 AppContainer enforcement 判定为不可移植（不同机器表现不一致），U-01 第 1/2 条验收继续按"策略已保存、透明留痕、不宣称隔离"执行，OS 强制挪到发布门禁（U-05）真机清单再评估。

> **2026-12-11 OS 强制可行性评估（只读 + 探针复跑；未改产品代码）**：
> - **复跑环境**：Windows 11 专业版 26100；Defender 全停（`AMRunningMode=Not running`、`RealTimeProtectionEnabled=False`），腾讯电脑管家实时防护在跑（`QQPCRTP` PID 2924）。结果与 2026-11-30 一致：`appcontainer-creatable=YES`；C-2/C-3/C-4/C-5 带 `SECURITY_CAPABILITIES` 的 `CreateProcessW` 全部 GLE=193（BAD_EXE_FORMAT）；同机制对照 C-7（仅 HANDLE_LIST）/C-8 成功 ⇒ 属性表本身无误，是第三方安全软件进程钩子拦截。`firewall-rule-without-admin=NO`（Access is denied）。
> - **探针保真度缺陷（本次发现并修正）**：原脚本 `icacls /grant "<SID>:(OI)(CI)(RX)"` 缺 `*` 前缀，SID 字符串被当账户名解析失败（"No mapping between account names and security IDs"）⇒「ACL 授权」这一步在此前运行中实际未生效；已改为 `*<SID>` 并单独验证 ACE 可正常写入。该修正只影响证据工具，不改产品行为。
> - **Q1（AppContainer 文件隔离 + stdio 管道）**：本机不可验证（被安全软件拦截），需无第三方安全软件的干净真机才能回答；即便通过，零能力 AC 的网络语义是「全通/全断」，拿不到 per-domain 白名单；且 AC 启动失败是静默的（GLE=193），在装有管家/360 的消费机上无法在安装期判定，同一版本会因机器而异——不适合作为默认安全承诺。
> - **Q2（per-domain 网络白名单）**：前提不成立，**正式否决**。Windows 防火墙出站规则没有 FQDN/域名条件（`-RemoteAddress` 只收 IP/范围/关键字），per-domain 只能靠 WFP callout 驱动（需签名驱动 + 管理员安装）或本地代理 + DNS 固定；前者超出 Electron 应用的可交付范围，后者等价于给每个 server 强制走代理（新功能、新失败面）。「接受管理员权限即可 per-domain」这条假设被推翻。
> - **结论**：维持 2026-11-30 决策——`allowed_dirs`/`allowed_hosts`/`network_mode` 只做「策略保存 + 启动确认/审计留痕 + UI 如实标注未强制」，不宣称隔离；U-05 验收 5 记为「已评估：不可用 ⇒ 维持收口口径」。
> - **若要继续的唯一路径（记录，不立项）**：在干净真机跑修正后的探针回答 Q1；Q2 需另立 WFP 或代理方案，工作量与交付形态都要重新评估。

- **证据**：
  - 内部：`docs/security-audit-ledger.md:224`（SEC-Batch-15 明确未做 OS 级沙箱 / 网络白名单 / CPU 内存限额）；`src/main/mcp/outbound-policy.ts:18-21`（stdio 网络由 OS 直连，当前无法按域名拦截）；`src/main/crypto/os-keychain.ts`（safeStorage 字段密钥封装）；`src/renderer/src/modules/wizard/FirstRunWizard.tsx`（三选一）；`docs/perf-security-audit-2026-11.md:784-828`（SEC-16-08）。
  - 外部：OWASP MCP Security Cheat Sheet §3 Sandbox and Isolate MCP Servers、§6 Authentication / Authorization / Transport Security；https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet.html
- **验收标准**：
  1. 新 server 默认只能访问显式允许目录，越界读写被拒且有可见提示。**（按现状收口：`allowed_dirs` 已落库、启动确认/审计留痕；OS 级强制转 U-05 真机评估，UI 如实标注未强制）**
  2. 默认无网络；开白名单后只放指定域名，异常目标进审计。**（按现状收口：`network_mode=deny` 默认 + `allowed_hosts` 落库留痕；per-domain OS 强制需管理员权限，转 U-05 评估）**
  3. 凭据不出现在配置文件、日志和模型上下文；重启后无需重填。**（完成：safeStorage 保护字段密钥，密文仍落库，备份不带 config.json）**
  4. 首启向导中“不设主密码”是用户显式选择且有风险说明，不再是不可见的默认路径。**（完成：三选一 + 风险勾选）**

### U-02 工具定义变更检测 / rug pull 防护（P0 / M / 已落地）

> 2026-11-30 实施评估（只读摸底，未动代码）：**本项主体已经落地**——迁移 v86 建了 `mcp_tool_definitions` / `mcp_tool_definition_baselines` 两张表；`mcpToolDefinitionFingerprint`（`stableJson` 覆盖 name/description/parameters/mcpAnnotations，sha256，不含本机判定结果）在 `doStart` 内 tools/list 规范化之后对账，start/restart/stdio 自动重启/HTTP 重连/开机恢复五条路径全经过同一收口；命中变更走 `applyDefinitionChangeState` 降级 `permission:'confirm' + forceConfirm:true`（trustReadOnly 词表 auto 与会话级"总是允许"全失效，无人值守直接 UNATTENDED 拒），唯一恢复路径是用户显式 `acknowledgeToolDefinitions`；UI 有 `mcp-def-changed-*` 徽标、变更横幅、全局 toast（事件只带哈希摘要不带自报原文）；`mcp-manager.test.ts` 七组用例钉住建基线/不降级/描述变更/schema 变更+确认恢复/新增工具/告警口径。**残余缺口（评估为 S 档批次，可拍板后一次做掉）**：
> 1. **outputSchema 未纳入指纹**：`normalizeMcpTool` 不读 outputSchema，structured output 投毒指纹看不见。落点：normalize 增收（设长度上限）+ 纳入指纹 payload；旧基线随之全部失配 ⇒ 升级后首轮所有 server 触发一次重新确认（fail-safe，可接受），或指纹 payload 带算法版本择机平滑重算——二选一需拍板。
> 2. **工具被移除不算变更**：对账只遍历当前清单键，server 删工具静默通过。落点：对账时对 baseline 键集做差集，「授权面内工具消失」也进告警/降级。
> 3. **v86 迁移无 real-db 测试**：照 v62/v89 那批 real-db 升级测试范式补一条。
> 4. （记录在案 → 2026-11-30 拍板「做」并落地）WebDAV 合并/全量恢复替换 server 实体时，基线表不在 `reconcileRuntimes` 的身份清单里。落地：身份清单放行后追加「在跑 entry 工具指纹 vs 库里基线」比对——同一 id 被 `DELETE` 后原样写回（身份字段没变）但基线被云端那份换掉、或基线整条消失 ⇒ 摘掉在跑进程，下次 start 按新基线重新对账并如实告警（fail-closed，不静默沿用旧连接的信任）；基线一致不误杀。本方法只在合并/恢复后被调用，日常「定义变化待确认」不受影响。测试：§315 describe 补三条（换基线摘/一致不停/基线没了摘）。
>
> 2026-11-30 落地（缺口 2/3 已实施；缺口 1 已实施，全项收口）：**工具移除差集告警**——对账时对 baseline 键集做差集，server 删工具进 `definition-alert` 事件（新增可选 `removedCount`，digests 用基线哈希，事件体仍不含自报原文）；运行时挂账 `toolsRemovedAwaitingAck`（确认入口依据），MCP 面板横幅在"只有移除、没有定义变化"时也出现（新键 `agent.toolDefRemovedHint`），ack 用当前清单重建基线闭环收窄，确认前每次重连重复告警（与定义变化同一口径）；toast 补 `agent.definitionAlertRemoved` 句。**v86 real-db 测试**（`mcp-tool-definition-v86-real-db.test.ts`）：全新库路径（表存在 + 迁移登记 + 基线往返 + FK CASCADE）与升级路径（drop 后从 database.ts 源码抽取 v86 up 原文重放，不手抄 DDL）。**缺口 1（outputSchema 纳入指纹，fail-safe 口径已拍板）**：`normalizeToolList` 对每个 exposed 工具的 `outputSchema`（非对象 → 无条目）做 `stableJson` 后 sha256，超 `MAX_MCP_TOOL_OUTPUT_SCHEMA_CHARS`（64K，与 inputSchema 同口径）**拒绝启动**——截断会让指纹对截断点之后的变化失明，不如说清楚；指纹 payload 升 v2（`{v:2, name, description, parameters, annotations, outputSchemaHash}`），运行时只存哈希 hex（不存原文，内存边界可控）。**fail-safe 拍板理由**：v2 payload 与 v1 基线必然失配 ⇒ 升级后每台 server 首轮一次「重新确认」——平滑重算会静默换基线、弱化 rug pull 语义（新指纹从未被用户确认就自动当基线＝静默续期旧授权），一次良性打扰换安全正确；对账与 ack 同参取 `outputSchemaHashes`（不一致会导致 ack 后基线与下次对账失配、告警死循环），stop/handleExit 清连接态哈希。测试补四条：outputSchema 变化降级+ack 后闭环、手塞 v1 旧基线升级首轮全量重确认、未声明 outputSchema 不误报、超限拒启动。

> 2026-12-11 验收 4 收口（完整定义入口）：MCP 面板工具行在既有的注解人话摘要（`describeMcpAnnotations`）与两行描述之外，补一个折叠入口「查看完整定义」——展开后只读展示 Server 自报的 `name / remoteName / description / inputSchema / annotations`（JSON 原文，不加工）；`outputSchema` 按 U-02 已拍板口径只存哈希、不保留原文，故展示块下方固定一句说明（`agent.mcpToolDefNote`）而不是渲染占位。状态按 `${serverId}:${toolName}` 与试运行同口径，切换工具不串。四语 key 同步（`agent.mcpToolDefShow/Hide/Note`）；用例 `tests/mcp-tool-definition-viewer.test.tsx` 钉「默认收起 → 展开见 schema/注解 → 再点收回」。

- **现状**：工具名、描述、参数 schema 由 Server 自报；注解已按“只收紧不放宽”处理，但注解本身不可信。没有对完整工具定义做哈希锁定，也没有定义变化后的重新同意。
- **建议方向**：首次授权时保存工具名 + 描述 + inputSchema/outputSchema 的规范哈希；重连时比对；变化时暂停自动授权并弹窗重新确认；UI 用“会读哪些目录 / 是否联网 / 是否删除发送支付”表达风险，保留“查看完整定义”高级入口。
- **证据**：
  - 内部：`src/main/mcp/manager.ts:110-160`（注解只收紧）；`src/shared/mcp-annotations.ts`；`src/renderer/src/i18n/zh.ts:679-680`（注解由 Server 自报）；`src/shared/mcp-catalog-trust.ts`（目录信任库已有雏形）。
  - 外部：OWASP MCP Security Cheat Sheet Key Risks（Tool Poisoning / Rug Pull / Tool Shadowing）、Best Practices §9 Supply Chain Security、§11 Consent & Installation Security；同上链接。
- **验收标准**：
  1. 工具定义哈希随首次授权落库，稳定可复算。
  2. 修改 server 的工具描述或 schema 后重连，必须弹重新确认；确认前不自动授权。
  3. 用例覆盖“定义未变静默通过”“定义变化阻断”“只改描述也阻断”。
  4. 安装/变更页同时给人话权限摘要和完整定义入口。

### U-03 授权根收口（P0 / S–M / 已落地，验收 1/2 通过，验收 3/4 钉住）

> 2026-11-30 客户端侧复核：SEC-16-02/15 已闭合代码侧——交付树无私钥进 Git、`check-no-private-key.cjs` 挂五个 dist 脚本链、v1/v2 兼容矩阵测试齐备（旧 RSA 证/新 Ed25519 证 × 新客户端，公钥未配置时新证 fail-closed）、签发脚本私钥缺失守卫有测试钉住（`tests/license-key-version-sec16-15.test.ts`）。剩余全部是运维动作：私钥移出交付目录并轮换、离线生成 Ed25519 公钥填入 `ED25519_PUBLIC_KEY_B64`（`src/main/license/public-key.ts:18` 注释写明步骤）。2026-11-30 拍板：暂不动（维持待运维）。
> 2026-12-04 收口：仓库外生成新 Ed25519 密钥对，私钥落在 `~/.local/share/pocketai-license/private.pem`（600），`env.sh` 注入 `POCKETAI_LICENSE_PRIVATE_KEY_PATH` 并由 `~/.bashrc` 载入，临时目录已删除；公钥填入 `ED25519_PUBLIC_KEY_B64`。`release-check.mjs` 改为要求仓库外私钥并按 `ed25519:` 前缀分流验签；D 段 6 项全 PASS，签发→验签闭环通过。旧 RSA 证路径未动。状态：代码侧已落地，待下一批安装包带出新公钥。
> **2026-12-11 验收（Windows 重出后）**：`HEAD d9863640`（已推送）的 dist 链跑完，`dist/win-unpacked/resources/app.asar`（15:48:47，晚于 HEAD 15:44:22）内含 Ed25519 新公钥串 `MCowBQYDK2VwAyEAevJc…`，且 asar 内无 `license-private.pem` 字符串。NSIS 装机版（320.4MB，15:51:46）+ Portable（259.9MB，16:03:08）均已收拢到 `artifacts/`，`check:update-yml` 双目录通过。验收 1/2 闭合；验收 3/4 已由 `tests/license-key-version-sec16-15.test.ts`（v1/v2 兼容矩阵）钉住，不重复实跑。

- **现状**：私钥已移出仓库并轮换（2026-12-04）；公钥已填入 `ED25519_PUBLIC_KEY_B64`（`MCowBQYDK2VwAyEAevJc…`）；代码侧签发→验签闭环通过；Windows 安装包已于 2026-12-11 按 HEAD `d9863640` 重出并带出（asar 内含公钥串、无私钥字符串），Linux AppImage/deb 已于 12-04 重出含新公钥。
- **建议方向**：私钥已移出交付目录并轮换；公钥已写入 `ED25519_PUBLIC_KEY_B64`；Windows + Linux 安装包均已按 `d9863640` / `2f07f35` 重出带出新公钥；保留旧 RSA 证长期并存策略，签发过渡矩阵见 U-11。
- **证据**：
  - 内部：`docs/perf-security-audit-2026-11.md:166-205`（SEC-16-02 状态“修复中”，历史）；`docs/security-audit-ledger.md:225`（用户运维待办，历史）；`src/main/license/public-key.ts:18`（现为非空公钥串 `MCowBQYDK2VwAyEAevJc…`）；本文件 2026-12-04 收口条。`HANDOVER.md:341-348` 的“私钥未进 Git 但留在磁盘”为历史快照，以本节为准。
- **验收标准**：
  1. 交付树与安装包中均无 `build/license-private.pem`。**（已验收：asar 内 MISS 该串）**
  2. 公钥常量非空，新证验签通过，伪造证被拒。**（已验收：asar 内含公钥串；闭环测试 `tests/license-key-version-sec16-15.test.ts` 钉住）**
  3. 有 v1/v2 兼容矩阵测试：旧证在新客户端、旧客户端遇新证均有明确结果。**（测试钉住）**
  4. 签发脚本在没有私钥的环境下不能签发。**（测试钉住）**

### U-04 已实现能力的用户入口（P0 / M / 已落地，⑤ 已否决）

> 2026-11-30 实施评估（只读摸底，未动代码）：逐条核对后的现状与落点，按改动面从小到大排列（台账旧写的 `src/main/run-tool-scope.ts` 实际在 `src/main/agent/run-tool-scope.ts`）：
> ① **dry-run 徽标旁入口（S）**：dry-run 回放后端/IPC/preload 全通，入口已藏在轮次检查器 `AgentRunInspector.tsx` 两层折叠之后（`agent-run-dry-replay` testid），四态徽标 `TraceReplayStatus.tsx` 纯展示（注释即契约「不提供执行入口」）。落点：徽标旁为 `replayable` 态加按钮复用 `replayTraceDryRun`；i18n `agent.traceReplay.*` 键已齐，需补四语 + 改 `renderer-trace-replay-status-437.test.tsx` 断言。真机验收仍要跑一轮。
> ② **内置助手一键复制（S）**：复制链路全有（`ASSISTANT_DUPLICATE` IPC + `assistantRepo.duplicate` 会复制 toolPermissions + 助手市场/能力中心两处 UI）；落点：`CapabilityCenter.tsx` 授权区内置助手行 disabled 按钮改可点、复制后直接进编辑器（沿用 `AssistantMarket.handleDuplicate` 口径）；免费版满额失败口径照抄，`assistant-repo.test.ts` 钉 duplicate 语义不动。
> ③ **子会话消息卡展开（S）**：子会话唯一入口在轮次检查器「打开子代理过程」。落点：`AgentMessageCard.tsx` 委派卡加展开按钮挂既有 `onOpenSubSession` 链（返回锚点已实现）；**不做侧栏展示**——`conversation-list-agent-visibility-440.test.ts` 钉死子会话不进侧栏，不动这条口径成本最低。
> ④ **per-run 授权助手级开关（S–M）**：全局开关已有（设置页 `settings-per-run-grant`，缺省关），缺的是助手级。落点：`AssistantRecord` 加字段 + `engine.ts` `resolveRunToolScope` 调用处加「全局 AND 助手」一层判断 + `AssistantEditor` 工具权限区 UI；注意 `checkRunToolScopeForResume` 续跑复核不能因开关关闭误判旧 run 的落库 scope。
> ⑤ **低配档自动收起入口（M–L，建议单独拍板）**：现状全是「常驻入口 + 触发后提示」，`ZeroToolCallNotice.tsx:49` 注释明写「只提示、不阻断」是既有契约；要收起需把 `local-capacity` 档位与 `tool-capability` tier 经 policy 快照下发渲染端（渲染层不参与判断的纪律），处理 unknown 档不得误收，改动面横跨 ChatView/PopupApp/Composer 且多处断言要重写——这改的是「提示 vs 收起」的产品口径，不只是补入口。
> **建议排期**：①②③ 合成一个 S 档批次先做（同一主题「能力够得着」，风险低、断言改动少）；④ 随后单独一批；⑤ 拿着这条评估单独拍板。
>
> 2026-11-30 落地（①②③④ 已实施，⑤ 仍待拍板）：①replayable 徽标可点触发账本回放（busy 置灰，结果复用检查器渲染，四语文案同步改写）；②能力中心授权区内置助手行改可点复制、复制后直接进编辑器 focusMcp；③委派返回卡按 `parseDelegationResultChildPrefixes` 的 8 位前缀唯一命中给入口，ChatModule 经 `listChildConversations` 拉直接子会话（读失败按空处理），侧栏口径不动；④助手级 per-run 授权三态（迁移 v90：`assistants.per_run_tool_grant` 可空列，NULL=跟随全局/false=显式禁/true=显式允许，全局开关是总闸只做收窄），判定收敛在纯函数 `assistantAllowsPerRunGrant`（引擎 run 准入与 policySnapshot/RunbookPanel 勾选 UI 消费同一份），AssistantEditor 工具权限区三态 checkbox，duplicate 与 toolPermissions 同口径复制，save 区分「未传保持」与「显式 null 重置」。测试：`assistant-per-run-grant-real-db.test.ts`（真库迁移/三态往返/未传保持/duplicate）+ 437 徽标测试更新；⑤低配档自动收起（M–L）2026-11-30 拍板「不藏」：维持 `ZeroToolCallNotice`「只提示、不阻断」既有契约，本项否决收口。

- **现状（2026-12-17 复核）**：①②③④入口已挂齐并完成四语覆盖；dry-run 真机一轮验收仍待外部条件，子会话不进侧栏的口径不动；⑤已拍板否决，维持 `ZeroToolCallNotice`「只提示、不阻断」。
- **建议方向**：把 dry-run 挂到回放四态徽标旁；per-run 授权做成助手级显式开关；内置助手在 MCP 授权页给“一键复制为我的助手”；低配档能力检测从“只提示”升级为自动收起不可用工具入口；子会话至少在消息卡片里可展开。
- **证据**：
  - 内部：`docs/product-plan-2026-11.md:106,158,183`；`src/main/run-tool-scope.ts:18`；`src/shared/types.ts:1909,3509`；`docs/agent-multi-role-plan.md:233,387`；`src/renderer/src/i18n/zh.ts:655,1051,2151`；验收清单 B51。
- **验收标准**：
  1. 回放徽标旁有可点的 dry-run 入口，真机走完一轮并留验收记录。
  2. per-run 授权开关默认状态、开启后行为、关闭后忽略 scope 均有测试。
  3. 内置助手点 MCP 工具时给出一键复制路径，复制后立即可勾选。
  4. ⑤低配档自动收起入口已拍板否决：维持 `ZeroToolCallNotice`「只提示、不阻断」，不隐藏工具循环/截图问答/长任务续跑入口；Linux 可操作提示另按既有口径跟踪。

### U-05 发布资产一致性与真机闸门（P0 / M / 已验收 1/2/5 通过，3/4 未验）

> 2026-11-30 拍板：暂跳过（维持待运维）。
> 2026-12-04 代码侧补强（未替代真机闸门）：`check-update-yml.cjs` 从只比 version 升级为逐资产核对 `files[].sha512/size` 与 `path` 指向，现有 dist 的 latest.yml / latest-linux.yml 均通过；`release-check.mjs` 修正 AppImage 文件名正则（兼容 x86_64），产物段现能识别并校验 AppImage 魔数。
> 2026-12-04 后续（详见第九/十/十一/十三/十四节）：Linux 资产已按当前 HEAD 重出并通过 `check:update-yml`；Linux 真机启动与截图平台闸门已验、跨 DPI 只闭合单屏缩放口径；macOS 截图授权 CI 分支与四语上屏已补但真机仍列未验；**WPS CSV 已按 B260 口径在 Linux WPS 真机补验（中文/逗号/引号/内嵌换行同格未拆行、日期按数值解读；编辑栏逐字序列值未取到）**；**B241 XLSX 公式也已按同口径在 Linux WPS 真机补验（缓存值显示、四类错误码逐格一致；跨表/IF/循环引用无缓存边界成立，编辑栏未取到）**；HANDOVER 当前 HEAD/资产批次/未验项三项已同步。**仍待运维**：Windows 包按当前 HEAD 重出、macOS 真机授权 / 混合 DPI 多屏、Windows WPS COM 三路（脚本已备、待 Windows 实跑）、U-01 转入的 OS 强制评估、tag/Release。
> 2026-12-11 核对（未改代码、未重出，历史快照）：`git rev-parse HEAD` = `09811820`（14:22:54 提交，工作区干净）；Windows NSIS（335.9MB，14:13）+ Portable（272.5MB，14:25）已于当日重出并收拢到 `artifacts/`，但 `dist/win-unpacked/resources/app.asar`（14:11:02）早于该提交⇒ **实际批次 = `68baa2b8`，落后 HEAD 一个提交**；`check:update-yml` 对 `dist/` 与 `artifacts/` 均通过。**拍板：先记账，待代码项收口后统一重出一次**。
> **2026-12-11 最终验收（按 HEAD `d9863640` 重出）**：
> - **HEAD `d9863640`（15:44:22，已推送）** → 构建链 `npm run dist` 跑完，`dist/win-unpacked/resources/app.asar`（15:48:47）晚于 HEAD，内含 U-02（`mcpToolDefShow`/`mcpToolDefNote`/`mcpToolDefinitionFingerprint`）、U-10（`normalizeOauthResource`/`oauthIssuerChanged`/`buildOauthAuthorizationUrl`）锚点 + Ed25519 新公钥，且 asar 内无 `license-private.pem` 字符串。
> - **NSIS 装机版** `dist/Moxia-1.3.0-x64.exe`（320.4MB，15:51:46）→ `artifacts/` 同步；**Portable**（259.9MB，16:03:08）→ `artifacts/` 同步；`latest.yml`（dist + artifacts）均重写为 16:03:08（sha512 一致，size 335,934,694）。
> - `check:update-yml` 对 `dist/` 与 `artifacts/` **双目录通过**（version 1.3.0、sha512/size 一致）。
> - 批次对齐验收 1 通过、sha512/size 验收 2 通过；macOS 真机授权、混合 DPI 多屏、Windows WPS COM 三路仍未验（验收 3）；HANDOVER 同步更新（验收 4）；OS 强制评估 2026-12-11 已评估维持收口口径（验收 5）。
> - `artifacts/` 仍无 `SHA256SUMS.txt`（latest.yml 有 sha512 用于增量更新；SHA256SUMS 为外部分发完整性补充，低优先级待评估）。
> **2026-12-17 入口/四语/测试复核（已改代码与测试，未重出包、未动真机结论）**：
> - **入口**：核心闸门 `check:update-yml` 早有 npm（`package.json`）+ CI（`.github/workflows/release.yml`）双入口；发布前总检查 `release-check.mjs`（覆盖验收 1/2：产物/清单核对、签发→验签闭环）此前只能手写 `node scripts/release-check.mjs`，无任何 npm 入口——同 U-04「能力够不着」同构。本轮补 `check:release` / `check:release:quick`（后者 `--quick` 跳 tsc+build）两条入口。
> - **四语**：U-05 是发布/CI 侧闸门，无上屏文案，四语 N/A；应用内更新入口 `upd.*`（currentVersion / available / checkBtn 等）zh/en/ja/ko 早已齐，本次只读复核未改 i18n。
> - **测试**：`tests/check-update-yml.test.ts` 原有 4 例（全对 / sha512 不符 / size 不符 / 资产缺失），本轮补 4 例（version 不符、顶层 path 不在 `files[]`、双清单任一份坏即红、中文清单 `最新.yml` 按清单核对并 WARN 而 `builder-debug.yml` 不参与）+ 2 条入口回归钉（两条 npm 脚本指向正确），累计 10 例。
> - **台账纠错**：上条「`artifacts/` 仍无 `SHA256SUMS.txt`」为旧快照——该文件已由 `scripts/collect-installers.cjs` 自动生成，`artifacts/SHA256SUMS.txt` 实际存在（NSIS + Portable 两条 sha256）；SHA-512（latest.yml 增量更新）与 SHA-256（外部分发完整性）两套互补，勿混。真机验收 3（macOS 授权 / 混合 DPI / Windows WPS COM）结论不变，仍是运维项。

- **现状（2026-12-17 复核）**：Linux 资产已于 2026-12-04 按 HEAD `2f07f35` 重出并对齐；Windows **NSIS 装机版 + Portable** 已于 2026-12-11 按 HEAD `d9863640` 重出并收拢到 `artifacts/`（批次对齐、`check:update-yml` 双目录通过）；`SHA256SUMS.txt` 已由 `collect-installers.cjs` 自动生成并存在；入口/四语/测试本轮复核闭合（`release-check.mjs` 补 npm 入口、`check-update-yml.test.ts` 补至 10 例、四语 N/A 但 `upd.*` 齐）；WPS 打开 CSV（B260）与带公式 XLSX（B241）均已于 2026-12-04 在 Linux WPS 真机补验（见第十三、十四节）；**macOS 截图授权真机、跨 DPI 多屏、Windows WPS COM 三路仍未闭合**；tag/Release 未发。
- **建议方向**：Windows/Linux 资产均已对齐各自 HEAD 与 `latest*.yml`；U-01 OS 强制已评估否决（维持收口口径）；剩余真机闸门——macOS 截图授权真机步骤（见第十一节）、混合 DPI 多屏、Windows WPS COM 三路（在 Windows 跑 `scripts/wps-com-probe.ps1 -XlsxPath data\tmp\wps-b241-sample.xlsx -OpenWorkbook`）、tag/Release 状态复核；`SHA256SUMS.txt` 已自动生成（验收 2 的 sha512 与之互补，非缺口）。
- **U-01 转入的 OS 强制评估（2026-11-30，2026-12-11 已评估）**：在多台干净真机（无第三方安全软件 / 有腾讯管家或 360 等各一台）复跑 `scripts/u01-sandbox-probe/win-sandbox-probe.ps1`，回答两问：① `SECURITY_CAPABILITIES` 子进程（文件隔离 + stdio 管道）在无安全软件机器上是否可用；② 接受管理员权限的前提下防火墙 per-domain 规则是否可稳定下发。两问均通过才重新立项 OS 强制实现；任一不通过则维持「策略保存 + 透明留痕」收口口径。**2026-12-11 结论：② 前提不成立（防火墙无 FQDN 出站条件，per-domain 需 WFP 驱动或代理）⇒ 正式否决；① 本机被管家拦截无法验证，且即使可用也只是全通/全断网络语义，不作为产品承诺。详见 U-01 节 2026-12-11 评估条。**
- **证据**：
  - 内部：`HANDOVER.md:259,326`；`docs/release-notes-1.3.0.md:10,153`；`docs/product-plan-2026-11.md:56,160`；`docs/agent-multi-role-plan.md:3`；`scripts/u01-sandbox-probe/win-sandbox-probe.ps1`（U-01 转入）。
- **验收标准**：
  1. `git rev-parse HEAD` 与各平台 Release 资产批次一致。**（2026-12-11 已验收：Windows NSIS/Portable 均晚于 HEAD `d9863640`，Linux 已于 12-04 对齐 `2f07f35`）**
  2. `check:update-yml` 对每个平台的 sha512/size 通过。**（2026-12-11 已验收：Windows dist + artifacts 双目录通过，Linux 12-04 通过）**
  3. 真机清单中 macOS 授权、跨屏 DPI、WPS CSV/XLSX 均有明确通过/失败记录；WPS CSV（B260）与 XLSX 公式（B241）于 2026-12-04 Linux WPS 真机有通过记录，macOS 授权、跨屏 DPI 与 Windows WPS COM 三路仍无记录。
  4. HANDOVER 当前 HEAD、资产批次、未验项三项同步更新。**（2026-12-11 本轮回写后同步）**
  5. U-01 转入的 OS 强制评估有明确结论（可用 ⇒ 重新立项；不可用 ⇒ 维持收口口径）。**（2026-12-11 已评估：Q2 前提不成立、Q1 不可验证 ⇒ 维持收口口径）**

---

## 二、P1：高价值

### U-06 `.mcpb` 一键安装 + 内置运行时 + 可信目录（P1 / L–XL / 已落地 2026-12-02）

> 2026-11-30 实施评估（只读摸底 + `.mcpb` 规范调研，未动代码；供拍板）：
>
> **格式现状**：`.mcpb`（原 DXT 改名）＝ zip 包 + `manifest.json`（spec v0.4，schema `additionalProperties:false` 拒未知键）。关键结构：`server.type`（node/python/binary/uv）+ `server.mcp_config`（command/args/env，唯一必需启动配置；`entry_point` 只是信息性）+ `user_config`（安装期表单：type/title/description/default/required/**sensitive**→掩码+OS 钥匙串，directory/file 原生选择器）+ `compatibility`（platforms/runtimes 闸门）+ `tools/prompts` 自申报清单（仅展示，运行时不强制）。变量替换只发生在 args/env：`${__dirname}`/`${user_config.KEY}`/`${HOME}`/`${DESKTOP}`/`${DOCUMENTS}`/`${DOWNLOADS}`/`${pathSeparator}`。`platform_overrides` 可按平台覆盖 command/args/env。注意：manifest **没有** `mcpServers`/`format` 字段（那是 claude_desktop_config.json 的结构和讹传）；`sensitive` ≠ 安全边界——值最终仍以 env 明文进 server 进程。
>
> **仓库可复用面**（都已有，不用新建）：① zip 解包——`unzipper` 依赖已在 package.json，backup-service.ts:814 有 zip-slip 防护先例可照抄；② JSON 导入链路——`importMcpPackageText`（mcp-import-service.ts:58）已含校验和/M7 命令行安全检查/危险 env 键拒绝/凭据清空/`trustReadOnly:false` 强制，.mcpb 最终产物就是一份 McpImportDraft，走同一条收口；③ 便携运行时先例——`downloadPortablePython`（src/main/python-runtime.ts:388）钉版 SHA256 + 自研 tar 流式解压 + 版本验证，**便携 Node 尚不存在**（node 现在完全依赖本机 PATH + win-shim .cmd 垫片，win-shim.ts）；④ 凭据——`safeStorage 封字段密钥 + encryptSecretMap AES-GCM 落库 + 掩码/揭示令牌`（os-keychain.ts、field-encrypt.ts、mcp-server.repo.ts:208）已覆盖 MCP env/headers，.mcpb `sensitive` 项落库零新机制；⑤ 目录级信任——`catalog-trust.ts` 已有 Ed25519 信封验签 + serial 高水位 + 条目撤销（**目录级**，非单包签名；MCP 目录条目无 publisher 字段）；⑥ 拖拽 UI 先例——PopupApp.tsx:378/Composer.tsx:653 的 `dataTransfer.files` 模式。
>
> **缺口**：.mcpb 包解析（manifest 严格校验 + 变量替换引擎）、**便携 Node**（要复刻 python-runtime 的钉版下载，新增下载源与哈希维护）、单包 publisher/签名（Anthropic 格式本身无签名，私下分发包零信任锚）、解包落盘约定（建议 `serverDir(id)` 旁边加 bundles 目录并进 identity/清理口径）。
>
> **安全要点**（实施时必须收口）：解包 zip-slip/大小上限（照 backup 先例）；`mcp_config.command` 现有 M7 检查拒元字符，但 `${__dirname}/xxx.exe` 是绝对路径形态——需定「命令必须是 node/python 裸名或解包目录内相对路径、展开后 resolve 落在解包目录内」的白名单口径；`compatibility.runtimes` 要与本机实际运行时版本对账，不满足拒装；`user_config` 值全部过 zod 资源上限。
>
> **建议分批**（每批独立可验收）：
> - **批次①（S–M，建议先做）**：.mcpb 安装主链路——拖入/选文件 → 解包（zip-slip+大小闸）→ manifest 严格校验 → `mcp_config` 变量替换 + `user_config` 安装表单（sensitive 走现有加密落库）→ 生成 draft 走既有导入收口 → MCP 面板出现为普通 server（含定义指纹/U-02 告警全套）。UI 预览页展示自申报 tools/prompts + 命令行（SEC-2 摊开）+ 未知来源警告。不依赖本机没有的东西：node 类型要求本机有 node（现状），python 类型走现有 venv/pip。
> - **批次②（M）**：便携 Node 运行时——照 python-runtime 先例钉版下载 Node（nodejs.org dist / node-build-standalone），server 级「运行时来源」选项；达成验收 2「不依赖预装运行时」。
> - **批次③（M–L，需单独拍板）**：可信目录 + publisher——目录条目加 publisher 字段、.mcpb 包级签名信封（PockeAI 扩展字段或伴随 .sig 文件，catalog-trust 的钥匙/验签机制可复用）、安装页信任等级展示。
> - **不做**：`uv` 类型（v0.4 新增，本机无 uv 运行时）、自动更新（私下分发包官方也不自动更新）、`_meta` 平台静态响应。
>
> **拍板（2026-11-30）**：按三步走；批次②便携 Node 做；批次③验签走 B 档（PockeAI 自建包级签名信封）。
>
> **批次①落地（2026-11-30，.mcpb 安装主链路）**：
> - `src/shared/mcpb.ts`（纯函数，shared 供双端）：manifest 严格校验（版本 0.1–0.4 兼容旧 `dxt_version`、name/version/author/server.mcp_config 必填、字段资源上限、uv 明确拒装、未知字段宽松忽略）；变量替换引擎（`${__dirname}`/`${user_config.KEY}`/`${HOME}`/`${DESKTOP}`/`${DOCUMENTS}`/`${DOWNLOADS}`/`${pathSeparator}`，未知变量 fail-closed 抛错不静默留壳，multiple 值整参引用展开成多参）；**command 白名单**（裸命令名走 PATH 与 JSON 导入同口径，路径形态 resolve 后必须落在解包目录内，防 `..`/绝对路径越界）；`user_config` 值归一（required/未知键/number+boolean 强转/min-max/multiple 按行拆分，sensitive 不预填）；`buildMcpbDraft` 收口危险 env 键拒收（与 zod 同一把 `isDangerousMcpEnvKey`）。
> - `src/main/mcp/mcpb-install.ts`：两段式 `inspectMcpbFile`/`installMcpbFile`——**install 不信任 inspect**（重新开包全量重校验，两段之间文件可换）；zip-slip 防护（entry 名归一 `\`→`/`、拒绝对路径/盘符/`..` 段、resolve 后必须在解包目录内）+ 资源闸（文件 256MB / entry 2 万 / 单 entry 解压 128MB / 总量 1GB，**流式计数超限即销毁流**，防解压炸弹）；解包落盘 `MCP_EXTENSIONS_DIR/bundles/<name>-<version>-<hash8>/`（同包重装整目录重来）；落库走 `mcpServerRepo.save`（trustReadOnly:false 强制、env 字段级加密、command/args 自动 `${DATA_DIR}` token 化可移植、M7 命令行检查、入口文件存在性检查、同名加序号并存）。**不走 stripMcpSecrets**：manifest env 是包声明且用户安装确认过的启动配置（JSON 导入清空是因为那文件会被转发分享），repo 加密兜住静态存储。落库后即为普通 server：定义指纹/U-02 告警/授权确认全套机制自动生效。
> - IPC `MCP_MCPB_INSPECT`/`MCP_MCPB_INSTALL` + preload `inspectMcpb`/`installMcpb`；渲染层 `McpMcpbModal`（预览页摊开自申报 tools/prompts（明确标注「自报」）+ 启动命令预览（SEC-2）+ 固定未知来源警告 + user_config 表单（sensitive 密码框，directory/file 批次①先文本框））；MCP 面板新入口「安装插件包」；i18n `agent.mcpb*` 四语齐。
> - 测试：`mcpb-shared.test.ts` 18 例（校验/替换/白名单/归一/草稿/预览）+ `mcpb-install.test.ts` 7 例（自建 store 模式最小 zip 写入器，可控构造 `../evil.txt` 恶意包：端到端落库/zip-slip 拒绝且不落盘/command 越界拒/平台白名单拒/required 拒+重装并存）。**真机验收未做**（拖入→预览→安装→启动一轮），随批次②一起验。
> - 批次②/③未动：便携 Node 与包级验签仍待实施。
>
> **批次②落地（2026-12-01，便携 Node 运行时）**：
> - `src/main/node-runtime.ts`（照 python-runtime 同款先例）：官方 dist 钉版 `NODE_VERSION='22.23.5'`、`NODE_PINNED_SHA256` 六平台键（win32-x64/win32-arm64 用 zip，darwin/linux 用 tar.gz；哈希取自 `nodejs.org/dist/v22.23.5/SHASUMS256.txt`，落地前已在线复核一致）；下载走 safeFetch（逐跳校验+200MB 闸+3 次重试，每次下载后 `verifyNodeArchiveHash` timingSafeEqual 钉版比对，不过按下载失败重试，**绝不解压执行**）；解压：Windows 用已有 unzipper 依赖（`safeZipEntryRelPath` zip-slip 防护+流式计数防炸弹，照 mcpb-install 先例），unix 复用 python-runtime 导出的 `extractTarGz`（GNU 长名+symlink 越界拒绝）；exe 位置 win=`<dir>/node-v22.23.5-win-x64/node.exe`、unix=`…/bin/node`；`portableNodeBinDir()` 供 PATH 前置（win=包根目录自带 node.exe/npm.cmd/npx.cmd，unix=包内 `bin/`）；`probe`/`listNodeRuntimes`（便携优先+系统补充）/`getPortableNodeInfo`。
> - **全局开关 `mcp_builtin_node_enabled`（app_config，默认关，失败关闭）**：`src/main/mcp/builtin-node-switch.ts` 独立模块（node-runtime 不被拖进 DB/electron 链，单元测试保持轻）；manager stdio 分支 `runtime==='node'` 且开关开且便携 Node 存在 ⇒ 便携 Node 可执行目录前置到子进程 PATH（照 python venvBinDir 手法）——裸 node/npm/npx（含 .mcpb node 包的 npm 启动链）命中内置运行时，win-shim `findCommandInPath` 按同一 PATH 探测 `.cmd/.exe` 行为一致；开关关/便携不存在/非 node 运行时与旧版完全一致。**选全局开关而非 record 级字段**：免迁移 v91、免编辑器 UI 迁移，裸命令与 mcpb 包一并受益。
> - IPC `NODE_RUNTIME_LIST`/`NODE_RUNTIME_DOWNLOAD`/`NODE_BUILTIN_SWITCH_GET`/`NODE_BUILTIN_SWITCH_SET`（types.ts `'node:runtime-*'`/`'node:builtin-switch-*'` + handlers/mcp.ts safeHandle + preload 4 方法）；渲染层 McpForm `runtime==='node'` 块：运行时列表（便携/系统）、检测/下载便携 Node 按钮、内置解析开关（勾选即写 app_config 立即生效）；开关读失败显式报错不静默（§250 闸门口径）；i18n `agent.f.node*`/`builtinNode*` + `outbound.entry/purpose.nodePortable` 四语齐。
> - 出网清单：`outbound-registry.ts` 新增 `node-portable` 条目（`NODE_DIST = https://nodejs.org/dist/v22.23.5/`，transport safeFetch，files=['node-runtime.ts']），outbound-coverage 闸门通过。
> - 测试：`node-runtime.test.ts` 20 例（钉版表完整性/URL 形态/校验匹配与不匹配/zip-slip 拒绝/便携存在性与 binDir 形态/下载链路：不支持平台、坏 zip 解压失败、非 2xx 重试 3 次、哈希不过不解压重试 3 次）+ `mcp-manager.test.ts` 新增 4 例（开关关不前置/便携不存在不前置/开关开 PATH 首位命中便携目录且保留系统 PATH/binary 运行时不受影响）。typecheck 通过；全量回归 **8154 通过 / 10 失败**（失败全为既有环境性基线：float32×3、DST×3、ECONNREFUSED、error-boundary、attachment isPackaged 收集期、shell-tools 心跳，无新增失败）。**真机验收未做**（下载→开关→裸 node server 启动一轮，随批次③一起验）。
>
> **批次③落地（2026-12-01，B 档包级签名信封 + 信任等级展示）**：
> - **信封形态**：包内伴随文件 `pocketai-signature.json`（`pocketai-mcpb-signature/1`），单文件拖入的安装体验不变、签名随包走。签名覆盖 = manifest 规范 JSON + **全部包内文件的 SHA-256 清单**（不只是 manifest——防"签名 manifest、换 payload 文件"）；Ed25519 + base64url 86 字符签名，规范 JSON（递归键排序）与目录信封同一套规则（`shared/mcp-catalog-trust.ts` canonicalJson）。
> - `src/shared/mcpb-signature.ts`（纯函数/数据，双端可用）：信封 schema（payload.manifest 保持 unknown，验签通过前一律不可信）、`mcpbSignatureSigningInput`、`safeZipEntryRelPath`（zip-slip/绝对路径/盘符/`..` 归一守卫，原 mcpb-install/node-runtime 的两份私有实现收口到这里）；`src/main/mcp/zip-entry.ts`：`readEntryBounded` 流式读取（超限销毁流）三处共用。
> - `src/main/mcp/mcpb-signature.ts`：`verifyMcpbSignature(fileBytes)` 四态——`unsigned`（无信封，批次①行为不变）/ `invalid`（信封损坏、manifest 与信封不一致、包内文件与签名清单不一致、签名不符 ⇒ **fail-closed 拒装**）/ `untrusted`（信封自洽但 keyId 不在本地信任库 ⇒ 按未验证来源处理）/ `verified`（信任库命中 + Ed25519 验签通过）。信任库复用 catalog-trust（`findTrustedKeyPem` 新导出：库内公钥损坏视同不在信任库）。
> - `mcpb-install.ts` 接入（两段式口径不变）：inspect 阶段验签，invalid 直接 `{ok:false}` 拒绝预览；install **不信任 inspect**——重跑验签，invalid 抛错拒装，untrusted 降级安装但在 warnings 明示「按未验证来源安装」；解包循环对带签名清单的包逐 entry 复核 SHA-256（写盘前最后一道），签名信封自身不落盘到解包目录。
> - **发布侧签名工具** `scripts/sign-mcpb.mjs`：`node scripts/sign-mcpb.mjs <pkg.mcpb> <keyId> <ed25519私钥.pem>`——读包 → 文件清单 + manifest 规范 JSON → Ed25519 签名 → 包内写入信封重打包（store 模式）覆盖原文件。私钥只在发布机用（check-no-private-key 继续扫仓库）。冒烟通过（真实包签名 → 信封入包 → 结构复查）。
> - **目录条目 publisher 字段**：`catalogEntrySchema`/`McpCatalogEntry` 加 `publisher?`（签名目录条目可声明，纯展示不参与安全判定），目录卡片显示「发布者：X」。
> - **安装页信任等级三态展示**（McpMcpbModal）：verified 绿条（keyId + 公钥指纹前 16 位，注明 manifest 与全部文件已核对）/ untrusted 黄条（keyId + 提示可在设置导入公钥）/ unsigned 保持原「未知来源」警告。inspect IPC 返回值带 `signature` 结论（preload 类型同步）。
> - i18n `agent.mcpbSigVerified`/`agent.mcpbSigUntrusted`/`agent.catalogPublisher` 四语齐。
> - 测试：`tests/helpers/minizip.ts`（store 模式 zip 写入器 + `signEntries` 自签 helper + Ed25519 密钥对生成，mcpb-install.test 的内联写入器收口到此）；`mcpb-signature.test.ts` 12 例（四态全路径 + manifest 被换/文件被换/清单缺文件/坏 JSON/信封格式错/钥匙不匹配/库内公钥损坏）+ `mcpb-install.test.ts` 新增 5 例（inspect verified/untrusted 拒 invalid、install 落库成功且信封不落盘、untrusted 安装带警告、篡改 manifest/文件 fail-closed 拒装）。typecheck 通过；全量回归 **8172 通过 / 9 失败**（全为环境性基线，无新增失败）。**真机验收未做**（真机签名包→导入公钥→安装展示 verified 一轮，批次①+②+③ 一起验）。
>
> **真机验收进展（2026-12-02，本机打包版首轮）**：
> - 出包：`npm run dist` 全链成功（NSIS + Portable，26 分钟；electron 44.4.5 下载、native rebuild、signtool 签名、blockmap 全过）。产物：`artifacts/Moxia-1.3.0-x64.exe` 269.3MB、`Moxia-1.3.0-Portable-x64.exe` 269.0MB、`dist/win-unpacked` 1069MB、`app.asar` 304.4MB（与 U-12① 后基线 319,129,191B 一致）。安装器较 12-01 版小 ~35MB（内容排序/压缩差异，win-unpacked 体积持平佐证非资产丢失）。
> - 今日变更入包证据（asar 字符串核验全过）：U-12③ 迁移进度通道/进度窗、U-09 协议版本 2026-07-28/MRTR 人话、U-12④ migration_resume 断点键。打包看门测试（onnxruntime-web 排除 / typescript 保留）4 例全过。
> - 冷启动冒烟（win-unpacked 双击等价，真机路径 `%APPDATA%/Moxia/data/logs/main.log`）：**ready-to-show 1252ms / 首帧可见 1292ms**（目录初始化 252ms、DB 打开+迁移 369ms、主窗创建 815ms；渲染端 module-loaded 30ms / react-submitted 43ms）；全会话 **0 WARN / 0 ERROR**。
> - 顺手修复两处验收工具缺陷（未提交）：① `boot-perf-summary.mjs` 默认日志目录过时（1.3.0 数据目录带 data 段）→ 默认探 `Moxia/data/logs`；② 渲染端 boot: 打点双写 `[perf]`（recordPerf 无条件落日志 + steward PERF_EVENT 再落一遍）→ recordPerf 增 `silentLog` 选项，boot: 前缀静默入缓冲。perf/steward 14 文件 106 例全过。
> - 四态验收资产已备：`dist-build-20261129/acceptance/`（probe-unsigned / probe-signed / probe-tampered .mcpb + acceptance-test-public.pem + mcp-probe-server.cjs；测试 keyId=`pocketai-acceptance-test-2026`，密钥对在 %TEMP%/pocketai-acceptance，不进仓库）。
> - 待做（需界面交互）：四态安装一轮（unsigned→装得上 / signed 未导钥匙→untrusted 黄条 / 导入公钥→verified 绿条 / tampered→拒装）、便携 Node+stdio 探针一轮（U-06②）、U-07 复测 ≤2048。
>
> **真机验收第二轮：四态安装 + U-06② 全链通过（2026-12-02，CDP 驱动打包版渲染端）**：
> - 方法：打包版以 `--remote-debugging-port` 重启，纯 Node WebSocket 客户端驱动 CDP `Runtime.evaluate`，经**真实渲染端桥**（window.pocketai → 真实 IPC → 真实主进程）执行全流程；密钥对不放仓库，测试 keyId=`pocketai-acceptance-test-2026`。
> - **四态安装结果**（真实安装器 + 真实信任库）：tampered 包 → `ok:false` 拒装（「包内文件与签名清单不一致：server/probe.cjs」，fail-closed ✓）；signed 未导公钥 → 安装成功且 warnings 明示「签名者不在本地信任库——按未验证来源安装」（untrusted ✓，主进程日志同步留痕）；导入公钥后再装 → 成功且 warnings 无未验证字样（verified ✓，日志「包级签名已验证」）；unsigned → 照常装得上（批次①行为不变 ✓）。
> - **U-06② stdio 全链**（.mcpb 安装产物直接启动）：server 启动 → running（真实子进程 + initialize 握手）；tools/list 三枚探针工具进工具面；`probe_alpha` 返回暗号「紫岚-7731」（真实 stdio 往返）、`probe_beta` 带参回声 ✓。
> - **内置 Node 开关**：开启 → restart → probe_gamma 返回 4217 → 开关复位，端到端无回归（PATH 前置断言由单测钉）。
> - 验收时段日志 0 WARN / 0 ERROR；测试 server 与测试公钥已全部清理（应用数据恢复原状）。
> - 剩余：无。U-07 复测 ≤2048 已于 2026-12-02 完成（见 U-07 节真机复测块：真实分词 1853 达标）；验收注记：安装落库记录名取 display_name（验收驱动首版按 manifest.name 匹配而漏检，非产品缺陷）。

- **现状（2026-12-17 复核）**：插件包「**选文件 → 解包 → 预览确认 → 安装启动**」链路已落地，含包级验签三态（unsigned/verified/untrusted）、user_config 表单、内置 Node 开关、便携 Node 下载；Python 模板的「先保存 → 安装依赖 → 再启动」痛点由内置 Node（批次②）+ 模板/目录能力部分缓解。渲染层入口仅 MCP 面板「安装插件包」按钮（`McpPanel.tsx` 的 `mcp-mcpb-open` → `McpMcpbModal.handlePick` 调无参 `inspectMcpb()` 弹系统对话框）。**「拖入即安装」未实现**：全仓 `onDrop` 仅 5 处且都属聊天附件/会话 DnD，MCP 面板与 Modal 无 `onDrop`/`dataTransfer`，preload `inspectMcpb()` 也不收路径入参——要补需新增「拖入文件 → 主进程」通道并保持 SEC-6 一次性 pathToken 口径（不让渲染层持绝对路径），属功能开发、待拍板，不在这次入口/四语/测试收口内。四语：`agent.mcpb*` 22 把、`mcpbSig*`、`agent.f.node*`、`builtinNodeToggle/Hint`、`catalogPublisher`、`outbound.*nodePortable` zh/en/ja/ko 逐把齐全，无动态拼 key、无缺口。测试：批次①②③的纯函数/主进程侧有 `mcpb-shared`(21)/`mcpb-install`(15)/`mcpb-signature`(13)/`node-runtime`(20)/`mcp-manager`(107) 钉住；本轮补 `tests/mcpb-modal.test.tsx`(9 例)覆盖此前空白的 Modal 渲染层（信任三态 DOM、user_config 表单 sensitive 不预填、自申报工具标注、平台拒装、选文件→安装→结果页 SEC-6 令牌口径）。
- **建议方向**：支持 Anthropic 开源的 `.mcpb`（MCP Bundle）格式：**选文件安装 + 拖入即安装**（拖入已于 2026-12-23 补全，见上回写），内置 Node/Python 运行时，敏感配置进系统钥匙串，自动更新；建可信目录，展示发布者、版本、来源、权限、审阅状态和风险等级。
- **2026-12-23 回写（U-06 拖入即安装补全）**：上面 12-17 复核里「拖入未实现」的结论已过时——弹窗级拖入先由 `c755fab7` 落地（`McpMcpbModal` `mcp-mcpb-dropzone` + `inspectDroppedMcpb(File)`，preload 用 `webUtils.getPathForFile` 还原路径、主进程 `MCP_MCPB_INSPECT_DROPPED` 做扩展名+realpath 校验并剥掉原始 path，仍只回一次性 `pathToken`）；本次 V4-Iter-551 补齐**面板级入口**：`.mcpb` 拖到 `McpPanel` 任意处 → 出现拖入提示浮层（`mcp-mcpb-panel-drop`，`agent.mcpbPanelDropHint`）→ 松手直接开 `McpMcpbModal` 并传 `droppedFile` 自动 inspect 进入原有预览确认页（SEC-6 pathToken 口径不变，渲染层只传 File 对象，不读路径/字节）；拖非 `.mcpb` 文件只提示 `agent.mcpbDropWrong` 不读文件；多文件拖入优先挑 `.mcpb`；拖选文本（types 无 Files）不拦截，不挡输入框粘贴；弹窗 `droppedFile` 读取一次后 `onDropConsumed` 清空，关掉重开不重复触发。仍保持「先预览确认再安装/启动」，不做拖入后无确认静默安装（SEC-2 命令行摊开与 user_config 必填不能绕过）。测试：`tests/mcpb-drop-contract.test.ts`(8 例含面板源码契约)、`tests/mcpb-modal.test.tsx`(15 例含多文件优先/初始 droppedFile/文本拖拽不拦)、新增 `tests/mcpb-panel-drop.test.tsx`(3 例：面板拖入开弹窗预览/非 mcpb 拒绝/拖入提示随 dragLeave 消失)；四语各补 `agent.mcpbPanelDropHint` + `agent.mcpbDropWrong` 两把。
- **证据**：
  - 内部：`src/shared/mcp-templates.ts:30-183`；`src/renderer/src/modules/agent/mcp/McpTemplatesModal.tsx`；`src/renderer/src/modules/agent/mcp/McpCatalogModal.tsx`；`src/renderer/src/i18n/zh.ts:762-774,859-865`。
  - 外部：Anthropic Desktop Extensions（2025-06-26 发布，2025-09-11 改名 `.mcpb`）；https://www.anthropic.com/research/desktop-extensions
- **验收标准**：
  1. 拖入一个合格 `.mcpb` 后无需终端、无需手改 JSON 即可安装并启动。
  2. Node/Python 模板在目标机上不依赖用户预装运行时。
  3. `user_config` 中敏感项进系统钥匙串，不落明文配置。
  4. 安装页展示人话权限摘要；卸载/更新可审计；不可信来源有明确警告。

### U-07 渐进式工具发现 / 上下文裁剪（P1 / L / 已收口 2026-12-02）

> 2026-11-30 第一步（静态开销探针与 CI 闸门）已落地：`tests/agent-static-token-probe.test.ts`，口径与引擎历史窗口预算一致（`estimateTokens(prompt) + estimateTokens(JSON.stringify(tools))`，另计 toolsHint）。基线（估算口径，比真分词器高估 15–20%）：full 全量面 **12716**（39 枚工具：prompt 1797 + schema 9619 + hint 1300）；grouped 裸配 **5364**（14 枚常驻：prompt 1797 + schema 3025 + hint 542）；grouped 满命中 **9258**。与台账旧数 3851–4469 相比显著恶化，主因 v77/v79 免费工具扩容（19→39 枚）。
>
> 2026-11-30 第二步（精简提示词）已落地：新增默认关的 `agent.compact_prompt_enabled`（MCP 面板「精简默认提示词」开关），仅在 grouped 面且助手未自定义模板时用精简版；安全段逐字保留并由测试锁定。实测（估算口径）裸配 5364 → 4350（prompt 1797→783）；离 ≤2048 仍差常驻面 3025，常驻组瘦身会改变小模型可见能力面，须单独决策后再动。net 组细分（15 枚命中即全进是满命中 9258 的主因）同属后续待决策项。

> 2026-11-30 第三步评估（常驻组瘦身 token 账与风险，估算口径，`estimateTokens` 高估 15–20%；供拍板，未改组）：
>
> **各组面开销（schema+hint）**：core 2140（9 枚）＞ file 3510（6）＞ net 3233（15）＞ schedule 765（4）＞ skill 607（2）＞ shell 583（2）＞ delegate 393（1）。常驻四组 core+shell+skill+delegate = 3025+542。
>
> **候选方案**（裸配合计 / 开精简提示词后）：
> | 方案 | 常驻 | 裸配 | 精简后 | 净省（vs 现状） |
> |---|---|---|---|---|
> | 现状 | core+shell+skill+delegate | 5364 | 4350 | — |
> | A：移出 skill+delegate | core+shell | 4468 | 3454 | −896 |
> | E：仅移 delegate | core+shell+skill | 5023 | 4009 | −341 |
> | F：仅移 skill | core+shell+delegate | 4809 | 3795 | −569 |
> | B（仅参考，连 shell 也移） | core | 3937 | 2923 | −1427 |
>
> **风险与缓解**：
> 1. **设计张力**：现口径注释明言 shell/skill/delegate 常驻是"用户显式开启的能力，消息没提到就藏起来＝悄悄关掉开关"。移出常驻与该口径冲突，缓解：仅 grouped（本地/小模型）面生效（full 云端面不变），并在组命中词表里补 delegate/skill 的触发词。
> 2. **MAX_EXPOSED_GROUPS=2 的预算挤占**：可裁剪组从 3 变 5 后，"前 2 组"意味着一条消息同时命中 net/file 时 skill/delegate 仍然不可见。缓解：提到 3（满命中上限从 9258 → 再涨约 600），或对 skill/delegate 单独给"命中即保送"通道。
> 3. **漏装载后果是变慢不是变错**：delegate 漏了模型就自己单线程做；skill 漏了模型只能凭记忆回答。触发词盲区（delegate："帮我整理这些文件并总结"这类隐含委托；skill：用户凭记忆说技能名）是主要漏判源。
>
> **待拍板**：选 A/E/F/不加词表细分还是 B，以及 MAX_EXPOSED_GROUPS 是否 2→3；拍板后实施并同步抬 `agent-static-token-probe` 的防回涨上限基线。
>
> **2026-12-11 拍板（三项全部维持现状）**：`MAX_EXPOSED_GROUPS` 保持 2（小窗口 token 预算优先，满命中面不变；`net+file` 挤掉其余组的可发现性问题已知、接受）；`agent.compact_prompt_enabled` 与 `agent.tool_catalog_enabled` 均保持默认关（见 audit 3.5：无质量 A/B 证据前不改提示词面/工具面，需省 token 的用户可在设置手动开）。三项不再挂「待拍板」，本轮无代码改动。
>
> 2026-11-30 第三步落地（工具目录模式，混合方案取代上面 A/E/F/B 静态瘦身拍板）：新增默认关的 `agent.tool_catalog_enabled`（MCP 面板「工具目录模式」开关，仅 grouped 面 + 非文本协议 + 未走空集兜底时生效；full 云端面不变）。机制：常驻四组让位给「即时工具」（`time.now`/`calculator`）+ 关键词命中组 + 本 run 已装载组；其余内置工具以目录行（名字+首句描述+`[组]` 标签）进 system prompt（`<!-- tool-catalog-start/end -->` 标记包裹）；`tools_load` 元工具（引擎内截走，不进 toolRegistry、免审批、不被 UNKNOWN_TOOL 闸门拦）由模型按目录自取装载，装载结果写进 run 级 `loadedToolGroups` 并原地收缩目录段。skill/delegate 也进关键词装载面（漏判由 tools_load 兜底）；运行中「模型声称无工具」兜底换全量时整段摘除目录。实测（估算口径）：目录模式裸配 **3771**（prompt 1797 + schema 458 + hint 100 + catalog 1416，其中工具面固定开销 1974）；目录模式满命中 **7043**（+2 组后目录缩小为 794）。防回涨上限已钉：`CATALOG_BARE_CEILING=3850` / `CATALOG_MAX_CEILING=7150`。测试：`tests/tool-catalog.test.ts`（目录构建/实参校验/回写四路径/选择语义 21 例）+ 探针新增目录基线两例；`tool-groups.test.ts` 的「可裁剪与常驻不重叠」断言按新口径更新（交集仅 skill/delegate）。
>
> 2026-12-01 第四步（尾巴）落地：目录模式裸配收敛到 ≤2048 验收线（估算口径）。两条腿并用：① **目录模式自动联动精简提示词**——`resolveSystemPrompt` 新增 `catalogMode` 入参，grouped 面下「精简开关开 或 目录模式开」任一为真即用 COMPACT_AGENT_PROMPT（engine 在解析提示词前先算 `catalogRequested` 再传入；精简开关的独立语义保留，单独开仍生效；空集兜底/文本协议场景目录段为空但提示词偏精简，可接受并已在 engine 注释写明；助手自定义模板任何组合优先不变）；② **目录行/元工具文案瘦身**——描述 cap 60→20→14、行格式 `[组: x]`→`[x]`、目录 header 与 `tools_load` schema/groups 描述收紧。实测（估算口径）：目录模式裸配 **2036**（prompt 783 + schema 426 + hint 100 + catalog 727，heldBack=37），从 3771 收敛**达标**，验收闸 `CATALOG_COMPACT_BARE_CEILING=2048` 已钉进探针；目录模式满命中 **5573**；旧上界 3850/7150 保留为回退上界。测试：探针目录账目改按精简提示词口径 + 新增验收闸；`tool-catalog.test.ts` cap 断言 20→14；`compact-agent-prompt.test.ts` 新增 catalogMode 选择口径用例。i18n：MCP 面板「工具目录模式」hint 四语补「开启后 grouped 面自动使用精简提示词」。typecheck 过；全量回归（vmThreads 池）8170 通过 / 13 失败——DST×3、float32×3（含 kb-real-embedding）、attachment（ReadableStream）、error-boundary、safe-fetch（ECONNREFUSED）为已知环境性基线；agent-dry-run-tools-disabled / registry / tool-name-collision（electron mock 缺 isPackaged）与 ui-verify-launch-preflight-239（盘符大小写）经 HEAD 复跑确认为环境性既有失败，kb-reindex 为偶发（单跑通过），均与本批无关。**≤2048 为 estimateTokens 代理口径（对中文高估 15–20%），真机复测另说。**

> 2026-12-02 真机复测 ≤2048 **达标收口**（验收标准第 1 条由真实分词闭环）：安装版（NSIS 1.3.0）+ 用户自配云端提供方（SiliconFlow `https://api.siliconflow.cn/v1`，`Qwen/Qwen3-8B`，8B ≤13B 自动归 grouped 档），CDP 驱动渲染端桥真跑一轮 agent（`chat:send` → `agentEngine.run`，agentMode，自由会话默认助手默认模板，消息「你好」不命中任何组关键词＝裸配口径），取数走应用自身 `usage:detail-get`（主进程读加密 DB，落库行 `messages.usage` = 服务端返回的真实 usage，非本地估算）。结果：
> - **标准口径（grouped + 工具目录模式开 + 自动精简提示词）：首步 `promptTokens = 1853` ≤ 2048，达标**（completion 127，单步收束）。该值含用户消息「你好」本体（≈个位数 token），静态开销 ≈1850。
> - 对照组（同面、目录模式关、默认提示词）：首步 `promptTokens = 3742` —— 目录模式+精简提示词合计省 **1893（−50.6%）**。
> - 估算 vs 真实：2036（estimateTokens）→ 1853（Qwen 真实分词）高估约 **9.9%**；对照面 5364 → 3742 高估约 43%（中文占比越高 `estimateTokens` 的 1 字/1 token 口径高估越多）。验收闸 `CATALOG_COMPACT_BARE_CEILING=2048` 保留不动（估算口径仍是对真实值的保守上界）。
> - 方法注记：驱动脚本与取数都在渲染端桥（window.pocketai）上完成，无任何仓库外状态；DB 带主密码加密不可直读，故取数走应用 IPC 而非 SQLite 直连。两轮对照会话（「U-07 复测」「U-07 复测-目录模式」）留在用户应用内作凭证，可自行删除。
> 2026-12-04 验收第 3 条补实现：`manager.ts` 在 initialize 声明 `capabilities.tools.listChanged: true`，启动后经 `client.onNotification` 订阅 `notifications/tools/list_changed`；通知到达后重拉 `tools/list`，复用 `applyToolList` 做指纹对账/降级，再 `emitStatus` 同时驱动 McpPanel 与 `toolRegistry.invalidate()`。stop / 握手失败 / 进程退出均摘订阅，通知抖动去重。测试 3 例（声明能力、通知刷新、stop 后不刷新）。**口径边界**：stdio 通知实时可达；HTTP 目前只能从 request 的 SSE 响应体收通知（无独立 GET SSE 长连接），请求间隙的 server 推送仍收不到，不宣称 HTTP 实时。
>
> 2026-12-04 三项能力面口径确认（用户拍板：维持现状，待产品决定）：**常驻组瘦身**（core+shell+skill+delegate 四组不动）、**双开关默认值**（`agent.compact_prompt_enabled` / `agent.tool_catalog_enabled` 均保持默认关）、**`MAX_EXPOSED_GROUPS` 2→3**（保持 2）——三项都会改变小模型可见能力面，属产品口径而非纯技术优化，本批不动。第 220 行 2026-11-30 的「待拍板」字样保留为该评估的历史记录，此处为最新结论。U-07 已收口部分（工具目录模式 + 自动精简提示词 + 真机 ≤2048 达标）不受影响；上述三项若将来拍板变更，需同步抬 `agent-static-token-probe` 防回涨基线并重跑真机复测。
>
> 2026-12-11 **常驻组收口（用户拍板，变更上条「四组不动」里的 core 构成）**：core 中 v80–v82 加的 7 枚本地加工工具（`format.convert` / `image.process` / `pdf.merge` / `pdf.split` / `code.format` / `archive.create` / `archive.extract`）实测合计 **1961 token，占裸配面 schema 38%**——「core＝高频小工具」的前提已不成立。改动：新增可裁剪组 `media`（`ToolGroupId` 加一员；`PRUNABLE_GROUPS` 加 media；组命中词表按「加工动作 + 对象」收：图片/图像/照片/压缩/解压/打包/压缩包/缩略图/裁剪/水印/PDF/ZIP/7z/RAR/格式化/prettier/格式转换/JSON/YAML/合并/拆分/分割 + 英文别名 image/png/jpg/webp/gif/compress/convert），`ALWAYS_ON_GROUPS` 仍为 core+shell+skill+delegate（12-04 对 shell/skill/delegate 的结论不变）。实测（估算口径）：grouped 裸配 **7590 → 5481**（21 枚 → 14 枚，−2109 / −27.8%）、满命中 **11050 → 8941**、裸配+精简提示词 **6642 → 4533**；full 面 14033 不变；目录模式裸配 2131 → 2134（目录行标签 core→media 各 +1 字符，仍 ≤2150）。防回涨基线已**下调**（`agent-static-token-probe.test.ts`：5550 / 8950 / 4550，不许借松量回填）。能见面影响：仅 grouped（本地/小模型）面，这 7 枚改为消息命中 media 关键词才下发；`fallbackToFull` 只在「面被裁成空集」时生效，不覆盖「需要但没看到」，词表盲区＝该轮调不到（模型收到 UNKNOWN_TOOL）。缓解：词表覆盖动作与对象两类说法；目录模式（默认关）另有 `tools_load` 由模型自取兜底。测试：`tool-groups.test.ts` 钉死 heldBack 计数（26 / 32）+ media 关键词两例 + 7 枚不常驻断言；`tool-catalog.test.ts` 的 enum 断言随 `PRUNABLE_GROUPS` 自动覆盖 media；typecheck 过。审计文档三.5 对应 P2 已标收口。

- **现状**：已有“按需装载工具（省上下文）”开关，但内部实测单步静态开销 3851–4469 tokens，与小上下文同驻在算术上冲突。
- **建议方向**：工具 schema 按助手实际授权面裁剪；加 `search_tools` 元工具，模型先搜工具名再取完整 schema；按 MCP 2026-07-28 的稳定顺序与 `ttlMs`/`cacheScope` 做缓存；常驻技能改为触发后注入；提升 prompt cache 命中率。
- **证据**：
  - 内部：`docs/agent-multi-role-plan.md:34,37,231-233`；`src/renderer/src/modules/agent/mcp/McpPanel.tsx:457-482`；`src/renderer/src/i18n/zh.ts:675-676`。
  - 外部：MCP 2026-07-28 changelog Minor changes #3（确定性顺序）与 #5（`ttlMs` / `cacheScope`）；https://modelcontextprotocol.io/specification/2026-07-28/changelog
- **验收标准**：
  1. 单步静态开销降到 ≤2048 tokens（可先用工具 schema 裁剪达成）。
  2. 100+ 工具场景下不把全量 schema 发给模型；搜索元工具可用。
  3. `tools/list` 顺序稳定、缓存命中可观测；工具列表变化能触发重建索引。
  4. 小上下文角色重新评估，不再“恒关”。

### U-08 结构化审计 + OpenTelemetry Trace（P1 / M–L / 已落地）

> 2026-11-30 落地（收尾环节「W3C traceparent 跨进程串联」）：新增纯函数 `src/main/mcp/trace-context.ts`——run 的 requestId（crypto.randomUUID，36 位带连字符）不满足 W3C trace-id 语法，按 sha256 派生 32 位小写 hex trace-id（**确定性**：同 run 多次调用/落库/发线同值）；span-id 每次调用随机（同 trace 不同 span），flags=01。HTTP 传输按请求附带 `traceparent` 头（`traceHeaders` 钩子由 manager 注入，维持 transport 零依赖纪律；无 run 上下文——面板试运行/握手期——不发头；用户显式配了同名头以用户为准；traceparent 非凭据头不参与剥离）。**落库 traceId 语义升级**：`mcp_call_log.trace_id` 新行存 W3C trace-id（与 wire 首段一致，server 侧日志拿回来直接对账），更早的历史行仍存 requestId 本体（UI 只显示前 8 位，混排无碍）。**stdio 无 HTTP 头通道**：trace 串联只落库（MCP stdio 协议本身没有 trace 传播机制，如实收口）。server→下游 API 段取决于第三方 server 是否透传 traceparent，本端能保证的是 run→server 段同一 trace。测试：`mcp-trace-context.test.ts` 六条（格式/恒定/区分/span 独立/null/非全零）+ http-transport 三条（每请求现取/无上下文不发/用户头覆盖）+ manager 两条语义更新。
>
> 2026-12-11 收口（按验收四条逐条复核，代码侧无剩余缺口）：
> 1. **每条调用有 trace ID 和耗时、不落原文**：`manager.callTool` 落 `mcp_call_log` 的 `trace_id`（W3C trace-id）/`duration_ms`/`ok`/`protocol_version`（manager.ts:966-1021）；入参/结果预览已改为「键名 + 类型 + 12 位稳定哈希」，不存任何原值（call-summary.ts:87-127，c0f09f83；`tests/mcp-call-summary.test.ts` 15 例）；错误摘要保留打码文本（排障必须看到报错本身）。审批审计的 argsJson 仍按 `redactArgsForAudit` 键名+文本双脱敏（audit-redact.ts:211-215），非敏感值保留属审批回放需求，口径已在体检报告登记。
> 2. **跨 Host→Server→下游同 trace**：HTTP 每请求现取 `traceparent`（manager.ts:703-710、http-transport.ts:287-294），run→server 段同 trace 可保证；stdio 无头通道只落库、下游是否透传取决于第三方 server——既定边界，不宣称全覆盖。
> 3. **工具定义哈希变化告警且不写描述原文**：U-02 已落地——`definition-alert` 只带 serverId/count/digests，工具移除用 `removedCount` 与基线哈希，renderer toast + 面板横幅，无自报原文。
> 4. **不依赖协议级 Logging**：全仓 `logging/setLevel` 与 `notifications/message` 零命中，调用记录走自建 `mcp_call_log`。
> 建议方向里的「异常频率告警」也已实现：`call-rate-alert.ts` 进程内滑动窗口（总量突增 / 同工具反复调用），只提示不阻断，事件体只有 serverId + 工具名哈希摘要，经 IPC 到 renderer toast（`tests/mcp-call-rate-alert.test.ts` 4 例）。
> 定向验证：`npx vitest run tests/mcp-call-summary.test.ts tests/mcp-call-rate-alert.test.ts tests/mcp-trace-context.test.ts` → 3 文件 25 例全过。

- **现状**：已有运行时日志和调用记录；协议级 Logging 在 MCP 2026-07-28 已被弃用。
- **建议方向**：每次工具调用记录工具名、结果、`isError`、耗时、server、协议版本、trace ID；参数只记 schema 形状/哈希/策略决定/审批人；用 W3C `traceparent` / `tracestate` / `baggage` 串起 Host、Server、下游 API；对工具定义变化、新工具突然出现、异常频率做告警。
- **证据**：
  - 内部：`src/main/db/repositories/mcp-call-log.repo.ts`；`src/renderer/src/i18n/zh.ts:690-695`；`src/main/db/repositories/mcp-oauth.repo.ts`。
  - 外部：MCP 2026-07-28 changelog Minor changes #2（OpenTelemetry trace context）与 Deprecated #5（Logging）；同上链接；OWASP MCP Cheat Sheet §10 Monitoring, Logging & Auditing。
- **验收标准**：
  1. 每条调用有 trace ID 和耗时；日志不含凭据、token、完整参数值、PII。
  2. 一次跨 Host→Server→下游 API 的调用能用同一 trace 串起来。
  3. 工具定义哈希变化触发告警，告警不把工具描述原文写进日志。
  4. 新实现不再依赖协议级 Logging。

---

## 三、P2：战略型

### U-09 MCP 2026-07-28 协议双栈适配（P2 / XL / 已落地（部分），discover 半边已否决）

> 2026-12-01 实施评估（只读摸底 + Explore 代理全链路核查，未动代码；供拍板）：
>
> **决定性事实**：① 全仓**无 MCP SDK**（无 @modelcontextprotocol/sdk），客户端为纯自研最小子集（json-rpc.ts 444 行 / http-transport.ts 445 行）；② 协议版本硬编码 `2024-11-05` 且**重复两处**（manager.ts:58 与 http-transport.ts:23），`readServerProtocolVersion` 只记录不行动；③ `server/discover`/`resultType`/`listChanged` 全仓零命中。
>
> **关键架构事实（利好）**：全应用 initialize 只有一个发起点——`manager.ts doStart()`（:505），手动启动/restart/stdio 自动重启（handleExit:1204）/开机恢复（restoreAutoConnect）/HTTP 重试重连（invokeTool:997）五条入口全部汇入 `start()→doStart()` 单点，**dual-era 探测只需插一处**（spawn 后、initialize 前）。超时三档、错误三分类（transport/business/auth）、startingPromises 并发去重、指纹对账与审计链路（protocolVersion 已落库）全部可复用。
>
> **差距清单**：无版本协商矩阵与不匹配错误路径（验收 2 完全缺失）；capabilities 空对象、clientInfo 硬编码 0.1.0；有状态 session 只捕获不回收（对无状态 server 天然兼容）；resultType/MRTR 零处理且 tools/call 结果原样透传（与"外部输入全收窄"纪律不一致）；`onNotification` 建而不用（tools/list_changed 类变化只能等重连）；旧 `type:'sse'` 导入映射为 Streamable HTTP POST，无 GET SSE/endpoint 事件；错误人话化靠文本正则（error-hints.ts:18），新失败形态会落兜底文案。
>
> **落点**：探测点 manager.ts doStart（单点）；era 状态进 RuntimeEntry.protocolVersion 旁 + 审计 + mcp_call_log；常量收口一处；http-transport buildHeaders 按 era 取版本头（session 头已条件式）；json-rpc.ts 基本不动；error-hints 增探测失败/版本不匹配分支；链路外决策点 oauth/discovery.ts:133 有独立 initialize。
>
> **主要风险**：stdio 的业务错误是纯文本 Error 而 http 才是结构化 McpBusinessError——回退判据需兼容两种形状；部分 stdio server 对未知方法直接退出进程，会与 handleExit「启动即退出」路径竞争；探测使 http 握手 1→2 次往返，与 INIT_TIMEOUT=15s 及重试入口叠加放大超时面；通知通道零订阅，`listChanged` 接入即隐性范围膨胀。
>
> **工作量**：探测+回退核心本身接近 **M**（单点落位、接口已抽象、桩件可复用）；但叠加验收全量面（版本协商矩阵、resultType/MRTR、sse 拒绝路径语义变更、UI 兼容标注、发布说明兼容矩阵）与台账 **XL** 标定一致。测试面：探测优先/回退/版本不匹配文案/无状态 session 反向用例/resultType 收窄/sse 拒绝/三入口回归/era 落库，约 8 组。

> **协议双栈核心落地（2026-12-02，U-09 第一档）**：
> - 新增 `src/main/mcp/protocol.ts`（零内部依赖）：协议版本唯一事实源 `SUPPORTED_PROTOCOL_VERSIONS = ['2026-07-28', '2024-11-05']`；原 manager.ts:58 / http-transport.ts:23 两处硬编码收口至此。协商器 `negotiateProtocolVersion`：新 era 优先，server 以 JSON-RPC error 明确拒绝（http 结构化 McpBusinessError / stdio 文本 `(code=-N)` 结尾，结构判据识别）→ 回退旧 era 重试一次；transport/timeout/auth 不重试。
> - 回包宣告版本四分支：受支持版本采用；中间年代官方日期版本（2025-*）按「最小子集兼容」如实采用并落审计（拒绝会把本来能用的 server 挡在门外）；形状不对/纯乱串（不含数字）按请求版本记（兼容 v1 行为）；形似版本号但两 era 都不兼容 → `McpProtocolVersionMismatchError`，error-hints 原样放行（文案含两端版本与可行动建议）。
> - http 传输新增 `setProtocolVersion`（短 ASCII 收窄），协商后每请求 `MCP-Protocol-Version` 头对齐实际采用版本（默认头=最新 era）；stdio 经结构判据自然跳过。
> - 五入口（手动/restart/stdio 自动重启/开机恢复/HTTP 重连）全部汇入 doStart 单点，零改动即生效。验收②④（resultType/MRTR/发布说明兼容矩阵）留待后续档。
>
> **剩余档落地（2026-12-02，SEP-2322 resultType/MRTR + 无状态识别 + 弃用提示）**：
> - `resolveResultType`（protocol.ts）：结果必带 `resultType`，缺失/非法一律按 `complete`（规范 MUST，旧 server 兼容）；`input_required` 中间结果不透传给 LLM——manager.callTool 转成 `McpInputRequiredError` 人话错误走既有失败事件路径（inputRequests 类型标签经已知词白名单收窄防注入），连接状态不变。
> - 无状态形态识别：两个 era 的 initialize 都被 -32601 拒绝 → `McpStatelessServerUnsupportedError`（2026-07-28 无握手/server/discover 形态，本端暂不支持，报错可行动）；其他业务错误原样抛不误判。
> - 旧 HTTP+SSE 拒绝路径：error-hints 对 http 形态 + HTTP 404/405/406 给「HTTP+SSE 已废弃（2025-03-26 起，迁移窗口 12 个月）→ 升级 Streamable HTTP」提示；分支置于 npm E404 判据之前且按 transport 门控，stdio 包不存在路径不受影响。
> - 验收④：`docs/release-notes-1.3.0.md` 新增「MCP 协议兼容矩阵」章节（六形态 × 支持度 + 弃用窗口）。
> - 明确不做（超本端最小子集）：完整无状态客户端（`server/discover`/`_meta` 每请求带版本与能力/`Mcp-Method`·`Mcp-Name` 必带头/MRTR 自动应答）——留待真有该形态 server 需求再排期。
> - 测试：mcp-protocol 增 8 例（resultType 收窄/inputRequests 白名单/无状态识别/其他错误不误判）+ manager MRTR 1 例 + error-hints 3 例（新增 tests/mcp-error-hints.test.ts）；MCP 全量 51 文件 521 例全过。
> - 测试：新增 tests/mcp-protocol.test.ts 15 例（协商矩阵/收窄/错误判据）+ manager 双栈 5 例 + http 头对齐 1 例；mcp-manager/http-transport 既有 129 例全过（含既有 2025-06-18 放行用例不变）。

> **2026-12-11 就地收口（仅文档，未改代码）**：
> - **验收 1 前半「新 server 走 `server/discover` 成功」→ 正式否决（不是待办）**：`server/discover` 属完整无状态客户端（无 initialize 握手、`_meta` 每请求带版本与能力、`Mcp-Method`/`Mcp-Name` 必带头），本端是自研最小子集（initialize/tools/list/tools/call），做它等于新写一套无状态客户端；且旧 stdio server 收到未知方法可能直接退进程，与 `handleExit`「启动即退出」路径竞争，http 握手还会多一次往返放大超时面。2026-12-02 已记「明确不做」，本次把状态从「待决策」改写为**否决**，不再长期挂空。
> - **验收 1 后半「旧 server 回退 `initialize` 成功」→ 已达成**：`negotiateProtocolVersion` 新 era 优先，被 JSON-RPC error 明确拒绝后回退 `2024-11-05` 重试一次；transport/timeout/auth 不重试。
> - **无状态-only server 的处置（最终口径）**：两个 era 的 initialize 均被 -32601 拒绝 → `McpStatelessServerUnsupportedError`，给可行动人话而非裸错误码；本端对该形态「明确拒绝并说明」，不静默失败。
> - **验收 2「版本不匹配 UI 可操作提示」→ 已达成（未新增 UI）**：`McpProtocolVersionMismatchError` 文案含 server 宣告版本、本端支持列表与行动建议，error-hints 原样放行；渲染端经 MCP 面板 `lastError` 展示，无需新增字段。核查：渲染端 grep `McpProtocolVersionMismatchError|协议版本` 仅命中调用记录 tooltip 的 `protocolVersion` 字符串。
> - **验收 3 覆盖情况**：MRTR、`resultType` 缺失兼容、旧 HTTP+SSE 拒绝均有用例；「无状态请求」因 discover 否决而无对应用例——如实记录，不假装覆盖。2026-12-11 复跑：`tests/mcp-protocol.test.ts` 22 例 + `tests/mcp-error-hints.test.ts` 3 例全过。
> - **验收 4**：`docs/release-notes-1.3.0.md`「MCP 协议兼容矩阵」章节已在。
> - **结论**：U-09 由「待决策」改为「已落地（部分）」；唯一未做项（discover 优先探测）按否决归档。若将来真出现只支持无状态形态的 server 需求，需重新立项，工作量按 XL 估。

- **现状**：产品支持 stdio/http；导入时把 SSE 映射为 HTTP。协议侧已升级为双 era（`2026-07-28` / `2024-11-05`）initialize 协商 + 回包版本四分支 + `resultType`/MRTR 收窄；`server/discover` 无状态形态明确不支持（见 2026-12-11 收口条）。
- **建议方向**：已按 dual-era adapter 收口——initialize 双 era 协商、回包版本四分支、`resultType` 缺失兼容、旧 HTTP+SSE 拒绝提示；`server/discover` 优先探测已于 2026-12-11 否决；UI 兼容风险经人话错误提示表达，不新增展示位。不放弃旧 server。
- **证据**：
  - 内部：`src/shared/mcp-import.ts:65-90`（SSE→HTTP 映射）；`src/main/mcp/manager.ts`（initialize 链路）；`docs/agent-multi-role-plan.md:415`。
  - 外部：MCP 2026-07-28 changelog Major changes #1–#9、Minor changes #4/#7/#8/#12、Deprecated #1–#4；https://modelcontextprotocol.io/specification/2026-07-28/changelog
- **验收标准**：
  1. 新 server 走 `server/discover` 成功；旧 server 回退 `initialize` 成功。**（2026-12-11 收口：前半已否决；后半已达成）**
  2. 协议版本不匹配返回明确错误，UI 给出可操作提示。
  3. 双栈用例覆盖无状态请求、MRTR、`resultType` 缺失兼容、旧 HTTP+SSE 拒绝路径。**（无状态请求一项因 discover 否决而无用例；其余三项已覆盖）**
  4. 发布说明写清兼容矩阵与弃用窗口。

### U-10 OAuth 2.1 / OIDC / Resource Indicators / CIMD（P2 / XL / 已落地（部分），CIMD 与增量 scope 暂缓）

> **2026-12-11 落地（A 档：`resource` + 换 AS 重置；CIMD/增量 scope 暂缓）**：
> - **RFC 9728 受保护资源标识**：`discoverOauthConfig` 读元数据的 `resource` 字段，先过端点闸门（https/回环/非私网、无账号密码），再用 `normalizeOauthResource` 规范化为 origin+path（去末尾斜杠与 fragment、保留 query）；缺失或不合规时回退为 MCP Server 自身 URL 的规范形式。`DiscoveredOauthConfig` 新增 `resource`。
> - **RFC 8707 `resource` 参数**：授权请求（`buildOauthAuthorizationUrl`）、授权码换 token、refresh token 三处都带同一个值；该值随授权落库（迁移 v95 给 `mcp_oauth_credentials` 加 `resource` 列，PRAGMA 守卫幂等），刷新沿用同值，token audience 才锁得住本 server。
> - **换授权服务器重置**：`resolveConfig` 改为「无手动端点时每次都重新发现、失败则沿用已存端点」，否则换 URL 后永远沿用旧端点、检测不到 AS 变化；`beginAuth` 检测 `oauthIssuerChanged(existing.issuer, config.issuer)` 时先尽力 `revokeRemote`，再清空凭据行并丢弃旧 client 注册（`clientId=null` / `clientSecret=''` / `tokenEndpointAuthMethod=null`），强制重新 DCR——不复用旧 issuer 的 token 与注册。
> - **暂缓（本轮不做）**：CIMD（Client ID Metadata Document）优先、增量 scope 同意 UI——两者都要有真实支持该形态的 server 才谈得上验证，与「无远程 server 需求前不动」的既有口径一致；在此记录，不挂空。
> - **验收 4（token 不外泄）已达成**：token/client_secret 仍只走字段级加密落库、不出 IPC/日志；`resource` 是公开标识，不涉及秘密。
> - **测试**：新增 `tests/mcp-oauth-resource.test.ts` 8 例（规范化 / 授权 URL / issuer 变更 + service 接线断言）；定向回归 `mcp-oauth-pkce`(8) / `audit-fixes-chat-oauth`(6) / `i18n-oauth-hint-none-mode`(4) / `mcp-auto-connect-real-db`(5，真库实跑 v95) 全过；`npm run typecheck` 通过。

- **现状**：OAuth 服务含 DCR + 手动 client_id + PKCE，`iss` 校验（回调与 token 响应两处）已在；2026-12-11 补齐受保护资源元数据与 `resource` 参数、换 AS 重置；仍无 CIMD、增量 scope。
- **建议方向**：A 档已落地（RFC 9728 + RFC 8707 + 换 AS 重置）；剩余 CIMD 优先且 DCR 回退、增量 scope consent 待有真实支持该形态的 server 需求再排期。token 按 issuer 隔离且不转发下游、凭据进系统钥匙串已按现状满足。
- **证据**：
  - 内部：`docs/agent-multi-role-plan.md:415`；`src/main/mcp/oauth/service.ts:5,153`；`src/renderer/src/i18n/zh.ts:780-802`。
  - 外部：OWASP MCP Cheat Sheet §6；MCP 2026-07-28 changelog Minor changes #7–#9；https://modelcontextprotocol.io/specification/2026-07-28/changelog
- **验收标准**：
  1. 授权请求带 `resource`，token audience 与本 server 匹配。**（2026-12-11 已达成：授权/换 token/刷新三处携带同一 `resource`，v95 落库沿用）**
  2. 授权响应中的 `iss` 被校验；换授权服务器时重新注册，不复用 token。**（已达成：`iss` 回调与 token 响应两侧校验；换 AS 清注册 + 清 token 强制重注册）**
  3. DCR 不可用时能回退已支持 CIMD 的服务；scope 增量同意有 UI。**（暂缓：CIMD 与增量 scope 同意，待有真实支持该形态的 server 需求再排期）**
  4. Token 不出现在日志、配置、模型上下文，且不转发给下游 API。**（已达成）**

### U-11 席位 / 宽限期 / 自助解绑 / v1→v2 兼容（P2 / L / 已落地，2026-12-04 勘误）

> **自助解绑落地（2026-12-01，U-11 第一档）**：
> - 服务端：`POST /v1/unbind {code, fingerprint}`（handleSelfUnbind，server.js）——卡密 + 当前绑定指纹双因子，指纹不符 403 FINGERPRINT_MISMATCH 并计卡密失败次数（5 次锁 10 分钟，与 activate 同套爆破防护）；复用 unbindCode/限速/IP 限流；未绑定幂等 changed=false 不落盘。**关键闸门：无指纹匹配校验即越权解绑接口**。
> - 客户端：`unbindOnline`（activation-client.ts，同构 activateOnline 的 15s 超时/256KB 上限/redirect error/错误码白名单，ActivationErrorCode 新增 FINGERPRINT_MISMATCH）；IPC `LICENSE_ONLINE_UNBIND`（LICENSE_CLEAR 的本地清除逻辑抽为 clearLocalLicense 共用，L3 路径围栏不绕过）；**仅在 changed=true 时清本地授权**（changed=false 服务端本就无绑定，本地仍有效 license 不动，避免误伤）。preload `onlineUnbindLicense`。
> - UI：LicensePanel 有效授权区新增「自助解绑」折叠（输入卡密 → danger 确认弹窗 → 结果提示），i18n 四语（zh/en/ja/ko）+ `lic.err.FINGERPRINT_MISMATCH`。
> - 产品决策（已按选项确认）：卡密原文不落盘，自助解绑时用户重输卡密。
> - 测试：server 端 handleSelfUnbind 6 例 + activation-client unbindOnline 5 例 + LicensePanel 解绑 UI 4 例；i18n-parity 四语齐平通过。
> - 剩余：席位/宽限期（L–XL，需签名字段集 v3 + 在线复核，与离线模型冲突）；v1→v2 矩阵收口（S，纯运维/签发切换决策）。
> 2026-12-04 **重做拍板（已推翻同日早先的维持现状口径）**：①许可证签名字段集默认切 **v2**，`updates_until` 进签名，不传时跟随使用截止；`format:'v1'` 仅作老客户端迁移入口。代价已确认：1.2.8 及更早客户端无法验证 v2 新证。②服务端新增 `/v1/verify`：台账记录 `seats` / `seat_fingerprints` / `seat_licenses` / `grace_until` / `revoked`，按席位单独签许可证、下发 `online:` 前缀的短期 Ed25519 状态票。③客户端 `license-online.json` 缓存状态票，断网在 `grace_until` 前宽限放行，超时/封禁/席位失效 fail-closed；激活成功后立即采用随证下发的票。服务端私钥继续走仓库外环境变量（U-03 口径），不再要求 `build/license-private.pem`。UI 增加在线授权状态与席位行。


> 2026-12-01 实施评估（只读摸底 + Explore 代理全链路核查，未动代码；供拍板）：
>
> **链路事实**：客户端 license 全在 `src/main/license/`（验签 license.ts / 在线激活 activation-client.ts / 更新高水位 updates-watermark.ts / 设备绑定=APP_ROOT 所在硬盘序列号 SHA-256 前 16 位 hardware.ts）；存储为 `DATA_DIR/license.lic` + `app_config.license_path` 单键，**无 license DB 表、无 seats/grace 任何字段**（全仓 grep 证实）；无任何在线复核/心跳（授权验签通过后纯离线判定到 expires_at）。服务端 `license-server/server.js` 仅 `/v1/activate`、`/v1/admin/unbind`（x-admin-token）、`/health` 三接口 + CLI；`unbindCode`（server.js:141）是**只住在服务端**的纯函数，解绑语义=卡密打回 unused，**已签发 license.lic 本地仍有效到 expires_at**（无吊销机制）。
>
> **v1→v2 兼容矩阵现状**：v1/v2 由 payload 是否带 `updates_until` 决定 8/9 字段签名串（license.ts:91-116 与 issue-license.js:26-31 双侧镜像）；「新客户端×旧证」「新客户端×v2」两格已有测试覆盖，v2 证在 ≤1.2.8 客户端失败是结构性缺口（旧客户端 8 字段集），靠签发侧默认只签 v1 规避；`ED25519_PUBLIC_KEY_B64` 仍为空串=当前线上新证事实阻断点（运维项，U-03 范畴）。
>
> **自助解绑落点（S–M）**：服务端加用户通道 `POST /v1/unbind {code, fingerprint}`（复用 unbindCode，但**必须加 fingerprint 匹配校验**，否则是任何人可解绑他人卡密的越权接口；复用现有限速/失败锁/测试骨架）；客户端 `unbindOnline` 同构 activateOnline（types.ts:2338 ActivationErrorCode 增码）、`LICENSE_ONLINE_UNBIND` IPC、preload、LicensePanel 第五动作（license-copy 代次守卫），成功后抄 LICENSE_CLEAR 分支清本地。**注意**：断网时解绑必失败；「本地清除」（已有）≠「服务端解绑」（完全没有）；卡密原文激活后不落盘，自助解绑 UI 需用户重输卡密（产品决策点）。
>
> **席位/宽限期（L–XL）**：字段必须进签名 payload ⇒ SIGN_FIELDS_V1/V2 → 实为签出 v3 字段集，再次触发新旧客户端矩阵问题；服务端台账+签发增参；判定落 applyVerified/getStatus/hasFeature + LicenseStatus 接口 + UI。核心冲突：席位上限需要服务端在线复核或重签发，与现有「一次激活、离线有效」模型相悖，非纯客户端可闭环。
>
> **工作量分解**：自助解绑 **S–M**；v1→v2 矩阵收口 **S**（代码双侧已镜像、测试已钉三格，剩余是运维/签发切换时机决策）；席位/宽限期 **L–XL**。风险：签名字段集改动必须 license.ts ↔ issue-license.js 双侧同步漏一即全挂；v3 切换默认签发前需铺存量客户端策略。
>
> **勘误（2026-12-04）**：上方三块是 2026-12-01 的实施评估原文，保留为历史；其后已按用户「U-11 重做」拍板全部落地——席位/宽限期/断网宽限/服务端在线状态票（`POST /v1/verify` + `online:` 票 + fail-closed + UI 席位行）、客户端自助解绑、许可证默认签发 v2（`format:'v1'` 保留迁移入口）、Ed25519 公钥已填。下方「现状/建议方向/证据」仍是历史快照，以本节落地条与 `HANDOVER.md:355` 为准。

- **现状（2026-12-01 评估快照）**：席位、宽限期无代码字段；客户端无自助解绑入口；服务端只有 `POST /v1/admin/unbind`。v2 许可证在 1.2.8 及更早客户端验签失败。**2026-12-04 已全落地，见上方勘误。**
- **建议方向**：先做客户端自助解绑（复用 `unbindCode` 纯函数）和 v1→v2 兼容矩阵，再加席位/宽限期字段；默认签发切换前给旧客户端明确降级路径。
- **证据**：
  - 内部：`docs/product-plan-2026-11.md:139-146`；`HANDOVER.md:352,355`；`docs/release-notes-1.3.0.md` 授权章节。
- **验收标准**：
  1. 用户可在客户端自助解绑，换机流程无需卖家调 API/CLI。
  2. 席位/宽限期字段落库并参与 license 判定，旧证不丢失既有权益。
  3. v1/v2 兼容矩阵覆盖新旧客户端 × 新旧证。
  4. 解绑、续期、过期三条路径有真机或可回源测试记录。

### U-12 体积与启动成本（P2 / M–L / 已落地，② 按改拍范围落地，正式 B 档评测待跑）

> 2026-12-01 实施评估（只读摸底 + Explore 代理全链路核查，未动代码；供拍板）：
>
> **体积构成（与 dist 实物核对一致）**：win-unpacked 共 1.2GB → NSIS 304MB。大头：Electron 本体 235MB + locales 49MB + Chromium 固定 ~67MB（这三项不可压）；app.asar 443MB + asarUnpacked 375MB + 内置模型 resources/models 24MB。**asar 内最大死重候选**：`onnxruntime-web` 138.5MB（transformers.js 的 WASM 后端，全仓唯一 transformers import 在主进程 local-embedding.ts 走 onnxruntime-node，渲染层从不引用 ⇒ 纯死重）；`mermaid` 79.5MB（懒加载 chunk，删不得）；`onnxruntime-node` 288MB unpacked 是内置 embedding 引擎刚需。~~`typescript` 19MB 候选~~——**复查否决：typescript 是运行时依赖**（`src/main/tools/symbol-tools.ts:13` 主进程用完整 TS LanguageService；`f2e528d` 曾为此专门从排除清单捞回，`tests/packaging-typescript.test.ts` 看门），必须保留。
>
> **死重清理落地（2026-12-01，U-12①）**：package.json build.files 与 electron-builder.linux.yml 双侧排除 `!**/node_modules/onnxruntime-web/**`；实施前实证——临时隐藏该包后按 app 同款配置（bge-small-zh-v1.5 q8 + cls + normalize）真实推理出 512 维归一化向量，Node 入口（transformers.node.cjs/mjs）对其引用仅为注释与 CDN wasm 路径模板。重出包验证：**app.asar 464,501,252 → 319,129,191 B（−145MB）**、win-unpacked 1209 → 1070MB（−139MB），asar 头确认 onnxruntime-web 0 条目、onnxruntime-node/typescript/transformers/mermaid 完好；看门测试 `tests/packaging-onnxruntime-web.test.ts` 防回滚。构建环境注记：electron-builder 下载/解包 Electron 发行包可能被代理 502 或沙箱 safe-delete 钩子（genie-trash spawn ETIMEDOUT）阻断，后者可用其官方开关 `CODEBUDDY_SAFE_DELETE_ENABLED=0` 规避。
>
> **内置模型按需下载（M；含完整降级/重试/离线 UX 靠 L）**：模型=bge-small-zh-v1.5 quantized 23MB+tokenizer，`local-embedding.ts` 懒加载且 `allowRemoteModels=false` 强制离线。可复用基建全齐：safeFetch 已支持 `sink.file + onProgress` 逐 MB 进度；python/node-runtime 钉版下载先例；`scripts/fetch-embedding-model.mjs` 本身已是 hf-mirror 优先双镜像+最小字节校验+原子改名，可整体平移为运行时版本；出网清单 outbound-registry 登记 + outbound-coverage 强制闸门。**代价**：直接冲击「便携离线开箱即用」卖点（HANDOVER 2.2）；下载失败时内置 KB 全链路不可用且无降级；保持模型 ID/文件不变则不触发 KB 重嵌。
>
> - 2026-12-03 用户改拍（**取代上面 2026-12-02「双发行物」方案**；当日再修正下载口径）：**保留内置模型随包，开箱即用不变**；不做 slim 包。改为让用户**自行下载其他本地 embedding 模型并在知识库里选择使用**，且**复用现有 Ollama「按名拉取」口径**（`ollama-runtime.ts:452-540` 的 `/api/pull` 流式进度 + 取消 + 白名单正则；`OllamaPanel.tsx:719-740` 自定义名拉取 UI；`ipc/handlers/ollama.ts:58-65` 拉取后自动注册 ollama provider），**不再另造 HF 下载器**。已具备的底座：KB 记录带 `embeddingProviderId`/`embeddingModel`（`src/shared/types.ts:884`），`reindex-detection.ts:32` 已把模型变更识别为重嵌条件；`embedding.ts:26-41` 对非 builtin 走 OpenAI 兼容 `/v1/embeddings`（Ollama provider 已走这条路），维度在首次入库时探测写回。待补：`OllamaPanel` 缺删除已装模型入口；换模型时重嵌提示的显式引导；v4-iteration-ledger 的 B 档（本地 Ollama embedding 的 recall@k/MRR 验收）**脚手架已建**：`tests/u12-embedding-acceptance.test.ts` 默认 skip、`scripts/u12-embedding-eval.mjs` 可跑真 Ollama + 真库评测；2026-12-03 已做 20 段 FAQ 小样本方向性初测（见下条），正式 B 档带固定语料与 bge-m3 实跑仍待执行。**范围已明确，不再写「未开工」。**
>
> - 2026-12-03 前缀调研 + B 档小样本初测（只读，未改代码）：官方口径——`bge-m3` **不需要**查询指令（模型卡明确说明与早期 BGE 不同），`nomic-embed-text` **强制** `search_document:` / `search_query:`，公开实测缺失前缀时 recall@1 0.875→0.500、MRR 0.927→0.698。本机 Ollama 已启动且缓存 `bge-m3:latest`，用 20 段中文办公 FAQ + 20 条改写问句实测：内置 bge-small(512, 带 bge 前缀) recall@1 0.95 / recall@3 1.00 / MRR 0.975；Ollama bge-m3(1024) 不加前缀 **1.00 / 1.00 / 1.00**，加 bge 中文前缀同样 1.00/1.00/1.00（对前缀无感，印证官方口径）。样本为合成小集，仅作方向性证据，不作正式benchmark；结论：**推荐路线 bge-m3 无前缀缺口，不需要为本项改代码**；若将来支持 nomic/e5 类模型，需文档侧 + 查询侧前缀并触发全库重嵌。
> - 2026-12-04 实施（按用户本轮范围：**不做 OllamaPanel 删除入口**）：①换模型保存后新增显式确认「是否立即重建全部」，确认即走详情页既有 `handleBatchReindex`；提示条改走 embedding 专用文案，明确「维度分片失效 + 同维跨模型语义失配」。②B 档验收脚手架落地：固定 20 题中文 FAQ 卷子 `tests/fixtures/kb-eval-u12-embedding.json`（五个固定 docId：u12-refund/invoice/shipping/account/warranty），`npm run eval:u12` 入口 + `tests/u12-embedding-acceptance.test.ts` 默认 skip、只在 `U12_EVAL_KB_ID + U12_EVAL_DATA_DIR + U12_EVAL_OLLAMA=1` 全给齐时跑真库真检索，断言 recall@5≥0.9 / MRR≥0.85 / 零漏召回。CI 无 Ollama 不假绿；卷子绑定的知识库需先按固定 docId 建库并全量重嵌。前缀口径不变：bge-m3 不加前缀，nomic/e5 另案。
>
> **迁移后台化（L–XL）**：`runMigrations()`（database.ts:1919）单事务逐条同步执行，发生在 createMainWindow **之前**（加密库路径在解锁后、开窗前），无进度上报。最重三条全是 `INSERT...SELECT` 整表 FTS 回填：v18/v79、**v84 最重**（注释自证 1 万 chunk 删除 82s，删两表重灌双遍）；SQLite 单事务无天然分块点，后台化须改写 JS 逐批循环+断点状态表+IPC 进度+中断恢复语义。另有数据目录搬迁 `migrateInstalledDataDir`（boot 最前同步复制全部数据含附件，fail-closed app.quit，有 sentinel/幂等基础，后台化 M–L，需「迁移中可看窗」UI 分支）。进度基建可复用 python/node 下载的 (percent, stage) 模式与 boot-perf/perf-probe。
>
> **启动路径剩余重活**：已优化（硬件探测推后至 show 后 1.5s、i18n 预载非阻塞、缓存扫描异步）；仍在「ready→主窗」路径上的：数据目录搬迁、DB 打开+runMigrations、解锁 scrypt、keychain 解封；createMainWindow 后的凭据迁移四连/助手技能同步已与渲染并行。冷启动测量：boot-perf `[perf]` 打点已全（10+ 处），缺 ready-to-show/show 显式打点与渲染端 mark，补齐为 **S**；无自动化采集，前后对照靠日志人工汇总。
>
> **KDF 并行预派生：真机实测不可行，已回退（2026-12-03）**：目标是不降 `N=2^17/r=8/p=1` 前提下藏起派生的 ~1100ms。两种实现都试了并做真机 A/B（`083c5bb` 基线 vs 改后，同一加密 scratch 库、同一测试口令、CDP 自动解锁、每版各 5 轮，另做 B/A/B/A 交错 3 轮排除漂移）：
> - **worker 版**（曾以 d78f5e7 提交）：候选档位 scrypt 进独立 worker + 主线程启动预热。worker 两档往返 1576ms vs 主线程同步两档 1112ms，spawn 成本全落关键路径；预热 worker 也只收窄不转正，真机解锁→主窗显示仍慢 ~1s。
> - **libuv 异步版**：改用 `crypto.scrypt` 异步（无 worker 开销）+ 逐档惰性派生 + 启动预热。交错实测 kdf 标记中位 **2019ms vs 基线 1542ms（+480ms）**、解锁完成 2939 vs 2516、主窗显示 **3885 vs 3214（+670ms）**，逐轮全慢于基线，排除采样漂移。期间还暴露接线回归：预热里 License/代理设置读未打开的 DB 直接失败（已确认根因，随回退一并消除）。
> - **结论**：密码不落无法预派生，可并行面只有 ~400–500ms 不依赖 DB 的预热；而异步派生本身在本机 Electron 主进程上下文实测净亏超过可省的预热，两版均入不敷出。**维持同步串行路径，src/tests/构建配置已回退到 083c5bb 口径**；后续若再动这条链，先在目标真机复测本节两版数据。剩余可选项只剩「降 N 档位」（安全决策，未拍板，不做）。
>
> **⑤ 冷启动打点补齐落地（2026-12-01）**：主进程补 `渲染层 ready-to-show` 与 `主窗口已显示（渲染层首帧可见）` 两处 bootMark（含主题门控真实首帧）；渲染端新增 `utils/boot-perf.ts`（T0=模块求值时刻，main.tsx import 首位），打 `renderer:module-loaded` / `renderer:react-submitted` 两点，经既有 `reportPerf` IPC 上报，`PERF_EVENT` handler 对 `boot:` 前缀事件落 `[perf]` 日志流（高频 longtask 不落盘）；新增 `scripts/boot-perf-summary.mjs` 按会话（以「目录/日志初始化」为界）汇总 main.log/main.old.log 的 [perf] 链，配套解析看门测试。后续任何启动优化（②③④）前后对照均以 `node scripts/boot-perf-summary.mjs` 输出为准。
>
> **建议的分解拍板项**（可单独做）：① asar 死重清理（S，收益 ~157MB 头内体积，需验证）；② 内置模型按需下载（M–L，与离线卖点冲突需拍板取舍或做成「可选安装」）；③ 数据目录搬迁后台化（M–L）；④ 迁移分块后台化（L–XL，收益最直接但工程最重）；⑤ 冷启动打点补齐（S，任何对照数据的前提）。

> **③数据目录搬迁后台化落地（2026-12-02）**：
> - 迁移语义不变（完成前不进入后续启动、失败 fail-closed 弹窗退出、哨兵/幂等/校验全保留），变的是「看得见」：boot 先做便宜探测 `needsSharedDataRootMigration()` / `needsInstalledDataDirMigration()`（与两迁移函数早退分支逐条镜像），需要迁移就先开「迁移进度窗」（`src/main/migration-window.ts`，内联 data: URL 页 + 复用主 preload，sandbox/contextIsolation 与主窗一致）再异步迁移。
> - 两条迁移函数改 async：逐顶层项复制，项间 `setImmediate` 让出事件循环（进度窗可重绘）；进度按文件数上报（预清点作分母，copy/verify/done 三阶段），经 `broadcast('app:migration-progress')` 推给进度窗，preload 新增 `onMigrationProgress`（PocketAPI 类型自动推导）。
> - 回滚粒度不变（只回滚本次创建的顶层项）；校验（逐文件字节数 + app.db/config.json SHA-256 + 新库可读探测）保持同步执行。
> - 测试：tests/installed-data-dir-migration.test.ts 增进度回调与 needs 判据用例（6 例）；shared-data / portable-shared 既有 9 例改 async 后全过。

> **④迁移分块后台化落地（2026-12-02）**：
> - v18 / v79 / v84 三条大回填从「INSERT...SELECT 整表单事务」改为 JS 逐批循环：新增 `Migration.chunked` 标记，runMigrations 对分块迁移不再包整段事务，由 up 自管批次并在完成时自写版本行（`markMigrationApplied`）。
> - 断点存 app_config（键 `migration_resume:<version>`，值=已完成源 rowid）：每批 = `INSERT 批 + setResumeRowid` 同一事务——批与断点原子生效，崩溃重跑零重叠零重复；resume>0 续跑（绝不 reset），resume=0 先 reset 清目标表残留；完成清断点。
> - v84 双表重灌保留源 rowid 绑定语义（触发器按 rowid 删除依赖此映射）；v18/v79 走 FTS 自动 rowid；cjk_spaced 展开移到 JS 侧（`cjkSpacedText` 直调，不再依赖 SQL 函数做回填）。
> - 进度以 `[migration]` 日志流可见（每 10 批或末批打 done/total/百分比），每批 500 行；中断恢复语义：重启自动从断点继续，不重复不丢失。
> - 范围注记：分块+断点+日志进度已落地；「进度窗/IPC 进度」对 DB 迁移未接（DB 迁移发生在开窗前，接窗需 boot 重排，属后续档）；批间未让出事件循环（better-sqlite3 同步 API，yield 需异步化 runMigrations 全链路）。
> - 测试：新增 tests/fts-chunked-migration.test.ts 5 例（真库：全量回填/rowid 对齐/断点续跑零重复/断点为 0 reset 清残留/触发器同步保持）；迁移/真库回归 87 文件 313 例 + 知识库/FTS 44 文件 420 例全过。
> - **2026-12-03 P1 修复（本节功能引入的首装首启回归）**：真机探针发现全新空 app root 首启必弹「数据库损坏」并 exit(1)——`hasPendingChunkedMigrations()` 对全新库返回 true，`runChunkedMigrationsWithProgress` 跳过 v3 直接跑 v18，`CREATE TRIGGER ... ON kb_chunks` 对不存在的表报 `no such table: main.kb_chunks`（错误里的 `main.` 前缀即建触发器时 schema 解析失败的标志）。老库 v3 早已应用所以从未暴露；既有测试都直接调 `runMigrations()` 顺序应用，没走 boot 的「先预迁移」序列，故漏网。修复：`hasPendingChunkedMigrations` 在 `kb_chunks` 表不存在时返回 false，让 `runMigrations` 从 v1 顺序应用（分块迁移在其内部到点照跑，0 行回填瞬时）；老库（kb_chunks 必已存在）的进度窗路径不变。验证：新增 `tests/fresh-db-chunked-prepass.test.ts` 3 例（全新库判定 false / boot 序列复现全链应用 / 退 v18 版本行后仍 true 证明老库不误伤）；重建后全新空 root 真机首启 1.8s 到主窗、v18/v79/v84 在 `runMigrations` 内按序 0 行应用；全量回归 8366 过 / 1 失败（`skill-resource-stage4` 环境性，基线同）。
> - 2026-12-03 补档（上面的「进度窗未接」范围注记已被本节取代）：DB 分块回填进度接上进度窗/IPC——`DataMigrationProgressStage` 增 `db` 并带 `label/version`；`database.ts` 把批循环抽成生成器，同步路径（所有既有调用点零变化）与 boot 异步路径共用同一份断点/批事务逻辑，后者每批上报并 `setImmediate` 让出事件循环（窗口才能重绘）；新增 `hasPendingChunkedMigrations()` / `runChunkedMigrationsWithProgress()`；`index.ts` 重排启动链，进度窗跨「文件搬迁 → DB 回填」两阶段存活（明文库在 tryOpen 内、加密库在解锁后各跑一次），db 进度经 `MIGRATION_PROGRESS` 广播；`migration-window.ts` 渲染 `vN + 迁移名 + 行数进度 + 回填索引 / Rebuilding indexes`（文案仍中英双份，原因同 U-12③）。测试：`fts-chunked-migration.test.ts` 新增 ⑥（真库 1100 chunk × 三条回填，逐批 version/label/done/total，终态一致/断点清空）；新增 `migration-window-progress.test.ts` 4 例（jsdom 环境真跑内联 render，copy/verify/done 旧口径不回退 + db 两口径）。typecheck 过；专项 3 文件全过；全量回归 8361 通过 / 1 失败（`skill-resource-stage4` 的 safe-delete shim ENOTEMPTY，HEAD 复跑同样失败，环境性）。

- **现状**：安装包体积（2026-12-04 实测 `artifacts/`）：Windows NSIS 282,451,990 字节（约 269 MiB）、Portable 282,217,573 字节（约 269 MiB）、AppImage 307,794,881 字节（约 294 MiB）、deb 241,588,552 字节（约 231 MiB）；内置 embedding 模型约 24 MB；大库/大附件升级迁移明显变慢。（原「304/303/346 MB」是 12-02 批次体积，已被 12-03 死重清理与 12-04 重出取代。）
- **建议方向**：内置 embedding 模型改按需下载/可选安装；迁移改为后台分块 + 可恢复进度；硬件探测等重活继续推到窗口 `show` 之后；对目标机做冷启动专项复测，量化最近的非阻塞 i18n 预载和异步缓存扫描收益。
- **证据**：
  - 内部：`HANDOVER.md:69,318-321`；`docs/verify-checklist.md:47`；`docs/release-notes-1.3.0.md:153`；`src/renderer/src/main.tsx:99-101`；`src/main/steward/stale-cache-sweep.ts:72,108,135,289`。
- **验收标准**：
  1. 安装包体积下降可量化，且首次可用能力不退化。
  2. 大库迁移可暂停/续跑，进度可见，中断不留半态。
  3. 冷启动有前后对照数据，不靠主观“感觉快了”。
  4. 异步化不降低缓存清扫的安全闸门。

---

## 四、暂不做 / 需先决策

1. **不为了新协议直接放弃旧 server**：`U-09` 必须双栈，先探测再回退。
2. **不在无远程 server 需求时全面重写 OAuth**：`U-10` 等卖点明确后再排期。
3. **不把 MCP 工具默认自动放行**：即使只读命名工具的“信任”开关，也只是用户显式选择；高风险工具始终强制确认。
4. **不在文档里把“真机未验”写成“已通过”**：本台账只记升级项，不替代验收清单。

---

## 五、外部资料核对记录

| 主题 | 官方来源 | 核对日期 | 用在哪几条 |
|---|---|---|---|
| MCP 2026-07-28 规范变化 | https://modelcontextprotocol.io/specification/2026-07-28/changelog | 2026-11-30 | U-07、U-08、U-09、U-10 |
| MCP 安全最佳实践 | https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet.html | 2026-11-30 | U-01、U-02、U-10 |
| OWASP Agentic Applications Top 10 发布公告 | https://genai.owasp.org/2025/12/09/owasp-genai-security-project-releases-top-10-risks-and-mitigations-for-agentic-ai-security/ | 2026-11-30 | U-01、U-02（方向性依据） |
| Desktop Extensions / `.mcpb` | https://www.anthropic.com/research/desktop-extensions | 2026-11-30 | U-06 |
| Electron 安全清单 | https://electronjs.org/docs/latest/tutorial/security | 2026-11-30 | U-01、U-05（发布与壳层基线） |

---

## 六、npm audit 影响清单（2026-12-04，A 组两项已落地）

> 口径：`npm audit --json` 全量 15 项（low 5 / moderate 5 / high 5 / critical 0）；`npm audit --omit=dev --json` 进运行时 9 项（low 5 / high 4）；其余 6 项为 dev/打包链，不进产物。所有 `fixAvailable` 已对照 registry 当前版本核实，**其中 4 项是 major 降级而非升级**，不可盲跑 `npm audit fix`。

**A. 运行时进包、外部输入可达（需要盯）**

| 包 | 严重度 | 来源 / 攻击面 | npm 建议修复 | 判断 |
|---|---|---|---|---|
| `webdav@5.12.0` | high | 硬钉 `minimatch@11.0.3`（嵌套），命中 3 条 advisory（长 wildcard 二次编译 high + escape 失准 / 全局缓存内存耗尽 moderate）。输入是用户配的 WebDAV URL 与远端 PROPFIND 条目名，被攻陷的远端可控制 glob 串 | `fix=true`（但 5.12.0 已是 registry 最新，且硬钉 minimatch 11.0.3） | 真正可动的只有 override `minimatch` 到 ≥11.0.8；需回归备份/同步测试。触发前提：用户主动配 WebDAV |
| `katex@0.16.47` | low | 原型污染 GHSA-238p-pmpm-9mq7（`>=0.11.0 <0.18.2`）；渲染用户/模型 Markdown 公式 | `katex@0.19.1` major 升 | 单独 override katex 到 ≥0.18.2，保留其余 unified 栈；回归公式渲染测试 |

连带 low 4 项（`mermaid@11.17.2`、`rehype-katex@7.0.1`、`remark-math@6.0.0`、`micromark-extension-math@3.1.0`）根因同为 katex；mermaid 已 `securityLevel:'strict'` + DOMPurify 双层净化，风险进一步收敛。

**B. 运行时进包、攻击路径不可达（可暂缓）**

- `pptxgenjs@4.0.1` + `image-size@1.2.1`（high ×2）：image-size 的 JXL/HEIF/ICNS 死循环 DoS 只在解析用户图片时触发；`src/main/artifacts/generators/pptx.ts` 明确 v1 不支持图片、不调 `addImage`，路径不可达。npm 建议 `pptxgenjs@4.0.0` 是**降级**，且 4.0.0 仍依赖 `image-size ^1.1.1`（照样解析到 1.2.1），修不掉。等上游修复版再动。

**C. 纯 dev/打包链，不进运行时产物（低优先级）**

- electron-builder 链 5 项 moderate（`electron-builder` / `app-builder-lib` / `dmg-builder` / `electron-builder-squirrel-windows` / `@electron/universal`）：同一根因 `minimatch@10.2.6`（dev，经 app-builder-lib）的 globparts DoS + escape 失准。当前锁 26.18.1，npm 建议降到 24.13.3（major 回退两代），而 registry latest 是 26.18.0（比锁定版还旧）——属“假修复”。打包机处理本地受控文件，不是用户运行时攻击面。
- `tar@7.5.24`（high，dev）：由 app-builder-lib + node-gyp 引入，src 无直接 import；`.mcpb` 安装与备份恢复走 `unzipper`。fix=true（升 8.x），随下次打包链升级顺带处理。

**处置建议（供拍板，本批不动）**

1. 值得动：`webdav` 的 minimatch override + `katex` 单独 override，各配一轮回归测试。
2. 可暂缓：`pptxgenjs`/`image-size`（路径不可达）。
3. 建议不动：electron-builder 链（npm 的“修复”是降级、registry 无更新版）；`tar` 跟随打包链升级。
4. 硬约束：`npm audit fix` 的 4 个 fixAvailable 是 major 降级（pptxgenjs 4.0.0 / rehype-katex 1.2.0 / remark-math 3.0.1 / electron-builder 24.13.3），不能盲跑；katex 0.19.1、mermaid 12.4.1 是真升级。

> 2026-12-04 落地（用户拍板只做 A 组两项，各配一轮回归）：`package.json` dependencies.katex `^0.16.47`→`^0.18.2`，新增 `overrides`：`katex: ^0.18.2`（连带 mermaid/rehype-katex/micromark-extension-math 的传递依赖统一提版本，避免多份 0.16.x 残留）+ `webdav.minimatch: ^11.0.8`（webdav 5.12.0 硬钉 11.0.3，只能 override）。`npm install --ignore-scripts` 更新 lockfile（常规 `npm install` 在 postinstall 的 `electron-builder install-app-deps` 处因本机缺 `make` 失败，与本次依赖改动无关；原生模块已由先前构建产出）。实际解析：顶层 katex 0.18.10、webdav 内嵌 minimatch 11.0.10、dev 链 minimatch 10.2.6 保持不动。audit 复核：全量 15→9（low 5→0、high 5→3、moderate 5→6），运行时 9→2（仅剩不可达的 pptxgenjs/image-size），webdav 与 katex 及其 4 项连带 low 全部清零。新增 `tests/npm-audit-overrides.test.ts` 钉住 override 声明 + lock 实际版本 + 无 0.16.x 残留 + katex 真实渲染与 trust 默认收紧。回归：webdav 客户端/备份 e2e 4 文件 45 例通过；Markdown/公式渲染 5 文件 26 例通过；新增闸门 6 例通过；`npm run typecheck` 通过。B/C 组维持不动。

> 2026-12-11 复核（依赖安全评估，只读，未改代码）：
> 1) `pptxgenjs@4.0.1` → `image-size@1.2.1`（high ×2）：复核确认仍**不可达**——`pptx.ts` v1 不调 `addImage`，只用 `addText/addShape/addTable`，JXL/HEIF/ICNS 解析器永不执行；`npm audit` 给的 `pptxgenjs@4.0.0` 是降级且 4.0.0 仍解析到 1.2.1（照样落在 ICNS 漏洞范围），修不掉。**触发条件**：PPTX 一旦支持图片（引入 `addImage`），必须先把 `image-size` 抬到 `≥2.0.3`（或换解析器），否则 DoS 变为可达；触发前维持现状。
> 2) `xlsx@0.20.3`（`https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`）：URL 依赖，`npm audit` 覆盖不到，属**可见性盲区**而非已知未修漏洞。用法仅 `XLSX.write`（结构化 spec → 字节），不 `read` 任何外部文件，解析型攻击面为零；已知 CVE（原型污染 GHSA-4r6h-8v6p-xvw6 修于 0.19.3、ReDoS GHSA-5pgg-2g8v-p4x9 修于 0.20.2）0.20.3 均已含，且为 CDN 当前最新。**复核口径**：每季度手动核对 SheetJS CDN 新版本与 advisory，出现新版本/新 CVE 时评估升级并跑 xlsx 生成回归。

---

## 七、文档同步（2026-12-04，纯回写，未改产品代码）

> 本批回写三份交付文档，消除“文档说没做、代码其实做了”的误导；对应事实均已在本台账 U-07/U-11/U-12 与第六节登记，不复述细节。
>
> - `docs/audit-2026-12.md`：8.2 顶部加 12-04 勘误块（U-07 listChanged 已订阅、U-11 席位/宽限/v1→v2/公钥已闭合、U-12 DB 进度窗已接 IPC），8.3 漂移标“已消”，8.4 暂缓登记补更新注；**保留 12-02 快照原结论**，以勘误块为最新口径。
> - `HANDOVER.md`：头部 HEAD 与最近回写日期刷到 `d1ca9d5`；§6 提交/推送状态改为 Gitee 同步、GitHub 领先 11 缺凭据；资产批次注明 Windows/Linux 均停留旧 HEAD 未重出；§7.5 的 U-11 商业化进度改写为已落地。
> - `docs/product-plan-2026-11.md`：第 1、5、8 节共六处“席位/宽限零字段”“默认签 v1”“无自助解绑入口”改写为已落地；追加第 15 次回写记录；历史条目按惯例保留原貌，以本次为最新口径。**P2-4 仍不售**，销售页仍等发布流程/代码签名。
>
> 未做（需外部条件）：A5 浮窗遮罩挂载用例、A7 四语挂载 CI 覆盖（测试补强，另批，已由下一节落地）；GitHub 推送（缺 PAT）；U-05 安装包重出与真机项。

---

## 八、验收清单 A5/A7 测试补强（2026-12-04）

> 来源 `docs/verify-checklist.md:29,31` 的剩余缺口，纯测试补强，不动产品代码。
>
> - **A5 浮窗遮罩**：`tests/renderer-detached-lock-overlay.test.tsx` 新增 4 例，真挂 `DetachedApp`（Workspace/SelectionToolbar 桩掉）验证遮罩 `dbEncrypted` 来源：`getEncryptionStatus` 两态决定口令框／「只是界面遮挡」；锁屏事件重读按新值（§342 不沿用挂载旧值）；读失败按「可能设过主密码」给口令框。清单 A5 🔶→✅（CI）。
> - **A7 四语挂载**：`tests/renderer-i18n-screens-a1-a6.test.tsx` 新增 20 例（zh/en/ja/ko × 5 屏：加密面板 none/历史档、Agent 终端提示、锁屏遮罩、首启向导快速配置步），断言零 i18n key 泄漏、目标文案与该语字典逐字相同（含 `enc.hintNone`／`enc.kdf`／`agent.shell.hintOn`／`lock.plainModeNote`／`wizard.apiKeyHint`）、非空渲染，并反向确认「加密存储」零命中。清单 A7 →🔶（CI 部分 ✅），像素溢出／日韩夹词仍留真机。
> - 回归：新增两文件 24 例全过；连同既有 5 份相关用例共 7 文件 81 例通过；`npm run typecheck` 通过。

---

## 九、Linux 客户端打包（2026-12-04，基于当前 HEAD）

> 用户要求「打包客户端」，本批只出 Linux（当前环境 Linux，Windows 仍需既有 Windows 环境重出）。源码 HEAD `3064fc0`，版本 1.3.0。
>
> - **产物**：`dist/Moxia-1.3.0-Linux-x86_64.AppImage`（294M）、`dist/Moxia-1.3.0-Linux-amd64.deb`（231M）；`dist/latest-linux.yml` 已由 electron-builder 生成，`npm run check:update-yml` 通过（size/sha512 与产物匹配）；`node scripts/collect-installers.cjs` 已把两者与 yml 收拢到 `artifacts/`（gitignore，不入 Git）。
> - **构建**：`npm run dist:linux` 因本机缺 `make`，`@electron/rebuild` 对 `better-sqlite3-multiple-ciphers` 的 node-gyp 重编失败（与本次代码改动无关）；改用 `npx electron-builder --linux --publish never --config electron-builder.linux.yml --config.npmRebuild=false` 跳过重编，沿用包内 `prebuilds/linux-x64.node`。该 .node 是 **N-API** 模块（`nm -D` 见 `napi_*` 符号），ABI 稳定，已用打包后的 `dist/linux-unpacked/pocket-ai`（`ELECTRON_RUN_AS_NODE=1`）实际加载并跑 `select 1` 通过，证明 N-API 预编译产物可直接用于 Electron 44，无需针对 ABI 重编。
> - **校验**：AppImage 魔数正确、可执行；deb `Package/Version/Architecture` 元数据正确；`latest-linux.yml` 校验通过；AppImage `--appimage-version` 可调用。
> - **后续同日补做 Linux 真机三项**，见第十节；2026-12-04 17:48 已按 HEAD `2f07f35` 重出 Linux AppImage/deb 与 Windows Portable；Windows NSIS 装机版、tag/Release 发布、GitHub 推送（缺 PAT）仍未做。

---

## 十、Linux 真机启动 / 跨 DPI / 截图入口验收（2026-12-04）

> 用户要求做这三项。先厘清口径：**Linux 没有「截图授权」**——屏幕录制授权仅 macOS 有（`screenshot-macos.ts` 的 `getMediaAccessStatus('screen')`），Linux 的预期行为是平台闸门直接给 `unsupported-platform`；**严格「跨 DPI」需两块不同缩放的屏**，本机只有单屏 `eDP-1` 3840×2160（Wayland/XWayland，XDPR 2），只能验单屏缩放口径，不得冒充多屏验收。全程用空 root 独立实例（`scripts/ui-verify-launch.mjs` 的 preflight 先 dry-run 确认无 app.db），未碰真库、未索要口令。
>
> - **真机启动（已完成 ✅）**：两种实例都起得来——① 源码实例 `node scripts/ui-verify-launch.mjs --root data/tmp/root-linux-20261204 --port 9394`（本机 `ELECTRON_DISABLE_SANDBOX=1` 绕过 SUID sandbox 配置问题，非产品问题）：Chrome/152 + Electron/44.12.1，CDP 可读，日志 `[boot] 主窗口已显示（渲染层首帧可见）`，首屏是「👋 欢迎使用墨匣」首启向导，**无解锁窗、无密码输入框**。② **打包产物实例** `POCKETAI_APP_ROOT=<空root> ELECTRON_DISABLE_SANDBOX=1 dist/linux-unpacked/pocket-ai --remote-debugging-port=9395`：同样首帧可见、主页面目标仅 1 个、无解锁窗（`app.asar` 里跑的那份得到实证）。两个实例均按精确 PID 收手，未留后台进程。
> - **截图入口（Linux 口径已完成 ✅）**：CDP 真机调用 `window.pocketai.captureScreenshot('window')` 与 `('screen')`，两者都返回 `{ok:false, code:'unsupported-platform'}`（`src/main/screenshot.ts:217-218` 的平台闸门先于捕获）；对应四语上屏文案键 `popup.capture.err.unsupportedPlatform` =「当前系统暂不支持截图」。**未验**：macOS 屏幕录制授权/捕获（无 macOS 机）。
> - **跨 DPI（部分完成 🔶）**：`tests/screenshot-p1-4.test.tsx` 的 `toPhysicalRect` / 区域框选换算 **20 例全过**（`Math.round(逻辑矩形 × scaleFactor)`、方向无关、夹取到 display 内）；CDP `Emulation.setDeviceMetricsOverride` 在真机页面模拟 DPR 1 / 1.25 / 1.5 / 2 四档，侧栏在、文本长度稳定、无横向溢出、无 `Runtime.exceptionThrown`；两个真机实例分别读到 DPR 1 与 DPR 2（XWayland 实际 scaleFactor 2）。**未验**：两块不同缩放屏把光标移到副屏时的取景/框选（`screen.getDisplayNearestPoint(cursor)` 那条多屏分支）——本机单屏，无法构造，不写成通过。
> - **结论**：Linux 真机启动与 Linux 截图平台闸门闭合；跨 DPI 只闭合单屏缩放口径，混合 DPI 多屏仍列未验；macOS 截图授权仍列未验（需 macOS）。本次未改产品代码，未提交产物（artifacts 本就 gitignore）。

---

## 十一、macOS 截图授权：CI 侧收口 + 真机步骤（2026-12-04）

> 用户要求做「macOS 截图授权」。**当前环境是 Linux（Ubuntu x86_64），无法做 macOS 真机授权**——屏幕录制授权必须在 macOS 系统设置里实际点选、并由 `desktopCapturer.getSources` 触发系统弹窗，Linux 上无此 API。本批把 CI 侧能证的分支全部补齐，**真机授权仍列未验**，不写成通过。
>
> - **CI 侧补强（已完成 ✅）**：`tests/screenshot-macos.test.ts` 从 4 例扩到 8 例，新增 `restricted` 状态给 `permission` 且不调 `getSources`、`not-determined` 首次不预判拦截而是交给 `desktopCapturer` 触发系统弹窗、`getMediaAccessStatus` 不可用时不崩、异常文本 `denied/permission/not authorized` → `permission` 而其他异常 → `failed`。新增 `tests/screenshot-permission-i18n.test.tsx` 4 例：zh/en/ja/ko 四种语言拿到 `permission` 码后都显示该语字典译文（非中文兜底、非裸码、非 key 泄漏）。回归：截图相关 4 文件 35 例全过，`npm run typecheck` 通过。
> - **macOS 真机验收步骤（给有 Mac 的人照做，本批未执行）**：
>   1. 用空 root 独立实例启动（照 `scripts/ui-verify-launch.mjs` 口径，root 在 `<repo>/data/` 下且无 `app.db`），**不要开真库、不要索要主密码**。
>   2. 先到「系统设置 → 隐私与安全性 → 屏幕录制」，确认墨匣/Moxia **未勾选**：在浮窗点 📷 → 当前窗口 → 观察出现「系统拒绝了屏幕捕获权限」（四语各自对应 `popup.capture.err.permission`），且不产生任何附件、不留半张图。此步对应 `getMediaAccessStatus('screen') === 'denied'` 分支。
>   3. 勾上墨匣的屏幕录制授权（系统可能要求退出重开应用再生效）：重启后用同一空 root 实例再点 📷 → 当前窗口，应拿到真实 PNG 附件（宽高按 `display.bounds × scaleFactor`），进 Composer 附件栏、可删、不自动发送。此步对应 `grabMacOSScreen` 成功分支与 `display.id` 精确选源。
>   4. 在「系统设置 → 隐私与安全性」里把授权关掉（或选 restricted），重复第 2 步，确认仍给 `permission` 而非崩或空白图。
>   5. 区域框选：在浮窗 📷 → 区域框选拖一个逻辑矩形，确认按 `scaleFactor` 裁剪出的附件物理像素尺寸正确（Windows 真机 V4-Iter-505 在 2.5 倍下已验；macOS 仍未验）。
> - **仍列未验**：上述 1–5 全部（无 macOS 机）；混合 DPI 多屏（见第十节）。CI 侧只能证到「权限分支 + 上屏文案」，不能替代系统弹窗与真实授权。

---

## 十二、文档口径收口 + B8/B29 测试尾巴（2026-12-04）

> 用户「其他任务→做」后筛出的 11 项可直接闭合项，全部 S 档，不改产品逻辑。
>
> - **文档回写（9 项）**：`HANDOVER.md` 头部 HEAD→`83e1706`、§6 领先数→16、资产批次（Linux 已 12-04 重出、Windows 仍 12-02 批次）、§7.3 资产哈希表按 `artifacts/` 实测重算（7 文件 / 1,114,341,133 字节，SHA-256 逐项刷新）；`release-notes-1.3.0.md` HEAD→`83e1706`、追加 12-04 Linux 资产/真机段、`LATEST_SCHEMA_VERSION`→v92；台账 U-03 标题与现状/建议/证据（公钥已填、私钥已移出，只剩下一批 Windows 包带出）、U-05 现状/建议（Linux 已重出、HANDOVER 三项已同步）、U-11 加 12-04 勘误注（历史评估块保留，不冒充现状）、U-12 安装包体积改实测（269/269/294 MiB）。
> - **B8 自愈日志（CI 补 ✅）**：`tests/master-password-kdf.test.ts` 桩 logger，逐字钉住「档位记录与库不符，已按实际生效档位固化：scrypt N=…」（自愈时有、档位正确时反向没有）；11 例过。
> - **B29 残余尾巴（CI 补 ✅）**：新增 `tests/assistant-delete-preserves-fields-real-db.test.ts`（真库 + 真 repo 2 例）——删助手后消息星标、会话备注、未发送草稿逐项读回原样，标题/正文仍在、`assistant_id` 变 NULL；「用量视图落到自由会话」由 `tests/usage-service.test.ts:656` 既有哨兵用例覆盖，不重复。`verify-checklist.md` B8/B29 状态同步。
> - 回归：4 文件 68 例全过，`npm run typecheck` 通过。

---

## 十三、WPS CSV 真机验收（2026-12-04，Linux WPS）

> 用户「WPS 真机」。原口径 B260 的 WPS 那一半因「本机未装 WPS」记未验；本机现有 `wps-office 12.1.2.29183`（`/usr/bin/et`，`/opt/kingsoft/wps-office`），Linux 版无 COM ProgID 三路，也不提供 `--convert-to`/headless，故采用**真机 GUI 打开 + 窗口截图目视**取证。
>
> - **样本**：按 `src/main/export/approval-export.ts` 的 RFC4180 口径生成 `data/tmp/wps-b260-sample.csv`（575 字节），自校验全过——UTF-8 BOM `EF BB BF`、固定 12 列、表头＋3 行数据、物理行 5（第 2 行 `args_redacted` 内嵌 CRLF 换行）、逗号/双引号/换行转义正确、结尾 CRLF。生成脚本 `/tmp/gen-wps-csv.mjs`（临时，未入仓）。
> - **真机**：`et data/tmp/wps-b260-sample.csv` 启动，X11 窗口树确认 `wps-b260-sample.csv - WPS 表格`（2792×1842）；截图 `data/tmp/wps-b260-shot.png`（1400×965 逻辑像素）目视四项：① 四行×12 列齐全；② 中文「你好」与 `{"command":"echo 你好","dir":"/tmp"}` 的逗号/双引号同格未拆行；③ `第一行/第二行` 内嵌换行同格显示未拆成两行；④ `say "hi", 中文` 双引号保留；⑤ 日期列 `requested_at/decided_at` 显示 `########`（右对齐、列宽不足截断，值未丢）。WPS 进程已按 PID 收手，无残留。
> - **判定**：B260 的 WPS 半边按「中文/逗号/引号/内嵌换行同格未拆行、日期按数值解读」**通过**，截图为证；**未取到**编辑栏逐字日期序列值（XTEST 按键未命中表格焦点，本机无 xdotool，WPS Linux 无 headless/COM），故「日期序列 `46342.4166…` 逐字」这一子项仍以 Excel 实开为准。`verify-checklist.md` B260 与 B267 残留项 c 已同步；U-05 现状/建议/验收标准第 3 条同步。
> - **仍列未验**：Windows WPS（COM ProgID 三路）；macOS 授权与跨屏 DPI 仍无记录。B241 XLSX 公式已在 Linux WPS 真机补验，见第十四节。

---

## 十四、B241 带公式 XLSX 的 WPS 真机验收（2026-12-04，Linux WPS）

> 用户「Windows WPS COM 三路、B241 XLSX 公式 WPS 打开」。当前为 Linux，Windows COM 无法在此实例化；B241 的 WPS 半边按 B260 同一口径用 Linux WPS GUI 真机补验，Windows 三路另备可运行脚本。
>
> - **样本**：用仓库真实生成器 `buildXlsx()`（`src/main/artifacts/generators/xlsx.ts`）生成 `data/tmp/wps-b241-sample.xlsx`（9,716 字节，1 张「公式」表、15 行×3 列）。生成用的临时 vitest 用例跑完即删、未入仓。读回自校验逐格确认：`B4=SUM(B2:B3)` 缓存 30、`B5=B2/$B$4` 缓存 0.333333333、`B6=1/0`→错误码 7 / `#DIV/0!`、`B7=A2*2`→15 / `#VALUE!`、`B8/B9/B10`→29 / `#NAME?`、`B11/B12`→23 / `#REF!`；`B13` 跨表、`B14` IF、`B15` 自引用只有 `<f>` 无 `<v>`（无缓存边界成立）。
> - **真机**：`et data/tmp/wps-b241-sample.xlsx` 启动，X11 窗口树确认 `wps-b241-sample.xlsx * - WPS 表格`（`et`，2792×1842）；截图 `data/tmp/wps-b241-shot.png`（1396×921 逻辑像素）目视：① 无「需要修复」弹窗，打开即显示 30 与 0.333333333（非空白）；② 四类错误码逐格为 `#DIV/0!`／`#VALUE!`／`#NAME?`／`#REF!`，与缓存值一致；③ 跨表 `B13` 空白且顶部出现「此工作表已引用其他工作表数据，是否更新工作表以同步最新数据？」提示，符合「无缓存时 WPS 可能先空白」的已知边界；④ IF 与循环引用由 WPS 自行重算出 1 与 0，标题带 `*` 表示打开时发生重算/改标（未保存）；⑤ 中文列头与说明列完整无乱码。
> - **未取到**：编辑栏逐字公式（XTEST 按键/点击未命中 WPS 表格焦点，与 B260 同一输入注入限制）；公式仍在文件中由读回 `f` 字段逐条证明，不把「编辑栏看到公式」写成已验。Google Sheets 导入仍列人工未验。
> - **Windows WPS COM 三路**：新增 `scripts/wps-com-probe.ps1`（只读探针）——检查安装目录与卸载注册表项，逐路实例化 `KET.Application`／`KWPS.Application`／`WPS.Application`，可选 `-XlsxPath … -OpenWorkbook` 用 KET 真开 XLSX 并逐格读 `Formula`/`Value2`；结论行 `[VERDICT]`。**本机 Linux 无法执行，脚本未在 Windows 实跑，Windows 半边仍如实未验**。

---

## 十五、工作区被移入回收站事件（2026-12-04 17:13，已恢复）

> **现象**：全量 `npm test`（17:11:21 启动、17:13:23 结束，退出 1）期间，工作区目录 `/run/media/cxl/AD05E2BDCB25117C/PocketAI-handover-1.3.0` 被整体移走；命令结束后该路径只剩一个空的 `node_modules/`（含 vitest 刚建的 `.vite/` 缓存），`.git` 与全部源码消失，`git status` 报「不是 Git 仓库」。该轮 20 文件 / 57 例失败中大量是 ENOENT 连带结果（如 `i18n-dead-keys.test.ts` 读不到 `src/renderer/src/i18n/zh.ts`、`export-family-gates-330` 收集到 0 test），**不能当作产品回归失败读数**。
>
> - **证据**：`/run/media/cxl/AD05E2BDCB25117C/.Trash-1000/info/PocketAI-handover-1.3.0.trashinfo` 记 `Path=/run/media/cxl/AD05E2BDCB25117C/PocketAI-handover-1.3.0`、`DeletionDate=2026-12-04T17:13:04`；完整副本在 `.Trash-1000/files/PocketAI-handover-1.3.0/`（含 `.git`、`src/`、`tests/`、`node_modules/`）。另有一条 `.2.trashinfo`（17:16:44）对应恢复过程中产生的嵌套目录。
> - **恢复**：删残留 `node_modules/.vite` → 移回副本 → 把副本内容上移一层（第一次 `mv` 因目标目录仍存在而嵌套）→ `git rev-parse HEAD` 仍为 `45069fa`，当时 12 个未提交改动（7 文档 + 2 改测试 + 3 新测试）逐项仍在。恢复后 `tsc --noEmit` 0、本轮 5 文件 28 例复跑全过，随后提交 `1fa2f26` 并推 Gitee。
> - **定位结论**：`src/` 全仓搜索 `trash` / `gio` / `trash-put` 零命中，测试侧也无调用 ⇒ 现有代码不存在主动把工作区丢进回收站的路径；触发源更像外部文件管理 / IDE 进程，**未定位到具体进程，不写成产品缺陷**。
> - **防复发与应急**：① 跑全量前先 `git rev-parse --short HEAD` + `git status --short` 留底；② 全量期间若出现大面积 ENOENT / 目录消失，先查 `.Trash-1000/info/` 与 `files/` 再判失败，不要立刻重跑或重建；③ 恢复按上面四步，最后必须核对 HEAD 与 `git status` 的改动清单；④ 未提交改动较多时先临时提交或打包，再跑全量。

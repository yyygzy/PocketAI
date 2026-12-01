# MCP 便携 Python 跨平台随盘方案

> 目标：一条 MCP Python Server 配置，随移动硬盘走、跨 Windows / macOS / Linux 使用；每个操作系统首次使用时**自动配置一次**（就位解释器 + 安装依赖），之后插拔即用、换盘符零改动。
>
> 状态：方案评审稿（不含实现代码）。涉及模块：`src/main/python-runtime.ts`、`src/main/mcp/python-env.ts`、`src/main/mcp/manager.ts`、`src/main/db/repositories/mcp-server.repo.ts`、`src/shared/schemas/mcp.ts`、`McpForm.tsx` / `usePythonEnv.ts`、i18n。

---

## 1. 现状盘点（代码事实）

### 1.1 已经随盘的部分（无需新建）

| 能力 | 位置 | 说明 |
|---|---|---|
| 数据随盘 | `portable.ts` `DATA_DIR` / 共享数据根 `pocketai.json` | 便携模式数据跟应用本体；三平台共用同一份 `data/`（含 `app.db` 的 MCP 配置） |
| 运行时目录随盘 | `portable.ts` `RUNTIME_DIR = APP_ROOT/runtime` | 便携模式下随盘走 |
| 便携 Python 下载 | `python-runtime.ts` | python-build-standalone，钉版 SHA256，5 平台三元组（win/darwin/linux × x64/arm64），ZipSlip 防护，解压到 `runtime/python-{platform}-{arch}/` |
| 运行时列表 | `listPythonRuntimes()` | 已区分 `source: 'portable' | 'system'` |
| venv 体系 | `python-env.ts` | per-server venv、marker、stale 检出、显式重装、pip 源（official/tuna/自定义）、安装事件流 |

### 1.2 缺口（随盘失败的根因）

1. **配置绑定绝对路径**：表单把选中解释器的真实路径写进 `record.command`（存 `app.db`）。换盘符（`E:\` → `F:\`）或换操作系统（挂载点不同）后路径失效。
2. **venv stale 判定依赖绝对路径**：`pyvenv.cfg` home 与 `marker.basePython` 均为绝对路径（`python-env.ts:461-467`），盘符一变即判 stale——这正是「虚拟环境已失效」报错的来源。
3. **venv 与解释器都是平台二进制**：换 OS 后旧 venv 物理不可用（属于物理限制，见 §2，不是 bug）。
4. **非 Windows 可执行位**：`extractTarGz` 不设置权限位；exFAT/NTFS 文件系统本身不保存 POSIX 权限。盘拿到 macOS/Linux 上首次执行 `bin/python3` 可能 `EACCES`。
5. **venv 符号链接 vs exFAT**：mac/Linux 的 `python -m venv` 默认用 symlink 指向基础解释器，**exFAT 不支持 symlink，venv 创建会直接失败**（盘上 venv 场景必踩）。
6. **便携 Python 只覆盖当前平台**：Windows 上下载的只有 `python-win32-x64`，mac/Linux 需各就位一份。

---

## 2. 物理边界（方案设计前提，不可绕过）

- **解释器二进制按 OS 区分**：盘上需要（或各 OS 首次自动下载）各自平台的便携 Python。
- **含二进制扩展的依赖 wheel 按 OS 区分**（如 mcp → pydantic-core 是 Rust 扩展）：每个 OS 首次装一次依赖。
- 因此「配置一次」的正确语义是：**每个操作系统首次使用时自动配置一次，之后零操作**。纯配置层面不存在三端通用的一条绝对路径。
- **硬盘格式建议 exFAT**（三平台原生读写均可）。注意 macOS 对 NTFS 默认只读（无法在盘上建 venv）；exFAT 需按 §4-A4 处理权限位与符号链接。

---

## 3. 方案对比与取舍

| | 方案 A：逻辑引用锚定（保留 venv） | 方案 B：去 venv（`pip install --target` + PYTHONPATH） |
|---|---|---|
| 思路 | 配置里不再存解释器绝对路径，存逻辑引用（如 `portable`），spawn/安装时按当前平台运行时解析 | 依赖装进 per-server target 目录，注入 `PYTHONPATH`，彻底无 venv |
| 换盘符 | 解决（运行时解析） | 天然解决 |
| 换 OS | 旧 venv 判 stale → 引导/自动重装一次（复用现有链路） | 同样需要每 OS 装一次（wheel 物理限制），并无优势 |
| 改动量 | 小：新增解析点 + stale 判定调整 + 迁移 | 大：重写 python-env 主体与 marker 体系 |
| 风险 | 低（现有 stale/重装/UI 向导全部复用） | 高（PYTHONPATH 注入、命名空间冲突、与现有事件流/UI 兼容） |

**结论：一期做方案 A；方案 B 仅作远期评估**——A 落地后 B 的收益只剩「省掉 venv 目录与 pyvenv.cfg」，不解决任何新的随盘问题。

---

## 4. 方案 A 详细设计

### A1. 解释器引用改为逻辑标识（数据模型）

- `mcp_server` 表新增列 `interpreter_ref`（migration，默认 `'custom'`），枚举：`'portable' | 'custom'`。
  - `portable`：绑定「便携运行时」这一逻辑身份；启动/安装时经 `python-runtime.ts` 的 `portablePythonExe()` 按当前平台解析。`command` 字段置空或存哨兵串。
  - `custom`：完全维持现状（`command` 存绝对路径，行为不变）。
- schema（`schemas/mcp.ts`）同步扩展；`McpServerRecord` 类型（`shared/types.ts`）加字段。
- **单一解析点**：主进程新增 `resolveInterpreter(record) -> string`（内部对 `portable` 调 `portablePythonExe()`，对 `custom` 返回 `record.command`）。`manager.ts` 与 `python-env.ts` 一律经它取解释器，禁止各自再读 `record.command`。
- 存量迁移：首启 migration 里尽力而为——`command` 路径位于便携运行时目录特征下（`runtime/python-{platform}-{arch}` 后缀）→ 改写为 `portable`；判不准的保持 `custom` 不动（不破坏现状）。旧 marker 无平台字段 → 判 stale 走一次重装，一次性成本，可接受。

### A2. stale 判定按 ref 调整（`python-env.ts`）

- `getEnvState` / `installForServer` 中 `basePython` 改为「解析后的当前平台解释器」；`EnvMarker` 增加 `platform`（`platformKey()`）字段，`basePython` 对 `portable` ref 不再参与绝对路径比对。
- 判定规则：
  - `portable`：`marker.platform === platformKey()` 且解释器存在且 probe 通过 → ready，**盘符变化不再触发 stale**；
  - `custom`：绝对路径比对，行为与现状完全一致。
- venv 创建命令在非 Windows 平台加 `--copies`（复制代替 symlink），解决 §1.2-5 的 exFAT 兼容；Windows 不变。体积代价约每 venv 一份解释器拷贝，可接受。

### A3. 跨 OS 首次自动配置（核心体验）

触发时机：启动（或手动启动检查）一个 `transport=stdio + runtime=python + interpreterRef=portable + pythonPackages 非空` 的 server：

1. 当前平台便携解释器不存在 → 引导（P1）或自动（P2，见下）调用现有 `downloadPortablePython()`（自带进度回调与 SHA256 校验）。
2. `envState` 为 stale/none → 走现有 `installForServer()`（venv + pip，pip 源含清华镜像回退提示）。
3. 成功后该 OS 永久就绪；venv 与解释器都在盘上，随后随盘走。

- 新增设置项 `mcp_python_auto_provision`（`app_config`，**默认关闭**）：关闭 = 每步弹一键确认（保持 `python-env.ts` 头注释「启动路径上不隐式联网」的安全口径）；打开 = 用户显式授权联网，start 时自动完成 1→2。
- 失败兜底：按现有 error 事件流提示「切换清华源重试」，不静默重试。

### A4. 非 Windows 可执行位与链接修复（`python-runtime.ts`）

- 新增幂等的 `ensurePortableExecutable()`：非 Windows 在 `listPythonRuntimes()`、启动前探测处调用，对 `python/bin/` 目录递归 `chmod 0o755`（含 symlink 目标），失败记日志不抛。
- exFAT 上 chmod 可能不生效/失败：探测仍失败时，错误文案明确指引（检查磁盘格式；P3 可评估「复制到本机临时目录运行」降级）。
- symlink 创建的 Windows EPERM 跳过逻辑已有，保持。

### A5. UI / 文案 / i18n

- 表单解释器下拉（`McpForm.tsx`）：列表首项固定为「便携 Python（推荐·随盘）」；当前平台未下载时该项显示「下载便携 Python」按钮（复用现有 `PYTHON_RUNTIME_DOWNLOAD` IPC 与进度展示）。选中即写 `interpreterRef='portable'`。
- 环境状态区（`usePythonEnv.ts` + 表单）：stale 文案区分两种成因——「换盘符：便携运行时将自动适配（无需操作）」与「换系统：需在新系统配置一次」。
- i18n：`zh.ts` / `en.ts` 同步新增 key。

### A6. 能力中心模板（`mcp-templates.ts`）

- python 类模板（fetch/git/time 等）draft 增写 `interpreterRef: 'portable'`、`command: 'portable'`；新装 server 默认随盘。
- 旧模板生成的存量记录走 §A1 迁移，custom 兜底，不强制改。

---

## 5. 分期与工作量估算

| 阶段 | 内容 | 估时 |
|---|---|---|
| P1 核心 | A1（列 + migration + resolveInterpreter）+ A2（stale/`--copies`）+ A4（chmod）+ A5 下拉/状态 + A6 模板 + 单测 | 2~3 天 |
| P2 体验 | A3 自动配置开关、start 时自动下载/重装链路、stale 成因文案 | 1~2 天 |
| P3 远期 | 方案 B 评估；exFAT 权限不可用降级；纯 Python 包共享缓存（收益小，默认不做） | 另议 |

## 6. 测试与验收清单

1. **换盘符**：Windows 下改盘符 → `portable` ref 的 server 直接启动成功，无 stale。
2. **跨 OS**：同一硬盘插 macOS → 引导下载/配置一次 → 启动成功；拔插第二次零操作。Linux AppImage 同验。
3. **exFAT**：盘格式 exFAT，mac/Linux 建含 `--copies` 的 venv 成功、chmod 后解释器可执行。
4. **custom 回归**：系统解释器路径行为与现状完全一致（`tests/mcp-manager.test.ts`、`tests/mcp-env-policy.test.ts`、python-env 相关用例全绿）。
5. **migration 幂等**：覆盖安装/重装后 `interpreter_ref` 不被重置；判不准的旧记录保持 custom 可用。
6. **断网**：自动配置关闭默认；手动安装断网时报错含「切换清华源」提示。

## 7. 风险与开放问题

- venv 内启动器内嵌绝对路径：因 venv 与解释器同盘、home 比对已按运行时解析，同 OS 内换电脑（盘符一致）场景不受影响；跨 OS 靠「stale → 重装一次」覆盖，已验收项 2 覆盖。
- macOS Gatekeeper：exFAT 拷入的二进制无 quarantine 属性，通常无阻拦；如实测受阻，文档写明 `xattr -d com.apple.quarantine` 处理。
- `--copies` 使每个 venv 多占 ~50-100MB：可接受；后续若做方案 B 自然消除。
- exFAT 掉电易碎片/损坏（老问题）：建议文档提示用户安全弹出。

---

## 8. P3 评估结论（2026-12-01 复核代码后）

### 8.1 方案 B（去 venv，`pip install --target` + `PYTHONPATH`）：**不做**

收益（真实但有限）：
- 省掉每 server 一份 venv 解释器副本（非 Windows 用了 `--copies` 后约 50–100MB/server）。
- 可以删掉 `repairVenvHome()` 与基于 `pyvenv.cfg` 的 stale 分支。

成本与风险：
- `python-env.ts` 的整套 marker/stale/安装/日志事件要重写；`manager.ts` 的 `VIRTUAL_ENV`/`PATH` 注入要改为 `PYTHONPATH`。`PYTHONPATH` 在 `shared/mcp-env-policy.ts` 中是危险键（用户配置禁止设置），但应用侧 `safetyOverrides` 可注入，技术上可行——不过多 server 同 base 解释器的依赖隔离需要重新验证。
- **并不解决任何新随盘问题**：换 OS 后二进制 wheel 仍需重装一次（物理限制，方案 A 已覆盖）。
- 现有 153+ 个相关测试全绿，重写的回归风险远大于体积收益。

结论：P1 已达成方案的全部核心目标；方案 B 的收益只剩磁盘占用，列为远期可选，不在当前迭代做。

### 8.2 exFAT 上 macOS/Linux 可执行位降级：**真实缺口，需单列 P4**

事实复核：
- `ensurePortableExecutable()` 在 APFS/ext4/NTFS(ntfs-3g) 上可修 +x；**exFAT 不保存 POSIX 权限位，chmod 可能不生效**——手册把 exFAT 列为推荐格式，恰是 mac/Linux 便携场景的常见盘格式，这是当前方案的一个真实残留缺口（方案文档 §6 验收项 3 在 exFAT 上未必成立）。

最小可行降级（建议 P4 实现，成本约 0.5–1 天）：
1. `resolveInterpreter('portable')` 探测当前平台便携解释器 probe 失败时，把 `runtime/python-{platform}-{arch}/python/` 复制到本机缓存目录（`appData/Moxia/runtime-cache`，随用随建、幂等）；
2. 对本机副本执行 chmod 0o755（本机文件系统支持）；
3. 返回副本解释器路径；P1 已有的 `repairVenvHome()` 会在每次启动时把盘上 venv 的 home 指向当前实际解释器路径，二者天然兼容；
4. 缓存副本不随盘走，但每台机器首次使用自动重建一次，符合「每 OS 首次自动配置一次」的既定语义。

不做的原因（本轮）：属于新功能而非 P1/P2 的缺陷修复，且需要真机（mac exFAT）验证 chmod 的实际行为；避免没有实机条件时盲改。

**P4 已落地（2026-12-01 续做）**：新增 `src/main/mcp/portable-python-fallback.ts`——
`resolvePortablePythonExe()` 先原地 chmod，若源文件仍无 exec 位（exFAT），复制到本机缓存（`~/Library/Application Support/Moxia/runtime-cache` / `~/.config/Moxia/runtime-cache`，Windows 用 APPDATA），本地 chmod 后启动；缓存以源解释器 size+mtime 作为戳，发行版升级自动重拷，每台机器首用各一次。venv 的 `repairVenvHome()` 每次启动会把 home 指向当前实际解释器（盘上或本机缓存），两者兼容。测试用可注入的 `FallbackFsDeps` 在 Windows 主机上模拟 mac/Linux chmod 语义（6 例全绿）。残留：真机 mac/Linux exFAT 仍需实机验收；缓存副本本身不随盘走（设计如此）。

### 8.3 实现状态回填

- **P1 已落地**：v91 migration、`interpreterRef` 字段贯通、`resolveInterpreter` 单一解析点、平台 marker + `repairVenvHome`、`--copies`、`ensurePortableExecutable`、UI 下拉/模板/i18n；`tsc --noEmit` 干净，MCP 相关 153+ 测试全绿。
- **P2 已落地**：`mcp_python_auto_provision` 全局开关（默认关）、`python-auto-provision.ts`（下载去重 + `withServerOp` 内安装）、manager 启动前自动配置、IPC/preload/编辑页开关、8 个专项测试；P2 后 MCP 回归 164 个测试全绿。
- **验收项状态**：§6 项 1/4/5/6 已由自动测试覆盖；项 2/3（真机跨 OS、exFAT chmod）需在实机执行——其中 exFAT 场景见 §8.2 的残留缺口。

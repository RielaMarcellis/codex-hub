# Codex Hub

<p>
  <strong>给 Google Antigravity 配一个轻量、省额度、能随时“接着上次聊”的 OpenAI Codex 专属外脑。</strong>
</p>

> **当前版本：Windows 公开预览版 (`v0.2.0`)**
> 已在 **Windows 11 + Node.js `v24` + `codex-cli 0.173+`** 实测通过；macOS / Linux 已预留兼容路径但**尚未实机验证**。零第三方 npm 依赖，不修改 Antigravity 客户端 `app.asar`，不惧宿主高频更新。

---

## 它能帮你做什么？

平时写大需求、做多模块并行改造或深度排错时，可以让 **Antigravity 当主控大脑（规划、审方案、跑验收）**，把具体编码、补单测和只读对抗式审查交给 **Codex CLI** 协同完成：

- **同一件事接着聊，还能原地分叉与看图排错**：Antigravity 验收发现 Codex 漏了边界情况？直接 `codex_resume` 续跑返工（`codex_list` 自动返回 `latestResumable` 提示），默认禁止覆盖前缀与 `model/effort`。需要对比 A/B 实现方案时，传 `fork: true`（`codex exec fork`）从暖缓存原地分叉新子会话不污染父会话；同时支持 `images`（`-i` 传截图/设计稿）、`ephemeral`（一次性轻查不落盘）以及 Dashboard/CLI 一键**恢复已归档会话（`unarchive`）**。
- **原生内置代码审查（`codex_review`）+ 结构化 findings**：专门抽象出第 9 个只读工具 `codex_review`（不占工作树写锁，可与写任务并行）。无 `focus` 时直连 Codex 原生无头审查器 `codex exec review --uncommitted / --base / --commit --json`；指定 `focus` 或 `structured: true` 时经 `--output-schema` 输出严格结构化 `verdict + findings[]`（严重度、文件、行号、置信度、建议），Dashboard 直接按 `CRITICAL / HIGH / MEDIUM / LOW` 卡片呈现。
- **跨对话分群、折叠手风琴与完成红点浮出**：离线只读解析 Antigravity 本地会话元数据（`conversation_summaries.db`、`annotations` 与 Subagent/Swarm 记录），自动对齐**真实主对话标题**与来源身份。全局总览按主对话分成**可折叠分组卡片**，主会话 / `Swarm` / `Subagent` 均配有高辨识度彩色胶囊徽章与子任务缩进；某个已折叠分组里有任务跑完时，会自动**置顶浮出并亮起红点提醒**。
- **面板内建三栏分屏，直看发起方 AGY 对话**：点击任意主对话或会话上的「对话分屏」按钮，直接在右侧拉开对应主会话 / Subagent / Swarm Worker 的真实对话记录，支持参与者芯片一键切换与复制 `conversation://` 链接——**全程不折叠 Antigravity 宿主侧边栏**。
- **异步并行编排 + OS 级并发写锁加固**：通过 `waitSeconds: 0` 同时派发最多 3 个并发任务，主对话边做只读分析边用 `codex_wait` 逐个回收；底层采用 Node 24 内置 `node:sqlite`（`BEGIN IMMEDIATE` OS 级锁）保护跨进程准入，保证**同一工作树同时只运行 1 个写任务**（只读审查自由并行，多路同时写传 `worktree: true`），并通过三态进程身份校验与活跃 owner 单写者取消机制防止 PID 复用误杀与双写。
- **内置平级协作与参谋裁决纪律**：通过精简的 [rules/AGENTS.md](rules/AGENTS.md)（8 条核心规则）把 Codex 明确为**平级参谋与信息来源**而非上级批示——收到审查或建议后先对照源码与真实运行环境验真，再按「采纳 / 调整采纳 / 附理由驳回」逐条拍板，严禁盲从刷分改坏真机主链路；沙盒受限时主控代位在真实边界实测验收。
- **原生 `/swarm` 蜂群互通 + 极简监工台**：主对话与 Subagent 走 9 工具 stdio MCP，原生 `/swarm` worker 无法直连插件 MCP 时自动经 `codex-ctl.mjs` 共用同一套准入锁、作业账本与来源归属；右侧零 CDN 单文件面板自适应明暗主题，支持逐轮问答、**红绿 Git Diff 抽屉**、一键定位文件夹，以及事件改动与快照未归属变动（`unattributedChanges`）诚实分列。
- **装完即用，已有配置零打扰**：自动扫盘找你本机的 `codex-cli`（连微软商店版 Codex Desktop 内置的无头内核都能直接识别，不会弹桌面大窗口），复用你原有的 `~/.codex` 登录态和 `config.toml`，绝不乱改你的配置。

---

## 界面预览

### 1. 跨对话全局总览与多轮续跑实拍
按真实 Antigravity 主对话自动分组，清晰展示来源徽章、模型/沙箱标签、双轮 `run + resume` 问答记录与彩色 Prompt Cache 进度条：

![Codex Hub 跨对话全局总览与多轮续跑](./assets/dashboard-preview.png)

### 2. 内置三栏 AGY 对话分屏与可折叠分组实拍
无需离开 Codex Hub 或折叠宿主侧边栏：左侧可折叠/展开各主对话分组，右侧三栏直接分屏浏览发起方真实对话记录，并支持一键刷新与复制 `conversation://` 链接：

![Codex Hub 内置 AGY 对话分屏与可折叠分组](./assets/dashboard-split-agy.png)

### 3. 产出文件 Git Diff 快照
点开即看红绿代码差异，支持一键定位文件夹与复制路径，并将事件确认改动与快照发现的 `unattributedChanges` 清晰分开：

![Codex Hub 产出文件 Git Diff 快照](./assets/dashboard-diff.png)

---

## 装之前只需要 2 样东西

1. **Node.js `v24`**（已实测；最低需 `>= 22.13` 以无参数默认启用内置 `node:sqlite`）。
2. **本机 OpenAI Codex CLI**（满足以下任意一种即可）：
   - 已安装微软商店版 **Codex Desktop App**（插件会自动直连其内置的无头 Rust `codex.exe`）；
   - 或已通过 npm 全局安装：`npm install -g @openai/codex`。

> **认证说明**：如果你本机已经跑过 `codex login`、配好了 `~/.codex/config.toml` 或设置了 `OPENAI_API_KEY`，装完直接就能用，**不会**弹任何引导框；如果还没登录，首次在 Antigravity 侧边栏打开 Codex Hub 时，会自动出现简洁的引导卡片，支持一键浏览器登录 ChatGPT 或填入 API Key。

---

## 1 分钟安装上手

在任意目录打开 PowerShell，复制这 4 行：

```powershell
git clone https://github.com/ScourgeStorm1/codex-hub.git
cd codex-hub
node scripts/sync-to-agy.mjs
node scripts/codex-ctl.mjs doctor
```

看到 `doctor` 显示 `codex-cli` 与 `node:sqlite` 均就绪后，重启或重载一次 Antigravity 插件，就大功告成啦！

> **升级方式**：后续拉取最新代码后，在仓库根目录重新执行一次 `node scripts/sync-to-agy.mjs` 即可安全增量同步；Dashboard Sidecar 通过 `.codex-hub-manifest.json` 校验完 SHA-256 后会自动热重载；若 MCP 工具定义或 `mcp-server.mjs` 有更新，重载/重启一次 Antigravity 桌面端即可切换到新长驻 MCP 进程。

---

## 日常怎么用最顺手？

装好后不需要背命令，直接在 Antigravity 对话框里**用大白话吩咐**就行：

- **派新任务**
  > “帮我让 Codex 在这个项目里写一个带单测的限流模块，写完你跑一遍测试帮我把关。”
- **不满意直接同会话返工**
  > “刚才那个实现漏了超时重试，让 Codex 在原会话里直接补上。”
- **请 Codex 当独立审查员（原生只读审查，主控逐条裁决）**
  > “用 `codex_review` 审一下当前未提交改动（或对比 `main` 分支），重点检查并发锁与鉴权边界，你核对源码后按采纳 / 调整采纳 / 驳回给我结论。”
- **从高缓存会话原地分叉做 A/B 方案**
  > “保留刚才那个 Codex 会话，用 `fork: true` + `worktree: true` 分叉出一个独立分支试试方案 B。”
- **多任务异步并行编排**
  > “让 Codex 在当前工作区实现限流器、同时只读审查日志模块，再开一个独立 worktree 重构配置加载，你边整理验收清单边逐个回收把关。”
- **随时打开右侧监督台**
  - 在对话或侧边栏打开：`[Codex Hub](sidecar://codex-hub/dashboard/)`
  - 管理插件启停与组件：`[codex-hub](customization://codex-hub)`

---

## 常见问题

**Q：归档（Archive）和删除（Delete）有什么区别？**
- **归档（可逆）**：调用原生 `codex archive`，把会话移入 `~/.codex/archived_sessions/` 并从 Codex Hub 活跃列表隐藏，完整历史与产出记录均保留，随时可用 `codex unarchive <sessionId>` 恢复；适合已结案的正经任务。
- **删除（不可逆）**：调用原生 `codex delete --force` 彻底抹除 rollout 与 SQLite 记录，同时写入本地防复活墓碑并删除 binding 文件；适合临时测试探针或废弃实验。

**Q：会覆盖我原来的 `~/.codex/config.toml` 或登录态吗？**
不会。环境探测全程严格只读；即使在首次引导卡片里填写自定义 Base URL，遇到已有 `config.toml` 也会直接拦下（`409`），除非你主动勾选二次确认覆盖。

**Q：为什么首轮 Prompt Cache 命中率较低、显示蓝色进度条？**
首轮冷启动仅能命中系统前缀，缓存比例偏低属正常现象；面板特意用**彩色分级（冷启动蓝 / 偏低橙 / 中等黄 / 高命中绿）**取代容易误解为“失效/归档”的灰色，并附带状态说明，后续在同一会话 `codex_resume` 续跑时命中率会显著提升。

**Q：想卸载怎么清干净？**
直接删除 `~/.gemini/config/plugins/codex-hub` 即可（Windows 为 `%USERPROFILE%\.gemini\config\plugins\codex-hub`），完全不会删除你 `~/.codex` 里的任何原生对话历史。

---

## 技术架构与开发者参考

<details>
<summary><strong>点击展开：架构图、MCP 工具清单、并发与安全边界、目录结构与离线验证命令</strong></summary>

### 系统架构

全部模块采用纯 Node.js ESM（**零第三方 npm 依赖**），通过 Antigravity 官方标准接口接入，绝不修改客户端 `app.asar`：

```text
Antigravity 主对话 / Subagents                原生 /swarm Workers
        │ (stdio JSON-RPC 2.0 · 9 MCP 工具)           │ (run_command CLI 通道)
        ▼                                             ▼
scripts/mcp-server.mjs                       scripts/codex-ctl.mjs
        └──────────────► scripts/lib-codex-native.mjs ◄──────────────┘
                                 │              │             │
                  ┌──────────────┘              │             └─────────────────────┐
                  ▼                             ▼                                   ▼
       plugin_data/codex-hub/          无头 codex-cli (直启)              Antigravity 本地只读源
       ├── bindings/<id>.json          ├── ~/.codex/state_<N>.sqlite      ├── conversation_summaries.db
       └── jobs/                       ├── ~/.codex/sessions/*.jsonl      ├── annotations/*.pbtxt
           ├── .admission.sqlite       └── ~/.codex/config.toml           └── brain/<id>/.system_generated/
           └── <jobId>.json                                                   (swarm/subagents/transcript)
                  │
                  ▼
     sidecars/dashboard/main.mjs  ──►  官方 Aux Pane Web UI (index.html)
     (宿主鉴权 / 独立诊断锁 / /api/agy-conversation / SHA-256 热重载)
```

### MCP 工具一览（9 工具）

| 工具名 | Annotations | 作用 |
| :--- | :--- | :--- |
| `codex_run` | `destructiveHint: true`, `openWorldHint: true` | 环境预检与 OS 级跨进程准入检查后启动新 Codex 会话（只读传 `sandbox: "read-only"`，并行写传 `worktree: true`，附带截图传 `images`，一次性免落盘传 `ephemeral: true`）；支持可选 `waitSeconds`（`0..120`），异步前置快照不阻塞事件循环，两路诚实归属 `filesChanged` 与 `unattributedChanges` |
| `codex_resume` | `destructiveHint: true`, `openWorldHint: true` | 经同一准入路径、零前缀覆盖续跑已有 `sessionId`（绝不重传 `-C`/`-s`，默认不覆盖 `model`/`effort`）；传 `fork: true` 时执行 `codex exec fork` 从暖缓存分叉新子会话（支持 `worktree`/`title`/`ephemeral`）；支持 `images` 与 `waitSeconds` |
| `codex_review` | `readOnlyHint: true`, `openWorldHint: true` | 严格只读代码审查（不占工作树写锁，计入 3 槽准入）：支持 `target`（`"uncommitted"` / `{ base }` / `{ commit }`）、`ephemeral` 与 `waitSeconds`；默认直调原生 `codex exec review --json`，传 `focus` 或 `structured: true` 时经 `--output-schema` 输出结构化 `verdict + findings[]` 并在 Dashboard 按严重度渲染 |
| `codex_wait` | `readOnlyHint: true`, `idempotentHint: true` | 按 `jobIds` 批量查询或阻塞等待任务（`mode: "any" \| "all"`，`waitSeconds: 0..120`），返回终态完整结果（含 `review` / `forkedFromSessionId`）或运行中快照；读取不消耗结果，超时或客户端取消绝不终止后台任务 |
| `codex_cancel` | `destructiveHint: true`, `idempotentHint: true` | 三态进程身份校验（`dead / matched / mismatched / unverified`）防 PID 复用误杀，活跃 owner 走单写者远程取消协同，确认整树退出后才置 `cancelled` 并释放执行槽与写锁 |
| `codex_list` | `readOnlyHint: true`, `idempotentHint: true` | 查询当前归属对话或全局活跃 Codex 会话、`latestResumable` 最近可续跑提示、`archivedSessions` 可恢复列表、所有非终态后台 `jobs`、来源角色、SQLite 状态与 `setupStatus` |
| `codex_archive` | `idempotentHint: true` | 在准入锁内原子占位维护互斥，调用原生 `codex archive` 归档隐藏；传 `unarchive: true` 时调用 `codex unarchive` 恢复归档会话（已删除会话拒返 `ERR_SESSION_DELETED`） |
| `codex_delete` | `destructiveHint: true`, `idempotentHint: true` | 与 `codex_archive` 共用原子维护互斥，调用原生 `codex delete --force` 永久删除；原生失败/超时/取消时保留本地绑定，成功后写持久防复活墓碑 |
| `codex_doctor` | `readOnlyHint: true`, `idempotentHint: true` | 严格只读体检 Node、`node:sqlite`、无头 `codex-cli` 启动耗时、固定枚举认证态与目录权限（零探测文件落盘） |

### 并发与安全边界

- **无批处理命令注入**：Windows 严禁经 `cmd.exe /c` 执行 `.cmd/.bat`，仅直启已校验绝对 `.exe` 或解析后的 `@openai/codex` Node 入口。
- **OS 级跨进程准入锁与 Fail-Closed 账本**：同步与异步调用共享基于 Node 24 内置 `node:sqlite`（`.admission.sqlite` + `BEGIN IMMEDIATE`，底层 OS `LockFileEx`/`fcntl`，进程崩溃内核自动释放）的准入互斥锁；全局 3 槽上限（`ERR_SLOTS_FULL` 优先于 `ERR_SESSION_BUSY`）、单物理工作树单写锁、`danger-full-access` 全局独占写、`worktree: true` 独立工作树并行写；账本读取损坏或 Git 根目录探测失败均 fail-closed 拒绝准入，避免裂锁双写。
- **三态进程身份校验与单写者远程取消**：取消与孤儿巡检区分 `dead / matched / mismatched / unverified`，绝不靠时间窗口启发式猜测补全 `pidStartTime`；活跃 owner 存活时跨进程取消仅持久化 `cancelRequestedAt` 由原 owner 单写者终止并落终态；未确认整树退出绝不提前释放写锁；`archive/delete` 与 `resume` 通过维护哨兵原子互斥。
- **Sidecar 本机信任边界**：全部 `/api/*`（含 `/api/agy-conversation`）强制校验 256-bit `X-Sidecar-Token`（兼容宿主 Token 与实例 Token 双白名单，兼容 SafeContentFrame，拦截外部 Origin 与非回环 Host）；在 Antigravity Desktop 外无宿主凭据独立启动时，默认锁定为**独立诊断模式**（会话详情、AGY 对话读取、文件预览、归档/删除、取消任务及凭据写入一律返回 `403 ERR_HOST_AUTH_REQUIRED`，仅开发调试显式传 `--trusted-local` 时放开）。
- **跨进程凭据互斥与零密钥回显**：OAuth 浏览器登录全生命周期与 API Key 写入共用按 `CODEX_HOME` 隔离的活 PID 跨进程租约锁（并发冲突返 `409 ERR_ONBOARDING_BUSY`）；API Key 仅经 stdin 传给 `codex login --with-api-key`，永不写入日志或回显；非回环自定义 Base URL 强制 `https://`；`codex_doctor` 与环境探测仅返回固定枚举，不透传原始 CLI 认证文本。
- **产出文件隔离与原子同步**：文件预览与文件夹定位严格限定在 `filesTouched` 白名单与 `realpath` 会话根边界内；`sync-to-agy.mjs` 拦截源/目标重叠及 symlink/junction，通过 `.codex-hub-manifest.json` 执行逐文件 SHA-256 校验，不覆写未归属文件。

### 目录结构

```text
codex-hub/
├── LICENSE                        # MIT 开源许可
├── plugin.json                    # Antigravity 插件清单
├── mcp_config.json                # stdio MCP Server 配置（${PLUGIN_ROOT}）
├── assets/
│   ├── logo.svg                   # 适配明暗主题的插件图标
│   ├── dashboard-preview.png      # README 跨对话全局总览与多轮续跑实拍图
│   ├── dashboard-split-agy.png    # README 内置三栏 AGY 对话分屏与折叠分组实拍图
│   └── dashboard-diff.png         # README 产出文件 Git Diff 预览图
├── rules/AGENTS.md                # 精简全局调度规范（8 条核心规则，含参谋裁决、代位实测与异步并行调度）
├── skills/codex-hub/SKILL.md      # <100 行纯 LLM 工具契约（9 工具、原生审查/分叉与 /swarm CLI 通道）
├── scripts/
│   ├── lib-codex-native.mjs       # 原生 SQLite 读取、本地 AGY 元数据解析、OS 准入锁与异步/审查/分叉调度内核
│   ├── mcp-server.mjs             # 零依赖 stdio MCP Server（9 工具）
│   ├── codex-ctl.mjs              # CLI 诊断、会话管理（含 review/fork/unarchive）与 /swarm worker 调度脚本
│   └── sync-to-agy.mjs            # Manifest 作用域安全同步安装器
├── sidecars/dashboard/
│   ├── sidecar.json               # 官方 Aux Pane Sidecar 清单
│   ├── main.mjs                   # 本地 HTTP API、鉴权门禁与 SHA-256 热重载
│   └── index.html                 # 零 CDN 单文件面板（可折叠分组、三栏对话分屏、审查 findings、归档恢复与 Diff 抽屉）
└── tests/
    └── verify.mjs                 # 38 项默认离线隔离回归、安全边界、故障注入与 v0.2 特性测试套件
```

### 验证与开发命令

```powershell
# 默认离线隔离验收（38 项检查，含对抗性故障注入与 v0.2 特性，0 Token 消耗、不触碰真实 ~/.codex）
node tests/verify.mjs

# 显式运行真实双轮 Codex E2E 验收（会调用真实 Codex CLI 并消耗模型额度）
node tests/verify.mjs --live

# 将本地仓库改动同步部署到 Antigravity 插件目录
node scripts/sync-to-agy.mjs
```

### 安全反馈与许可

- 如发现安全漏洞或隐私边界问题，请通过 GitHub Security Advisories 或 Issue 提交复现步骤（请勿附上真实 API Key 或本地敏感日志）。
- 本项目基于 [MIT License](./LICENSE) 开源。

</details>

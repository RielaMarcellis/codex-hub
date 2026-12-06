# Codex Hub

<p>
  <strong>给 Google Antigravity 配一个轻量、省额度、能随时“接着上次聊”的 OpenAI Codex 专属外脑。</strong>
</p>

> **当前版本：Windows 公开预览版 (`v0.1.0`)**
> 已在 **Windows 11 + Node.js `v24` + `codex-cli 0.173+`** 实测通过；macOS / Linux 已预留兼容路径但**尚未实机验证**。零第三方 npm 依赖，不修改 Antigravity 客户端文件，不惧宿主高频更新。

---

## 它能帮你做什么？

平时写大需求或深度排错时，你完全可以让 **Antigravity 当主控大脑（规划、审方案、跑验收）**，把具体写模块、改测试、对抗式代码审查交给 **Codex CLI** 协同完成：

- **同一件事接着聊，不失忆还巨省额度**：Antigravity 验收发现 Codex 写漏了边界情况？不用新开窗口重新喂一遍背景，直接在原 Codex 会话续跑返工。默认绝不破坏前缀，实测多轮续跑 Prompt Cache 命中率稳定 **95%+**。
- **异步并行编排，单工作树写锁防踩踏**：主对话可通过 `waitSeconds: 0` 同时派发多个 Codex 任务（最多 3 个并发执行槽），在等待期间继续做只读分析，并用 `codex_wait` 在同一轮内逐个接收、审查与续跑。跨进程准入锁保证**同一工作树同时只运行 1 个写任务**（只读审查可自由并行，需要同时写代码时传 `worktree: true` 写入独立工作树），并可随时用 `codex_cancel` 安全终止运行中或孤儿任务。
- **换任务自动单开，多线程不串台**：同时推进任务 A 和任务 B 时，各自独立会话互不污染；主对话、Subagent、`/swarm` 蜂群各自派出去的活都在侧边栏贴着清晰来源徽章（`主对话` / `Swarm` / `Subagent`），一眼看清谁在干什么。
- **内置平级协作与调度纪律，不添乱只提效**：通过精简的 `rules/AGENTS.md`（8 条核心规则）规范委派时机、同步/异步与并行边界——Antigravity 主控保留架构与交付拍板权，派活前先交齐背景与宿主约束，大改动先列计划再动手，谁动谁测、沙盒受限时主控代位在真实边界实测验收，让 Codex 真正成为降本增效的外脑。
- **右侧极简监工面板（零 CDN 单文件设计）**：自适应 Antigravity 明暗主题，只留 **「当前对话」** 和 **「全局总览」** 两个清爽菜单。实时监控运行中/孤儿任务并提供一键取消入口，查看 Prompt Cache 命中率进度条、每轮问答摘要、**红绿 Git Diff 抽屉**与**一键定位文件夹**，并将事件确认的改动与快照发现的**未归属变动（`unattributedChanges`）**诚实分开展示。
- **装完即用，已有配置零打扰**：自动扫盘找你本机的 `codex-cli`（连微软商店版 Codex Desktop 内置的无头内核都能直接认出来，不会弹桌面大窗口），复用你原有的 `~/.codex` 登录态和 `config.toml`，绝不乱改你的配置。

---

## 界面预览

**多轮会话管理与 Prompt Cache 追踪**（来源徽章、模型/沙箱标签、逐轮问答与缓存命中率一目了然）：

![Codex Hub 多轮会话与 Prompt Cache 追踪](./assets/dashboard-preview.png)

**产出文件 Git Diff 快照**（点开即看红绿代码差异，支持一键文件夹定位与复制路径）：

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

看到 `doctor` 显示 `codex-cli` 与 `node:sqlite` 均就绪后，重启或刷新 Antigravity 插件，就大功告成啦！

> **升级方式**：后续拉取最新代码后，在仓库根目录重新执行一次 `node scripts/sync-to-agy.mjs` 即可安全增量同步；Sidecar 通过 `.codex-hub-manifest.json` 校验完 SHA-256 后会自动热重载，无需手动杀进程。

---

## 日常怎么用最顺手？

装好后你不需要背任何命令，直接在 Antigravity 对话框里**用大白话吩咐**就行：

- **派新任务**
  > “帮我让 Codex 在这个项目里写一个带单测的限流模块，写完你跑一遍测试帮我把关。”
- **不满意直接同会话返工**
  > “刚才那个实现漏了超时重试，让 Codex 在原会话里直接补上。”
- **请 Codex 当独立审查员（只读不改文件）**
  > “让 Codex 用只读模式把咱们刚改的几个文件审一遍，按严重程度列清单。”
- **多任务异步并行编排**
  > “让 Codex 在当前工作区实现限流器、同时只读审查日志模块，再开一个独立 worktree 重构配置加载，你边整理验收清单边逐个回收把关。”
- **随时打开右侧监督台**
  - 在对话或侧边栏打开：`[Codex Hub](sidecar://codex-hub/dashboard/)`
  - 管理插件启停与组件：`[codex-hub](customization://codex-hub)`

---

## 常见问题

**Q：会覆盖我原来的 `~/.codex/config.toml` 或登录态吗？**
不会。环境探测全程严格只读；即使在首次引导卡片里填写自定义 Base URL，遇到已有 `config.toml` 也会直接拦下（`409`），除非你主动勾选二次确认覆盖。

**Q：侧边栏里会显示哪些会话？为什么已归档的看不到了？**
侧边栏以原生 `~/.codex`（`state_<N>.sqlite` 与 rollout JSONL）为事实源，专门聚合通过 `codex-hub` MCP 派发且**尚未归档/删除**的活跃会话，并按 Antigravity 对话分组。你在面板或 Codex 里归档/删除会话后会自动从活跃列表隐去，保持工作台清爽；若接口鉴权或 SQLite 出现异常，顶部会直接亮出明确报错条便于排查。

**Q：想卸载怎么清干净？**
直接删除 `~/.gemini/config/plugins/codex-hub` 即可（Windows 为 `%USERPROFILE%\.gemini\config\plugins\codex-hub`），完全不会删除你 `~/.codex` 里的任何原生对话历史。

---

## 技术架构与开发者参考

<details>
<summary><strong>点击展开：架构图、MCP 工具清单、安全边界、目录结构与离线验证命令</strong></summary>

### 系统架构

全部模块采用纯 Node.js ESM（**零第三方 npm 依赖**），通过 Antigravity 官方标准接口接入，绝不修改客户端 `app.asar`：

```text
Antigravity 对话 / Subagents / /swarm Workers
        │  (stdio JSON-RPC 2.0 · 8 MCP 工具 · 1260s 宿主超时)
        ▼
scripts/mcp-server.mjs  ──►  scripts/lib-codex-native.mjs  ──►  无头 codex-cli (直启，无 cmd.exe /c)
                                    │          │                        │
                                    │          ▼                        ▼
                                    │   plugin_data/codex-hub/    ~/.codex/state_<N>.sqlite
                                    │   bindings/<id>.json        ~/.codex/sessions/*.jsonl
                                    │   jobs/<id>.json (准入锁)    ~/.codex/config.toml (只读探测)
                                    ▼   (跨进程活 PID 锁)
                        sidecars/dashboard/main.mjs  ──►  官方 Aux Pane Web UI (index.html)
                        (宿主鉴权 / 独立诊断锁 / SHA-256 热重载)
```

### MCP 工具一览（8 工具）

| 工具名 | Annotations | 作用 |
| :--- | :--- | :--- |
| `codex_run` | `destructiveHint: true`, `openWorldHint: true` | 环境预检与跨进程准入检查后启动新 Codex 会话（只读显式传 `sandbox: "read-only"`，并行写传 `worktree: true`）；支持可选 `waitSeconds`（不传同步、`0` 立即返回 `jobId` 后台执行、`1..120` 超时转后台），两路诚实归属 `filesChanged` 与 `unattributedChanges` |
| `codex_resume` | `destructiveHint: true`, `openWorldHint: true` | 经同一准入路径、零前缀覆盖续跑已有 `sessionId`（绝不重传 `-C`/`-s`/`sandbox_mode`，默认不覆盖 `model`/`effort`），支持 `waitSeconds` 异步执行、精确单轮用量差值与两路改动归属 |
| `codex_wait` | `readOnlyHint: true`, `idempotentHint: true` | 按 `jobIds` 批量查询或阻塞等待任务（`mode: "any" \| "all"`，`waitSeconds: 0..120`），返回终态完整结果或运行中快照；读取不消耗结果，超时或客户端取消绝不终止后台任务 |
| `codex_cancel` | `destructiveHint: true`, `idempotentHint: true` | 校验目标进程 PID 与启动时间防复用误杀后终止进程树（支持跨进程及 `orphaned` 孤儿任务），置为 `cancelled` 并释放执行槽与写锁 |
| `codex_list` | `readOnlyHint: true`, `idempotentHint: true` | 查询当前归属对话或全局活跃 Codex 会话、所有非终态后台 `jobs`（便于跨轮找回）、来源角色、SQLite 状态与 `setupStatus` |
| `codex_archive` | `idempotentHint: true` | 调用原生 `codex archive` 归档会话并立即从活跃面板隐藏（目标会话存在非终态任务时拒绝并返回 `ERR_SESSION_HAS_ACTIVE_JOB`） |
| `codex_delete` | `destructiveHint: true`, `idempotentHint: true` | 调用原生 `codex delete --force` 永久删除会话；存在非终态任务时拒绝（`ERR_SESSION_HAS_ACTIVE_JOB`），原生失败/超时/取消时保留本地绑定，成功后写持久防复活墓碑 |
| `codex_doctor` | `readOnlyHint: true`, `idempotentHint: true` | 严格只读体检 Node、`node:sqlite`、无头 `codex-cli` 启动耗时、固定枚举认证态与目录权限（零探测文件落盘） |

### 安全边界

- **无批处理命令注入**：Windows 严禁经 `cmd.exe /c` 执行 `.cmd/.bat`，仅直启已校验绝对 `.exe` 或解析后的 `@openai/codex` Node 入口。
- **并发写锁、PID 防误杀与诚实归属**：同步与异步调用共享跨进程准入锁（全局 3 个执行槽、单物理工作树单写锁、`danger-full-access` 全局独占写、`worktree: true` 独立工作树并行写）；`codex_cancel` 校验 PID 与进程启动时间防 PID 复用误杀；事件流未确认的快照差异单独落入 `unattributedChanges`，绝不自动混入 `filesTouched`。
- **Sidecar 本机信任边界**：全部 `/api/*` 强制校验 256-bit `X-Sidecar-Token`（兼容 Antigravity 官方 `sidecar_sdk` 宿主 Token 与实例 Token 双白名单，兼容 SafeContentFrame，同时拦截外部站点 Origin 与非回环 Host）；在 Antigravity Desktop 外无宿主凭据独立启动时，默认锁定为**独立诊断模式**（会话详情、文件预览、归档/删除、取消任务及凭据写入一律返回 `403 ERR_HOST_AUTH_REQUIRED`，仅开发调试显式传 `--trusted-local` 时放开）。
- **跨进程凭据互斥与零密钥回显**：OAuth 浏览器登录全生命周期与 API Key 写入共用按 `CODEX_HOME` 隔离的活 PID 跨进程租约锁（并发冲突返 `409 ERR_ONBOARDING_BUSY`）；API Key 仅经 stdin 传给 `codex login --with-api-key`，永不写入日志或回显；非回环自定义 Base URL 强制 `https://`；`codex_doctor` 与环境探测仅返回固定枚举，不透传原始 CLI 认证文本。
- **产出文件隔离与原子同步**：文件预览与文件夹定位严格限定在 `filesTouched` 白名单与 `realpath` 会话根边界内；`sync-to-agy.mjs` 拦截源/目标重叠及 symlink/junction，通过 `.codex-hub-manifest.json` 执行逐文件 SHA-256 校验，不覆写未归属文件。

### 目录结构

```text
codex-hub/
├── LICENSE                      # MIT 开源许可
├── plugin.json                  # Antigravity 插件清单
├── mcp_config.json              # stdio MCP Server 配置（${PLUGIN_ROOT}）
├── assets/
│   ├── logo.svg                 # 适配明暗主题的插件图标
│   ├── dashboard-preview.png    # README 主界面预览图
│   └── dashboard-diff.png       # README 产出文件 Diff 预览图
├── rules/AGENTS.md              # 精简全局调度规范（8 条核心规则，含平级协作、代位实测与异步并行调度）
├── skills/codex-hub/SKILL.md    # <100 行纯 LLM 工具契约（8 工具与异步调度示例）
├── scripts/
│   ├── lib-codex-native.mjs     # 原生 SQLite 读取、环境探测/初始化、快照、跨进程锁与异步调度内核
│   ├── mcp-server.mjs           # 零依赖 stdio MCP Server（8 工具）
│   ├── codex-ctl.mjs            # CLI 诊断与会话管理脚本
│   └── sync-to-agy.mjs          # Manifest 作用域安全同步安装器
├── sidecars/dashboard/
│   ├── sidecar.json             # 官方 Aux Pane Sidecar 清单
│   ├── main.mjs                 # 本地 HTTP API、鉴权门禁与 SHA-256 热重载
│   └── index.html               # 零 CDN 单文件双菜单面板与条件式首启引导
└── tests/
    └── verify.mjs               # 默认离线隔离的回归与安全测试套件
```

### 验证与开发命令

```powershell
# 默认离线隔离验收（0 Token 消耗、不触碰真实 ~/.codex 与已安装插件目录）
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

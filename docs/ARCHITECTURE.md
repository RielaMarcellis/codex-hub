# Codex Hub 技术架构与开发者参考

本文档面向开发者与安全审计者，说明 Codex Hub 的底层模块结构、9 工具 stdio MCP 契约、并发安全边界与离线验证方法。普通用户上手指南请直接阅读 [README.md](../README.md)。

---

## 系统架构

全部模块采用纯 Node.js ESM（**零第三方 npm 依赖**，最低 `Node.js >= 22.13`，已在 `v24` 实测），通过 Antigravity 官方标准接口接入，绝不修改客户端 `app.asar`：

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

---

## MCP 工具一览（9 工具）

| 工具名 | Annotations | 作用 |
| :--- | :--- | :--- |
| `codex_run` | `destructiveHint: true`, `openWorldHint: true` | 环境预检与 OS 级跨进程准入检查后启动新 Codex 会话（只读传 `sandbox: "read-only"`，并行写传 `worktree: true`，附带截图传 `images`，一次性免落盘传 `ephemeral: true`）；支持可选 `waitSeconds`（`0..120`），异步前置快照不阻塞事件循环，两路诚实归属 `filesChanged` 与 `unattributedChanges` |
| `codex_resume` | `destructiveHint: true`, `openWorldHint: true` | 经同一准入路径、零前缀覆盖续跑已有 `sessionId`（绝不重传 `-C`/`-s`，默认不覆盖 `model`/`effort`）；传 `fork: true` 时执行 `codex exec fork` 从暖缓存分叉新子会话（支持 `worktree`/`title`/`ephemeral`）；支持 `images` 与 `waitSeconds` |
| `codex_review` | `readOnlyHint: true`, `openWorldHint: true` | 严格只读代码审查（不占工作树写锁，计入 3 槽准入）：支持 `target`（`"uncommitted"` / `{ base }` / `{ commit }`）、`ephemeral` 与 `waitSeconds`；默认直调原生 `codex exec review --json`，传 `focus` 或 `structured: true` 时经 `--output-schema` 输出结构化 `verdict + findings[]` 并在 Dashboard 按严重度渲染 |
| `codex_wait` | `readOnlyHint: true`, `idempotentHint: true` | 按 `jobIds` 批量查询或阻塞等待任务（`mode: "any" \| "all"`，`waitSeconds: 0..120`），返回终态完整结果（含 `review` / `forkedFromSessionId`）或运行中快照；读取不消耗结果，超时或客户端取消绝不终止后台任务 |
| `codex_cancel` | `destructiveHint: true`, `idempotentHint: true` | 三态进程身份校验（`dead / matched / mismatched / unverified`）防 PID 复用误杀，活跃 owner 走单写者远程取消协同，确认整树退出后才置 `cancelled` 并释放执行槽与写锁 |
| `codex_list` | `readOnlyHint: true`, `idempotentHint: true` | 单层扁平渐进披露查询：传 `agyConversationId` 时默认 `scope: "current"`（否则 `"all"`），默认仅返紧凑卡片、`latestResumable`、`archivedCount` 与后台 `jobs`（支持 `includeArchived: true` 按需展开归档与 `limit: 1..50` 分页截断，单次体积瘦身 ~90%） |
| `codex_archive` | `idempotentHint: true` | 在准入锁内原子占位维护互斥，调用原生 `codex archive` 归档隐藏；传 `unarchive: true` 时调用 `codex unarchive` 恢复归档会话（已删除会话拒返 `ERR_SESSION_DELETED`） |
| `codex_delete` | `destructiveHint: true`, `idempotentHint: true` | 与 `codex_archive` 共用原子维护互斥，调用原生 `codex delete --force` 永久删除；原生失败/超时/取消时保留本地绑定，成功后写持久防复活墓碑 |
| `codex_doctor` | `readOnlyHint: true`, `idempotentHint: true` | 严格只读体检 Node、`node:sqlite`、无头 `codex-cli` 启动耗时、固定枚举认证态与目录权限（零探测文件落盘） |

---

## 并发与安全边界

- **无批处理命令注入**：Windows 严禁经 `cmd.exe /c` 执行 `.cmd/.bat`，仅直启已校验绝对 `.exe` 或解析后的 `@openai/codex` Node 入口。
- **OS 级跨进程准入锁与 Fail-Closed 账本**：同步与异步调用共享基于 Node 24 内置 `node:sqlite`（`.admission.sqlite` + `BEGIN IMMEDIATE`，底层 OS `LockFileEx`/`fcntl`，进程崩溃内核自动释放）的准入互斥锁；全局 3 槽上限（`ERR_SLOTS_FULL` 优先于 `ERR_SESSION_BUSY`）、单物理工作树单写锁、`danger-full-access` 全局独占写、`worktree: true` 独立工作树并行写；账本读取损坏或 Git 根目录探测失败均 fail-closed 拒绝准入，避免裂锁双写。
- **三态进程身份校验与单写者远程取消**：取消与孤儿巡检区分 `dead / matched / mismatched / unverified`，绝不靠时间窗口启发式猜测补全 `pidStartTime`；活跃 owner 存活时跨进程取消仅持久化 `cancelRequestedAt` 由原 owner 单写者终止并落终态；未确认整树退出绝不提前释放写锁；`archive/delete` 与 `resume` 通过维护哨兵原子互斥。
- **Sidecar 本机信任边界**：全部 `/api/*`（含 `/api/agy-conversation`）强制校验 256-bit `X-Sidecar-Token`（兼容宿主 Token 与实例 Token 双白名单，兼容 SafeContentFrame，拦截外部 Origin 与非回环 Host）；在 Antigravity Desktop 外无宿主凭据独立启动时，默认锁定为**独立诊断模式**（会话详情、AGY 对话读取、文件预览、归档/删除、取消任务及凭据写入一律返回 `403 ERR_HOST_AUTH_REQUIRED`，仅开发调试显式传 `--trusted-local` 时放开）。
- **跨进程凭据互斥与零密钥回显**：OAuth 浏览器登录全生命周期与 API Key 写入共用按 `CODEX_HOME` 隔离的活 PID 跨进程租约锁（并发冲突返 `409 ERR_ONBOARDING_BUSY`）；API Key 仅经 stdin 传给 `codex login --with-api-key`，永不写入日志或回显；非回环自定义 Base URL 强制 `https://`；`codex_doctor` 与环境探测仅返回固定枚举，不透传原始 CLI 认证文本。
- **产出文件隔离与原子同步**：文件预览与文件夹定位严格限定在 `filesTouched` 白名单与 `realpath` 会话根边界内；`sync-to-agy.mjs` 临时 staging 位于 `os.tmpdir()`（不在插件根目录创建兄弟临时目录），拦截源/目标重叠及 symlink/junction，通过 `.codex-hub-manifest.json` 执行逐文件 SHA-256 校验，不覆写未归属文件。

---

## 目录结构

```text
codex-hub/
├── LICENSE                        # MIT 开源许可
├── plugin.json                    # Antigravity 官方 15 字段插件清单
├── agy-market.json                # AGY Market 市场伴随配置（多分类、标签、截图）
├── mcp_config.json                # stdio MCP Server 配置（${PLUGIN_ROOT}）
├── assets/
│   ├── logo.svg                   # 适配明暗主题的插件图标
│   ├── dashboard-preview.png      # 跨对话全局总览与多轮续跑实拍图
│   ├── dashboard-split-agy.png    # 内置三栏 AGY 对话分屏与折叠分组实拍图
│   └── dashboard-diff.png         # 产出文件 Git Diff 预览图
├── rules/AGENTS.md                # 极简常驻自主路由与底线规范（~2.1 KB，平时低 Token 占用）
├── skills/codex-hub/SKILL.md      # 57 行按需操作手册（9 工具契约、并发锁、/swarm 通道与 6 条实证协同协议）
├── scripts/
│   ├── lib-codex-native.mjs       # 原生 SQLite 读取、本地 AGY 元数据解析、OS 准入锁与异步/审查/分叉内核
│   ├── mcp-server.mjs             # 零依赖 stdio MCP Server（9 工具，含单层扁平渐进披露 codex_list）
│   ├── codex-ctl.mjs              # CLI 诊断、会话管理（含 review/fork/unarchive/--include-archived）与 /swarm 通道
│   └── sync-to-agy.mjs            # Manifest 作用域安全同步安装器
├── sidecars/dashboard/
│   ├── sidecar.json               # 官方 Aux Pane Sidecar 清单
│   ├── main.mjs                   # 本地 HTTP API、鉴权门禁与 SHA-256 热重载
│   └── index.html                 # 零 CDN 单文件面板
├── docs/
│   ├── ARCHITECTURE.md            # 本文档
│   └── REFERENCES.md              # 2025–2027 顶会实证文献与设计依据
└── tests/
    └── verify.mjs                 # 39 项默认离线隔离回归、安全边界、规则体积红线与渐进披露测试套件
```

---

## 本地开发与验证命令

```powershell
# 默认离线隔离验收（39 项检查，0 Token 消耗、不触碰真实 ~/.codex）
node tests/verify.mjs

# 显式运行真实双轮 Codex E2E 验收（调用真实 Codex CLI 并消耗模型额度）
node tests/verify.mjs --live

# 将本地仓库改动同步部署到 Antigravity 插件目录
node scripts/sync-to-agy.mjs

# 本机环境体检
node scripts/codex-ctl.mjs doctor
```

## 安全反馈

如发现安全漏洞或隐私边界问题，请通过 GitHub Security Advisories 或 Issue 提交复现步骤（请勿附上真实 API Key 或本地敏感日志）。

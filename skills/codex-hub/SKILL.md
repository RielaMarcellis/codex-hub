---
name: codex-hub
description: >-
  Zero-dependency stdio MCP bridge to local headless Rust codex-cli with native ~/.codex
  persistent sessions, Prompt Cache prefix preservation, and workspace file diff snapshots.
  Use when delegating coding, refactoring, code review, or research to Codex, resuming an
  existing Codex session, managing active sessions, diagnosing codex-cli setup, or coordinating
  parallel Codex workers inside /swarm.
---

# Codex Hub 工具契约

## 插件职责

- 通过热驻留 stdio MCP (`codex_hub`) 直连本机无头 `codex-cli`（不启动 GUI、不经 `cmd.exe /c`），复用原生 `~/.codex`（动态选取最高版本 `state_<N>.sqlite` + rollout JSONL）作为唯一事实源（SSoT）。
- 严格上下文隔离：子进程 JSONL 流在后台消费，仅返回精简结构化 JSON 摘要与文件改动快照，零原始冗长日志泄漏。

## 工具清单与使用条件

### 1. `codex_run`（启动新会话；`destructiveHint: true`, `openWorldHint: true`）
- **使用条件**：新派发编码、重构、代码审查或深度调研任务。
- **必填参数**：`cwd`（目标工作目录）、`prompt`（经 stdin 传入的任务指令）。
- **可选参数**：`title`（简明任务标题）、`agyConversationId`（来自 `<user_information>` 的 `Conversation ID`）、`agyConversationTitle`（已知对话标题）、`sandbox`（`"workspace-write"` 默认 / `"read-only"` / `"danger-full-access"`）、`model`、`effort`（`"low"` / `"medium"` / `"high"` / `"xhigh"`）、`worktree`（严格布尔，默认 `false`）、`timeoutMs`（`5000..1200000`，默认 `1200000`；宿主超时 `1260s`）。
- **返回字段**：`{ ok, sessionId, agyRootConversationId, agyConversationTitle, agyCallerKind, agyCallerRole, title, finalMessage, filesChanged, usage, durationMs, exitCode, activeSessionCount, activeSessions }`。

### 2. `codex_resume`（续跑已有会话；`destructiveHint: true`, `openWorldHint: true`）
- **使用条件**：对同一任务的追问、交叉验证反馈或返工修复。
- **必填参数**：`sessionId`（原生会话 UUID）、`prompt`。
- **可选参数**：`model`（**默认禁止传递**）、`effort`（**默认禁止传递**）、`timeoutMs`。
- **返回字段**：`{ ok, sessionId, finalMessage, filesChanged, usage, cumulativeUsage, durationMs, exitCode, activeSessionCount, activeSessions }`。

### 3. `codex_list`（查询活跃会话；`readOnlyHint: true`, `idempotentHint: true`）
- **使用条件**：按对话归属或全局查询尚未归档/删除的活跃 Codex 会话。
- **可选参数**：`agyConversationId`、`scope`（`"all"` 默认 / `"current"` 仅返回当前归属会话）。
- **返回字段**：`{ currentConversationId, currentSessions, agyGroups, stats, stale, sqliteStatus, setupStatus }`。

### 4. `codex_archive`（归档已完成会话；`idempotentHint: true`）
- **使用条件**：确认某项任务已彻底完结后，由调用者自主调用同步原生 `codex archive` 归档。
- **必填参数**：`sessionId`。
- **返回字段**：`{ ok, sessionId, stdout, stderr, activeSessionCount, activeSessions }`。

### 5. `codex_delete`（永久删除会话；`destructiveHint: true`, `idempotentHint: true`）
- **使用条件**：清理临时验证或废弃实验会话；原生删除失败/超时/取消时保留本地绑定，绝不静默丢数据。
- **必填参数**：`sessionId`。
- **返回字段**：`{ ok, sessionId, status, nativeDeleted, bindingDeleted, cleanupPending, activeSessionCount, activeSessions }`。

### 6. `codex_doctor`（环境诊断；`readOnlyHint: true`, `idempotentHint: true`）
- **使用条件**：严格只读体检 CLI 解析路径、认证状态枚举、SQLite 可读性与绑定目录权限（不写探测文件、不输出原始 CLI 认证文本）。
- **参数**：无必填参数。
- **返回字段**：`{ ok, nodeVersion, nodeSqliteAvailable, codex, sqlite, bindingsDir, setupStatus }`。

### 强制调用规则

- **显式只读沙箱**：只读代码审查、架构评审与调研**必须显式传 `sandbox: "read-only"`**，绝不依赖提示词口头约束。
- **归属透传与精简指令**：调用 `codex_run` 时，只要 `<user_information>` 含 `Conversation ID`，始终传入 `agyConversationId`（已知标题时附带 `agyConversationTitle`）；缺失时归入 `unbound`。指令中**优先传文件路径与行号/符号名**，除非精确定位特定代码片段或报错堆栈，否则不要粘贴整文件全文。
- **换任务单开 + 前缀一致性保护**：切换新任务时直接单开新 `codex_run`（原未完任务可保留待命）；同一任务续跑调用 `codex_resume`，底层永不重传 `-C`/`-s`/`sandbox_mode`，除非用户明确要求，**不要传 `model`/`effort` 覆盖**。本轮无新增 usage 或 rollout 推进时 `usage` 返回 `null`（不回填上轮）。
- **大改动先出计划**：跨多文件或高风险大改动前，先要求输出简洁改动计划清单确认后再改（若首轮用 `read-only` 出计划，确认后需切 `workspace-write` 执行；或用 `workspace-write` 首轮仅输出计划待确认）。
- **严格参数边界**：`worktree` 仅接受真布尔值（拒绝 `"false"` 字符串）；非法枚举、未知键或超范围 `timeoutMs` 会被直接拒绝。

## 错误码与环境未初始化处理

`codex_run` 与 `codex_resume` 在拉起进程前自动执行只读环境预检；未就绪时快速失败并返回 `{ ok: false, errorCode, error, setupStatus }`（零密钥回显）：

- **`CODEX_CLI_MISSING`**：未在 `CODEX_BIN`、`PATH`、`WindowsApps` 或标准用户目录探测到受信任无头 `codex` 可执行文件。先调用 `codex_doctor` 核实探测路径，再引导用户安装 `npm install -g @openai/codex` 或配置 `CODEX_BIN`。
- **`CODEX_AUTH_REQUIRED`**：CLI 可用，但 `config.toml` 有效提供方配置（含声明的 `env_key`）、`OPENAI_API_KEY` 与 `codex login` 均未就绪。先调用 `codex_doctor` 确认状态，再引导用户执行 `codex login`（ChatGPT OAuth）或在 Codex Hub 中配置 API Key 后重试。

## 标准工作流

1. **派发**：调用 `codex_run`（传 `cwd`、清晰主题 `title`、`sandbox` 及 `agyConversationId`；按路径引用文件；大改动先列计划清单）。
2. **独立交叉核验**：依据 `filesChanged` 与 `finalMessage`，亲自审阅改动文件并运行本地测试/静态检查。
3. **同任务续跑 / 换任务单开**：同任务返工或追问用原 `sessionId` 调用 `codex_resume`（不覆盖 `model`/`effort`）；切换新任务则单开新 `codex_run`。
4. **自主归档与清理**：借助每次返回的 `activeSessionCount` / `activeSessions`（目标会话所属对话的活跃会话清单，或调用 `codex_list` `scope: "current"`）随时掌握活跃会话与主题，按各任务完结进度自主决定保留、`codex_archive` 归档或 `codex_delete` 删除。

### `/swarm` 并行协同

- 各 worker 独立调用 `codex_run` / `codex_resume`，透传自身 `<user_information>` 的 `Conversation ID` 作为 `agyConversationId`（服务端自动归并到协调者 `rootConversationId` 并加跨进程锁）。
- 并行写代码时通过互不重叠目录、`worktree: true` 或 swarm 独立工作区隔离写入，只读审查 worker 固定传 `sandbox: "read-only"`，收尾后各自归档/清理所建会话。

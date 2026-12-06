---
name: codex-hub
description: >-
  Delegate scoped coding, test writing, refactoring, or read-only code review to the local
  headless OpenAI Codex CLI through the 8 codex_hub MCP tools, supporting native ~/.codex
  sessions and parallel async jobs. Use when the user asks to involve Codex, when an
  independent read-only review of a multi-file or security-sensitive change is useful, when a
  bug has resisted two fix attempts, or when an approved plan has independent tasks. Do not
  use for changes that depend on Antigravity host internals or require user decisions.
---

# Codex Hub 工具契约（8 工具）

通过热驻留 stdio MCP (`codex_hub`) 直连本机无头 `codex-cli`（不经 `cmd.exe /c`），以原生 `~/.codex`（最高版本 `state_<N>.sqlite` + rollout JSONL）为唯一事实源。子进程 JSONL 在后台消费，仅返回精简 JSON；参数严格 camelCase，拒绝未知键、非法枚举与非布尔 `worktree`（如 `"false"`）。

## MCP 工具接口

### 1. `codex_run`（`destructiveHint: true`, `openWorldHint: true`）
- **参数**：必填 `cwd`、`prompt`；可选 `title`、`agyConversationId`、`agyConversationTitle`、`sandbox`（`"workspace-write"` 默认 / `"read-only"` / `"danger-full-access"`）、`model`、`effort`（`"low"`/`"medium"`/`"high"`/`"xhigh"`）、`worktree`（严格布尔，默认 `false`）、`timeoutMs`（`5000..1200000`，默认 `1200000`；宿主超时 `1260s`）、`waitSeconds`（整数 `0..120`）。
- **同步/异步**：不传 `waitSeconds` 同步阻塞至终态；传 `0` 过准入后立刻返 `{ ok: true, status: "running", jobId, sessionId, title }`（`sessionId` 在 `thread.started` 前为 `null`）；传 `1..120` 最多等该秒数，未完转后台不杀进程。
- **终态返回**：`{ ok, jobId, sessionId, agyRootConversationId, agyConversationTitle, agyCallerKind, agyCallerRole, title, finalMessage, filesChanged, unattributedChanges, attribution, usage, durationMs, exitCode, activeSessionCount, activeSessions }`。

### 2. `codex_resume`（`destructiveHint: true`, `openWorldHint: true`）
- **参数**：必填 `sessionId`、`prompt`；可选 `model`、`effort`（默认不传以保前缀一致；底层永不重传 `-C`/`-s`/`sandbox_mode`）、`timeoutMs`、`waitSeconds`（同 `codex_run`）。
- **终态返回**：`{ ok, jobId, sessionId, finalMessage, filesChanged, unattributedChanges, attribution, usage, cumulativeUsage, durationMs, exitCode, activeSessionCount, activeSessions }`（本轮无新增用量时 `usage` 为 `null`）。

### 3. `codex_wait`（`readOnlyHint: true`, `idempotentHint: true`）
- **参数**：必填非空 `jobIds`（字符串数组）；可选 `mode`（`"any"` 默认 / `"all"`）、`waitSeconds`（`0..120`，默认 `60`；`0` 为非阻塞批量查询）。
- **返回**：`{ ok, jobs, timedOut }`。每个条目给出终态完整结果（含 `filesChanged`、`unattributedChanges`、`attribution`、`usage`、`durationMs`）或运行中快照（含 `status`、`title`、`elapsedMs`、`lastEvent`）；结果不消耗可重复读取；未知 `jobId` 仅影响对应条目。**等待超时或被客户端取消只结束本次等待，绝不取消后台任务。**

### 4. `codex_cancel`（`destructiveHint: true`, `idempotentHint: true`）
- **参数**：必填 `jobId`。校验目标进程 PID 与启动时间防复用误杀后终止进程树（支持同进程、跨进程与 `orphaned` 任务），置为 `cancelled` 并释放执行槽与写锁。

### 5. `codex_list`（`readOnlyHint: true`, `idempotentHint: true`）
- **参数**：可选 `agyConversationId`、`scope`（`"all"` 默认 / `"current"`）。
- **返回**：`{ currentConversationId, currentSessions, agyGroups, jobs, stats, stale, sqliteStatus, setupStatus }`；`jobs` 列出所有非终态任务（`jobId`、`sessionId`、`status`、`cwd`、`worktreeRoot`、`startedAt`），用于跨轮找回。

### 6. `codex_archive`（`idempotentHint: true`）
- **参数**：必填 `sessionId`。调用原生 `codex archive`，返回 `{ ok, sessionId, stdout, stderr, activeSessionCount, activeSessions }`。

### 7. `codex_delete`（`destructiveHint: true`, `idempotentHint: true`）
- **参数**：必填 `sessionId`。调用原生 `codex delete --force`；原生失败/超时/取消时保留本地绑定，返回 `{ ok, sessionId, status, nativeDeleted, bindingDeleted, cleanupPending, activeSessionCount, activeSessions }`。

### 8. `codex_doctor`（`readOnlyHint: true`, `idempotentHint: true`）
- **参数**：无必填参数。严格只读体检 CLI、认证态枚举、SQLite 与目录权限，返回 `{ ok, nodeVersion, nodeSqliteAvailable, codex, sqlite, bindingsDir, setupStatus }`。

## 准入约束、错误码与改动归属

- **跨进程准入（同步与异步共用；满额直接拒绝不排队，返回 `{ ok: false, errorCode, conflictingJobs }`）**：
  - `ERR_SLOTS_FULL`：全局（按数据目录）非终态任务达 3 个上限（`starting`、`running`、`orphaned`、只读均计入）。
  - `ERR_WORKTREE_BUSY`：同物理工作树已有写任务，或全局存在 `danger-full-access` 写任务（全局独占写）。`worktree: true` 不占当前工作树写锁，但占执行槽。
  - `ERR_SESSION_BUSY`：同一 `sessionId` 已有非终态任务。
  - `ERR_SESSION_HAS_ACTIVE_JOB`：`codex_archive` / `codex_delete` 目标会话仍有非终态任务。
- **环境预检错误码**（返 `{ ok: false, errorCode, error, setupStatus }`，零密钥回显）：
  - `CODEX_CLI_MISSING`：未探测到受信任无头 `codex`，先调 `codex_doctor` 核实，再引导安装 `@openai/codex` 或设 `CODEX_BIN`。
  - `CODEX_AUTH_REQUIRED`：CLI 可用但认证未就绪，先调 `codex_doctor` 确认，再引导 `codex login` 或配置 API Key。
- **任务状态**：`starting` → `running` → `completed` / `failed` / `cancelled` / `timed_out`；owner 失联后子进程仍活为 `orphaned`（继续占槽与写锁，需 `codex_cancel` 结束），已退出为 `lost` 并释放。
- **改动归属**：`item.completed` 文件改动事件归入 `filesChanged`（仅对其统计增删行）；仅由快照发现、事件中未出现的改动归入 `unattributedChanges`（可能来自 shell 命令或外部修改，不自动并入 `filesTouched`）。CLI 无文件改动事件时 `attribution` 为 `"snapshot"`（否则 `"events+snapshot"`），全部变化进 `unattributedChanges`；需要单任务完全干净 diff 时传 `worktree: true`。

## 异步并行调度示例

```text
codex_run(A: 实现限流器, 当前工作区, waitSeconds: 0)                -> jobA (写任务)
codex_run(B: 审查日志模块, sandbox: "read-only", waitSeconds: 0)    -> jobB (只读, 可与 A 并行)
codex_run(C: 重构配置加载, worktree: true, waitSeconds: 0)          -> jobC (独立工作树写)
主对话做只读分析, 整理验收清单
codex_wait([jobA, jobB, jobC], mode: "any")                         -> jobB 完成, 阅读审查意见
codex_wait([jobA, jobC], mode: "any")                               -> jobA 完成
  审查 A 的 filesChanged 与 unattributedChanges, 运行 tests/limiter
  codex_resume(A.sessionId, 补充边界用例, waitSeconds: 0)           -> jobA2 (C 在独立工作树, 不占当前写锁)
codex_wait([jobA2, jobC], mode: "all")                              -> 两者完成, 审查 C 的 diff 并合入当前分支
运行完整测试, 向用户汇报
```

## `/swarm` Worker CLI 通道

原生 `/swarm` worker 无法直接访问插件 MCP 时，可通过 `run_command` 调用 `node ~/.gemini/config/plugins/codex-hub/scripts/codex-ctl.mjs`（支持 `run` / `resume` / `wait` / `cancel` / `list` / `jobs` 及 `--wait-seconds`、`--json`），默认读取 `ANTIGRAVITY_CONVERSATION_ID` 并与 MCP 共用同一套准入锁、作业账本与来源识别。

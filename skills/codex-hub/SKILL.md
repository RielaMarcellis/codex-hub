---
name: codex-hub
description: >-
  Autonomously evaluate Token ROI and delegate high-value scoped coding, test writing, parallel
  worktree modules, or anti-anchoring read-only code review to the local headless OpenAI Codex CLI
  via the 9 codex_hub MCP tools (with native ~/.codex warm-cache resume, session forking, image
  attachments, and async parallel jobs). Proactively invoke when heterogeneous second-opinion
  review, stubborn-bug diagnosis, warm-cache rework, or clean-boundary parallelization yields clear
  quality/speed gain; skip Codex on trivial single-file edits, host-coupled Antigravity changes, or
  tasks requiring user decisions.
---

# Codex Hub 工具契约（9 工具）

通过热驻留 stdio MCP (`codex_hub`) 直连本机无头 `codex-cli`（不经 `cmd.exe /c`），以原生 `~/.codex`（最高版本 `state_<N>.sqlite` + rollout JSONL）为唯一事实源。参数严格 camelCase，拒绝未知键、非法枚举与非布尔标志。

## MCP 工具接口

### 1. `codex_run`（`destructiveHint: true`, `openWorldHint: true`）
- **参数**：必填 `cwd`、`prompt`；可选 `title`、`agyConversationId`、`agyConversationTitle`、`sandbox`（`"workspace-write"` 默认 / `"read-only"` / `"danger-full-access"`）、`model`、`effort`（`"low"`/`"medium"`/`"high"`/`"xhigh"`）、`worktree`（布尔，默认 `false`）、`images`（最多 8 个本地图片绝对路径，经 `-i` 传入）、`ephemeral`（布尔，默认 `false`，不落盘不建绑定）、`timeoutMs`（`5000..1200000`）、`waitSeconds`（`0..120`）。
- **同步/异步**：不传 `waitSeconds` 同步阻塞；`0` 过准入秒返 `{ ok: true, status: "running", jobId, sessionId, title }`；`1..120` 超时转后台不杀进程。
- **终态返回**：`{ ok, jobId, sessionId, agyRootConversationId, agyConversationTitle, agyCallerKind, agyCallerRole, title, finalMessage, filesChanged, unattributedChanges, attribution, usage, durationMs, exitCode, activeSessionCount, activeSessions }`。

### 2. `codex_resume`（`destructiveHint: true`, `openWorldHint: true`）
- **参数**：必填 `sessionId`、`prompt`；可选 `model`、`effort`（默认不传保前缀缓存；续跑永不重传 `-C`/`-s`）、`images`、`fork`（布尔，默认 `false`；传 `true` 时执行 `codex exec fork` 从暖缓存分叉新子会话不改父会话，仅此时允许传 `title`/`worktree`/`ephemeral`）、`timeoutMs`、`waitSeconds`。
- **终态返回**：同 `codex_run` 并附 `cumulativeUsage`（`fork: true` 时返回新子 `sessionId` 与 `forkedFromSessionId`）。跟进同任务工作时优先复用 `codex_list.latestResumable`。

### 3. `codex_review`（`readOnlyHint: true`, `destructiveHint: false`, `openWorldHint: true`）
- **参数**：必填 `cwd`（Git 仓库目录）；可选 `target`（`"uncommitted"` 默认 / `{ base: "<branch>" }` / `{ commit: "<sha>" }`）、`focus`（对抗审查重点，设置后默认开启结构化输出）、`structured`（布尔，输出严格 Schema JSON `review: { verdict, summary, findings[], next_steps[] }`）、`ephemeral`（布尔，默认 `false`）、`title`、`agyConversationId`、`agyConversationTitle`、`model`、`effort`、`timeoutMs`、`waitSeconds`。
- **行为**：严格只读（不占写锁，计入 3 槽准入）。无 `focus` 且 `structured: false` 时直调原生 `codex exec review --json`；带 `focus` 或 `structured: true` 时经 `codex exec -s read-only --output-schema --json` 输出结构化 `findings`。

### 4. `codex_wait`（`readOnlyHint: true`, `idempotentHint: true`）
- **参数**：必填非空 `jobIds`；可选 `mode`（`"any"` 默认 / `"all"`）、`waitSeconds`（`0..120`，默认 `60`；`0` 非阻塞查询）。
- **返回**：`{ ok, jobs, timedOut }`；终态条目包含完整 `finalMessage`/`filesChanged`/`review`/`forkedFromSessionId`；读取不消耗结果，超时或取消绝不终止后台任务。

### 5. `codex_cancel`（`destructiveHint: true`, `idempotentHint: true`）
- **参数**：必填 `jobId`。三态进程身份校验（PID + 启动时间）防复用误杀，活跃 owner 单写者协同终止整树后置 `cancelled` 并释放执行槽与写锁。

### 6. `codex_list`（`readOnlyHint: true`, `idempotentHint: true`）
- **参数**：可选 `agyConversationId`、`scope`（`"all"` 默认 / `"current"`）。
- **返回**：`{ currentConversationId, currentSessions, latestResumable, archivedSessions, agyGroups, jobs, stats, stale, sqliteStatus, setupStatus }`。

### 7. `codex_archive`（`idempotentHint: true`）
- **参数**：必填 `sessionId`；可选 `unarchive`（布尔，默认 `false`）。默认调原生 `codex archive` 归档隐藏；传 `unarchive: true` 调 `codex unarchive` 恢复归档会话（已删除会话拒返 `ERR_SESSION_DELETED`）。

### 8. `codex_delete`（`destructiveHint: true`, `idempotentHint: true`）
- **参数**：必填 `sessionId`。调原生 `codex delete --force` 永久删除；失败/超时保留本地绑定，成功后写防复活墓碑。

### 9. `codex_doctor`（`readOnlyHint: true`, `idempotentHint: true`）
- **参数**：无。只读体检 Node、`node:sqlite`、无头 `codex-cli`、认证枚举与目录权限。

## 准入约束与错误码

- **跨进程 OS 级 SQLite 准入锁（同步/异步共用，满额直拒不排队）**：`ERR_SLOTS_FULL`（全局 3 槽优先于 `ERR_SESSION_BUSY`）、`ERR_WORKTREE_BUSY`（同物理工作树单写锁 / `danger-full-access` 全局独占写；`codex_review` 与 `read-only` 不占写锁）、`ERR_SESSION_BUSY`（同会话运行中或维护中）、`ERR_SESSION_HAS_ACTIVE_JOB`、`ERR_NOT_GIT_REPO`、`CODEX_CLI_MISSING`、`CODEX_AUTH_REQUIRED`。
- **改动归属**：`item.completed` 文件改动事件进 `filesChanged`；仅快照发现的变化进 `unattributedChanges`（不混入 `filesTouched`）；需完全干净 diff 传 `worktree: true`。

## 异步并行调度示例

```text
codex_run(A: 实现限流器, 当前工作区, waitSeconds: 0)                              -> jobA (写)
codex_review(B: target="uncommitted", focus="检查并发锁", waitSeconds: 0)         -> jobB (只读并行)
codex_resume(C: sessionId=..., fork=true, worktree=true, waitSeconds: 0)          -> jobC (独立工作树分叉写)
codex_wait([jobA, jobB, jobC], mode: "any")                                       -> 逐个回收、源码验真并按裁决推进
```

## `/swarm` Worker CLI 通道

原生 `/swarm` worker 无法直连插件 MCP 时，调用 `node ~/.gemini/config/plugins/codex-hub/scripts/codex-ctl.mjs`（支持 `run` / `resume` / `fork` / `review` / `wait` / `cancel` / `list` / `jobs` / `archive` / `unarchive` 及 `--image` / `--ephemeral` / `--wait-seconds` / `--json`），自动读取 `ANTIGRAVITY_CONVERSATION_ID` 并共用同一准入锁与账本。

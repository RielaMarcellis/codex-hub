# Codex Hub 异步编排方案

状态：首版范围已确定，待实现
日期：2026-12-07
适用版本：codex-hub v0.1.x（基于提交 `d015cad`）

## 变更记录

| 版本 | 日期 | 内容 |
|---|---|---|
| v0.1 | 2026-12-07 | 初稿 |
| v0.2 | 2026-12-07 | 吸收 Antigravity 与 Codex 联合评审：补跨进程准入锁、孤儿任务处理、快任务收口、改动归属的能力边界；工具总数定为 8；首版每个工作树只允许一个写任务，writeScope 移至第二阶段；hooks 延后 |
| v0.3 | 2026-12-07 | 新增第 7.4 节：借鉴 openai/codex-plugin-cc 的审查工具、收尾审查闸门、会话转交、app-server 对接与续跑提示，并列出不照搬的部分 |

## 1. 目标

主对话可以同时派发多个 Codex 任务，在等待期间继续做其他工作，在同一轮内逐个接收、审查、续跑这些任务，最后统一验收。

首版的并行边界：

- 同一物理工作树中，同时最多一个写任务。
- 只读任务（审查、调研）与写任务可以并行。
- 需要两个任务同时写代码时，其中一个使用 `worktree: true` 写入独立工作树。

不追求的东西：

- 不依赖 Antigravity 后台命令的完成通知来唤醒主对话。
- 后台任务可以跨越多次工具调用持续运行，但不承诺在 MCP 服务进程退出后继续运行。

## 2. 设计原则

1. **能写进代码的约束，不写进提示词。** 准入互斥、执行槽上限、任务存活检测由 MCP 服务端保证；提示词只负责"何时选哪种方式"这类判断。
2. **明确能力边界。** 代码保证受管任务的准入互斥，并报告可见的改动证据；不承诺识别 Codex 通过 shell 命令产生的每一处改动由谁造成。需要单任务完全干净的 diff 时，使用 `worktree: true`。
3. **默认安全，向后兼容。** 不传 `waitSeconds` 时保持现有同步行为；同步调用与异步调用走同一条准入路径。
4. **调度在主对话的同一轮内完成。** 主对话派发后通过 `codex_wait` 等待，所有任务结束前不结束本轮。
5. **满额直接报错，不做隐藏排队。**

## 3. 决策框架

"隔离"拆成两个互相独立的问题：

| 问题 | 默认 | 可选 | 选可选项的条件 |
|---|---|---|---|
| 谁来跟进 Codex 任务 | 主对话直接调用 `codex_run` / `codex_wait` | `codex-worker` 子代理（首版默认关闭，见第 7 节） | 预计需要 3 轮以上"改—测—返工"且中间输出对主对话无用；同时进行的 Codex 任务达到 3 个；主对话上下文已经很长 |
| Codex 写在哪里 | 当前工作区（独占写） | `worktree: true`（`codex_run` 已支持，见 `scripts/mcp-server.mjs:86`） | 当前工作树已有写任务在运行；高风险重构；需要先审 diff 再合入 |

不使用子代理的情形：任务依赖本对话中讨论过的宿主约束或用户决定。子代理不继承父对话历史，这类信息在交接中最容易丢失。

阈值（3 轮、3 个任务）为经验值，可按实际使用调整。

## 4. 首版：执行层（代码）

### 4.1 工具接口

工具总数由 6 个增至 8 个：`codex_run`、`codex_resume`、`codex_list`、`codex_archive`、`codex_delete`、`codex_doctor`，新增 `codex_wait`、`codex_cancel`。不设独立的 `codex_status`。所有新增参数使用 camelCase，与现有 `timeoutMs`、`agyConversationId` 一致。

**`codex_run` / `codex_resume` 新增参数 `waitSeconds`**

| 取值 | 行为 |
|---|---|
| 不传 | 保持现有同步行为，但同样经过第 4.3 节的准入检查 |
| `0` | 通过准入后立即返回 |
| `1`–`120` | 最多等待该秒数；未完成则返回运行中状态，任务继续在后台执行 |

返回运行中状态时：

```json
{
  "ok": true,
  "status": "running",
  "jobId": "job_...",
  "sessionId": null,
  "title": "..."
}
```

`sessionId` 在 Codex 输出 `thread.started` 事件前为 `null`，之后由 `codex_wait` 返回。

**新增 `codex_wait`**

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `jobIds` | 字符串数组，**必填且非空** | — | 要查询或等待的任务 |
| `mode` | `"any"` \| `"all"` | `"any"` | 任一任务到达终态即返回，或全部到达终态才返回 |
| `waitSeconds` | 整数，0–120 | 60 | `0` 表示不阻塞的批量查询；上限远小于宿主 1260 秒的调用超时 |

行为约定：

- 每次调用都返回 `jobIds` 中**每一个**任务的当前状态：已到终态的给出完整结果，运行中的给出快照。
- 读取不消耗结果：同一个已完成任务可以被重复读取。因此即使任务在 `codex_run` 返回后、首次 `codex_wait` 前就已结束，结果也不会丢失。
- 未知的 `jobId` 在对应条目中返回错误，不影响其他条目。
- **`codex_wait` 超时或被客户端取消，只结束本次等待，绝不取消后台任务。** 现有 MCP 服务在收到 `notifications/cancelled` 时会中止对应请求（`scripts/mcp-server.mjs:385`），实现时必须保证该中止不传递到后台任务。

返回：

```json
{
  "jobs": [
    {
      "jobId": "...",
      "sessionId": "...",
      "status": "completed",
      "finalMessage": "...",
      "filesChanged": [],
      "unattributedChanges": [],
      "attribution": "events+snapshot",
      "usage": {},
      "durationMs": 0
    },
    {
      "jobId": "...",
      "sessionId": "...",
      "status": "running",
      "title": "...",
      "elapsedMs": 0,
      "lastEvent": "item.completed: command_execution"
    }
  ],
  "timedOut": false
}
```

**新增 `codex_cancel`**

- 参数：`jobId`。
- 结束任务前校验目标进程的 PID 与启动时间，防止 PID 被系统复用后误杀无关进程。
- 现有进程树终止函数 `killProcessTree`（`scripts/lib-codex-native.mjs:730`）只接收子进程对象。取消由其他 MCP 进程启动的任务（含孤儿任务）时，需要补一个按 PID 结束进程树的版本，复用同样的 Windows `taskkill /F /T` 与 POSIX 进程组信号逻辑。
- 成功后任务置为 `cancelled`，释放执行槽与写锁。

**`codex_list` 调整**

返回结果增加 `jobs` 字段，列出所有非终态任务（`jobId`、`sessionId`、`status`、`cwd`、`worktreeRoot`、`startedAt`）。`codex_wait` 要求显式传入 `jobIds`，本轮中断后，下一轮通过这里找回任务。

### 4.2 任务状态与生命周期

```text
starting → running → completed | failed | cancelled | timed_out
               │
               └─（owner 进程失联）→ orphaned → cancelled（经 codex_cancel）
                                         └─→ lost（确认子进程已退出）
```

| 状态 | 含义 | 是否占用执行槽与写锁 |
|---|---|---|
| `starting` | 已通过准入并落盘占位，CLI 尚未启动或尚未取得 PID | 是 |
| `running` | Codex 子进程运行中 | 是 |
| `orphaned` | 启动该任务的 MCP 进程已退出，但 Codex 子进程可能仍在写入 | **是** |
| `completed` / `failed` / `cancelled` / `timed_out` | 终态 | 否 |
| `lost` | owner 进程已退出，且已确认 Codex 子进程不存在 | 否 |

存活检测规则：

1. 检测时机：MCP 服务启动时，以及每次准入检查、`codex_wait`、`codex_list` 时。
2. 每个非终态任务记录 `ownerPid` 与 owner 启动时间。owner 仍存活时，**任何其他 MCP 进程都不得修改该任务的状态**。
3. owner 已退出时：若 Codex 子进程（按 PID 与启动时间校验）仍存活，置为 `orphaned`；若已确认不存在，置为 `lost`。
4. `orphaned` 任务不自动结束、不自动恢复。它继续占用写锁，在侧栏与 `codex_wait` / `codex_list` 中显示，只能通过 `codex_cancel` 结束，或在子进程自行退出后转为 `lost`。退出码此时已无法取得，因此不转为 `completed`。

存储：

- 进程内 `Map<jobId, Job>`，供 `codex_wait` 订阅状态变化。
- 磁盘 `<DATA_DIR>/jobs/<jobId>.json`，供侧栏、其他 MCP 进程与存活检测读取。
- 写入方式：写临时文件后改名。Windows 下改名可能因目标文件被杀毒或索引进程占用而返回 `EPERM` / `EBUSY`，需短暂退避重试（例如最多 5 次、间隔 50 ms，具体数值实现时确定）。

字段：`jobId`、`sessionId`、`agyConversationId`、`agyRootConversationId`、`cwd`、`worktreeRoot`、`worktree`、`sandbox`、`isWriter`、`pid`、`pidStartTime`、`ownerPid`、`ownerStartTime`、`startedAt`、`updatedAt`、`status`、`exitCode`、`finalMessage`、`filesChanged`、`unattributedChanges`、`attribution`、`usage`、`lastEvent`。

超时：沿用 `timeoutMs`，上限保持 1,200,000 ms。

清理：终态任务文件保留一段时间后删除（例如 24 小时，具体数值实现时确定）。

### 4.3 准入检查

所有会启动 Codex 进程的调用（`codex_run`、`codex_resume`，无论同步还是异步）都经过同一条准入路径：

1. 获取一把短时跨进程准入锁 `<DATA_DIR>/jobs/.admission.lock`。复用现有会话锁的实现方式（`withSessionLock`，`scripts/lib-codex-native.mjs:3397`；过期锁判定 `isLockMetadataStale`，`:3350`；原子回收 `tryAtomicReclaimStaleLock`，`:3360`），不另造锁机制。
2. 锁内按第 4.2 节刷新所有非终态任务的存活状态。
3. 锁内检查以下条件，任一不满足即拒绝：

| 检查 | 规则 | 错误码 |
|---|---|---|
| 执行槽 | 全局（按 `<DATA_DIR>`）非终态任务少于 3 个；`starting`、`orphaned`、只读任务均计入 | `ERR_SLOTS_FULL` |
| 会话 | 同一 `sessionId` 不能有非终态任务（与现有会话锁一致） | `ERR_SESSION_BUSY` |
| 写独占 | 写任务（`sandbox` 不是 `read-only`）要求同一物理工作树没有其他非终态写任务 | `ERR_WORKTREE_BUSY` |
| 完全访问 | `danger-full-access` 任务可写磁盘任意位置，要求全局没有其他非终态写任务；它运行期间也不接纳新的写任务 | `ERR_WORKTREE_BUSY` |

4. 锁内落盘 `starting` 占位记录，然后释放锁。
5. 锁外启动 CLI，取得 PID 后更新为 `running`；启动失败则置为 `failed`。

物理工作树的判定：取 Git 顶层目录的真实路径（解析符号链接与 junction）；非 Git 目录取 `cwd` 的真实路径。`worktree: true` 的任务在准入时尚不知道 Codex 将创建的目录，因此**不占用当前工作树的写锁，但占用执行槽**；运行中取得实际目录后写入 `worktreeRoot`。

拒绝时返回冲突任务列表，便于主对话决定等待、取消或改用 `worktree: true`：

```json
{ "ok": false, "errorCode": "ERR_WORKTREE_BUSY", "conflictingJobs": [{ "jobId": "...", "title": "...", "status": "running" }] }
```

`codex_archive` / `codex_delete`：目标会话存在非终态任务时拒绝，返回 `ERR_SESSION_HAS_ACTIVE_JOB`。

### 4.4 改动文件归属

现状：每轮的改动由"运行前后对整个工作区各拍一次快照再比较"得出（`scripts/lib-codex-native.mjs:5107` / `:5204`，续跑路径为 `:5468` / `:5505`，比较函数 `compareWorkspaceSnapshots` 位于 `:3855`）。工作区中任何来源的改动（主对话、用户、其他工具）都会被计入。

改为两路证据，分开报告：

| 来源 | 判定 | 写入字段 |
|---|---|---|
| `codex exec --json` 的 `item.completed` 文件改动事件（`changes[].path` 与 `kind`：`add` / `delete` / `update`，定义见 Codex 源码 `codex-rs/exec/src/exec_events.rs` 的 `FileChangeItem` / `FileUpdateChange`） | 归属本任务 | `filesChanged` |
| 仅由快照比较发现、事件中没有的变化 | 不定责：可能来自 Codex 的 shell 命令（如代码生成、`npm install` 写锁文件），也可能来自主对话或用户 | `unattributedChanges` |

约定：

- `unattributedChanges` 不自动并入会话的 `filesTouched`，侧栏单独展示。
- 结果中的 `attribution` 取 `"events+snapshot"`；所装 CLI 不输出文件改动事件时取 `"snapshot"`，此时全部变化进入 `unattributedChanges`。
- 事件中的类型标签与字段名以所装 CLI 版本的实际输出为准。
- 增删行数仅对 `filesChanged` 中的路径计算。
- 需要单任务完全干净的 diff 时，使用 `worktree: true`。

### 4.5 侧栏

- 读取 `jobs/*.json`，显示 `starting`、`running`、`orphaned` 任务的已耗时与最近一条事件；`orphaned`、`lost`、`failed` 显式标出。
- 提供取消运行中任务与孤儿任务的入口（调用 `codex_cancel` 的同一逻辑）。
- 会话详情中，`unattributedChanges` 与 `filesChanged` 分开展示。

## 5. 首版：提示层

### 5.1 `rules/AGENTS.md`

常驻规则只写"何时、选哪种"，工具参数细节留在 SKILL.md。建议新增：

```markdown
6. **委派时机**：
   - 用户明确要求使用 Codex 时委派。
   - 以下情况可主动委派，发起前在对话中说明委派内容与沙箱模式：
     a. 完成跨 3 个以上文件或涉及鉴权、并发、数据删除的改动后，以 `sandbox: "read-only"` 请 Codex 做独立审查；
     b. 同一问题两次修复失败后，以只读模式请 Codex 给出第二诊断；
     c. 用户已批准的计划中，存在可并行的独立任务。
   - 以下情况不主动委派：改动依赖 Antigravity 宿主协议（插件、侧栏、网关、鉴权）；需要用户做决定。
7. **同步与异步**：每次调用单独决定。下一步需要该任务的结果时，不传 waitSeconds（同步）；手上有不依赖该结果的工作，或需要同时派发多个任务时，传 waitSeconds: 0，之后用 codex_wait 取回结果。
8. **并行规则**：
   - 同一工作树同时只运行一个写任务；需要第二个写任务时，传 worktree: true，或改为只读任务。
   - 某个工作树有 Codex 写任务运行时，主对话不修改该工作树中的文件，可以进行只读分析、派发只读任务或在其他工作树工作。
   - 用 codex_wait（传入全部 jobId，mode: "any"）等待，不使用 sleep；需要只查不等时传 waitSeconds: 0。
   - 任务运行期间不运行完整测试，全部结束后再运行。
   - 所有任务结束前不结束本轮；确需结束时，在回复中列出未结束任务的 jobId。下一轮先用 codex_list 找回。
   - 同一会话运行中不发送新指令；需要改方向时先 codex_cancel，再 codex_resume。
   - 收到 ERR_SLOTS_FULL 或 ERR_WORKTREE_BUSY 时，等待已有任务结束，或改用 worktree: true，不重复重试。
```

### 5.2 `skills/codex-hub/SKILL.md`

- `description` 改为包含触发条件，例如：`Delegate scoped coding, test writing, or read-only code review to the local OpenAI Codex CLI through the codex_hub MCP tools, and run several Codex jobs in parallel. Use when the user asks to involve Codex, when an independent read-only review of a multi-file or security-sensitive change is useful, when a bug has resisted two fix attempts, or when an approved plan has independent tasks. Do not use for changes that depend on Antigravity host internals.`
- 正文只保留工具契约（参数、返回、错误码）与第 6 节的调度示例；与 `rules/AGENTS.md` 重复的规则删除，避免两处规则不一致。

## 6. 调度示例

```text
codex_run(A：实现限流器，当前工作区，waitSeconds: 0)                -> jobA（写任务）
codex_run(B：审查日志模块，sandbox: "read-only"，waitSeconds: 0)    -> jobB（只读，可与 A 并行）
codex_run(C：重构配置加载，worktree: true，waitSeconds: 0)          -> jobC（写入独立工作树）
主对话做只读分析，整理验收清单
codex_wait([jobA, jobB, jobC], mode: "any")   -> jobB 完成，阅读审查意见
codex_wait([jobA, jobC], mode: "any")         -> jobA 完成
  审查 A 的 filesChanged 与 unattributedChanges，运行 tests/limiter
  codex_resume(A 的 sessionId，补充边界用例，waitSeconds: 0)        -> jobA2
codex_wait([jobA2, jobC], mode: "all")        -> 两者完成
  审查 C 的 diff，把独立工作树中的改动合入当前分支
运行完整测试，向用户汇报
```

注：`jobA2` 能在 `jobC` 运行期间通过准入，是因为 C 在独立工作树中，不占用当前工作树的写锁；且执行槽内此时只有 A2 与 C 两个任务。

## 7. 第二阶段（首版稳定、真机验证后）

### 7.1 hooks

| 钩子 | 用途 | 注意事项 |
|---|---|---|
| `PreToolUse` | 调用 codex_hub 工具时自动补上 `agyConversationId` | 官方文档中 `overwrite` 字段为**浅合并**（只合并参数对象最外层）。若参数嵌套在 `Arguments` 对象中，钩子必须读出完整的原参数、补字段后整体写回，否则其他参数会被覆盖 |
| `Stop` | 存在未结束任务时阻止本轮结束；可选扩展为收尾审查闸门（见第 7.4 节第（2）项） | 返回 `{"decision": "continue"}` 会重新进入执行循环；必须检查输入中的 `continuationActive`，避免无限循环 |

路径约定：联合评审在真机上确认，插件 `hooks.json` 的工作目录为插件根目录，`${PLUGIN_ROOT}` 不会在 `command` 字符串中被替换，脚本须写相对路径（如 `node ./scripts/hook.mjs`）。官方 Hooks 文档未提及 `${PLUGIN_ROOT}`。

首版不使用 hooks 的理由：`<user_information>` 已提供 Conversation ID，单为提醒引入钩子收益有限。

### 7.2 writeScope（同一工作树并行写）

仅在首版稳定且确有同一工作树并行写需求时引入。引入时须包含联合评审提出的约束：

- writeScope 是调度准入约定，不是文件归属证明。
- 事件流中明确落在范围外的改动进入 `scopeViolations`；仅由快照发现、范围外的变化仍归入 `unattributedChanges`，不自动定责。
- `codex_resume` 默认继承原任务的 writeScope，可显式覆盖。
- 未声明 writeScope（含空数组）的写任务独占工作树；`danger-full-access` 不因声明了范围而获准并行写。

### 7.3 可选子代理 `codex-worker`

`agents/codex-worker.md` 骨架：

```markdown
---
name: codex-worker
description: >-
  将边界清晰的编码、补测试或只读代码审查交给本机 OpenAI Codex 执行，并核验结果。
  适用于需要多轮改—测—返工、且中间过程无需主对话参与的独立任务。
  不适用于依赖 Antigravity 宿主协议、插件网关或侧栏机制的改动，以及需要用户决策的任务。
tools:
  - read_file
  - run_command
  - send_message
  - <codex_run 在 Antigravity 中显示的工具名>
  - <codex_resume 在 Antigravity 中显示的工具名>
  - <codex_wait 在 Antigravity 中显示的工具名>
subagent: true
mainAgent: false
model: inherit
commandExecutionPolicy: sandbox
---
# 职责
只负责派发与验收，不自行编写业务代码。
1. 将背景、目标文件路径与不可破坏的约束整理为完整指令后调用 codex_run；只读审查必须传 sandbox: "read-only"；传入自身的 Conversation ID 作为 agyConversationId。
2. Codex 返回后阅读 filesChanged 与 unattributedChanges 中的文件并运行相关测试；未通过时用 codex_resume 在原会话返工，最多两轮。
3. 向父代理回报：改动文件、测试结果、遗留问题与 sessionId，不粘贴完整 diff。
```

启用前需在真机确认：

- [ ] MCP 工具能否通过 `tools` 白名单放行，工具名拼写是否正确（官方已知问题：拼错会导致子代理挂起）。
- [ ] 子代理完成后，结果消息能否送达父对话；父对话已结束本轮时，收到消息后是否会继续执行。
- [ ] 使用 worktree 模式时，子代理被终止后临时 worktree 会被自动清理（官方文档说明），未合并的改动是否随之丢失。
- [ ] 侧栏是否将子代理发起的会话正确标记为 Subagent 并归入根对话。

### 7.4 借鉴 openai/codex-plugin-cc

[openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 是 OpenAI 为 Claude Code 发布的 Codex 插件（2026-12-07 查看，版本 1.0.6）。宿主不同，代码不能直接复用。以下列出其中值得借鉴的设计及在 codex-hub 中的落地方式，均为第二阶段候选，首版不纳入。

#### （1）审查作为独立能力

官方做法：

- `/codex:review`：通过 app-server 的 `review/start` 调用 Codex 内置审查器，线程只读且不落盘（`ephemeral`），输出为文本。审查对象为工作区未提交的改动，或当前分支相对基线分支的 diff。
- `/codex:adversarial-review`：以自定义提示词发起只读回合，质疑实现方案、设计取舍与隐含假设，可附加关注点。最终输出由 `outputSchema` 约束为 `schemas/review-output.schema.json`：
  - `verdict`：`approve` | `needs-attention`
  - `summary`
  - `findings[]`：`severity`（`critical` / `high` / `medium` / `low`）、`title`、`body`、`file`、`line_start`、`line_end`、`confidence`（0–1）、`recommendation`
  - `next_steps[]`
- 两个命令都约定"只审不改"，原样返回审查结果。

codex-hub 落地：

- 新增 `codex_review` 工具（第二阶段工具数 8 → 9）。建议参数：`target`（`"uncommitted"` | `{ "base": "<branch>" }` | `{ "commit": "<sha>" }`）、`focus`（可选，挑战式审查的关注点）、`cwd`、`waitSeconds`（语义同第 4.1 节）。
- 实现：
  - 无 `focus` 时调用 `codex exec review --uncommitted | --base <branch> | --commit <sha> --json`。
  - 有 `focus` 或需要结构化结果时，用 `codex exec -s read-only --output-schema <schema> --json` 加审查提示词。
  - 本机 codex-cli 0.173.0-alpha.4.1 的 `codex exec review --help` 列出了 `--uncommitted`、`--base`、`--commit`、`--json`、`--output-schema`、`--ephemeral`。`--output-schema` 与内置审查器组合使用的效果未验证。
- 固定只读：不占写锁，占执行槽，经过第 4.3 节准入。
- 返回结构化的 `findings`，侧栏按严重度展示。工具本身不修改代码，由主对话决定是否修改。
- 第 5.1 节规则 6a（改动后请 Codex 独立审查）改为调用 `codex_review`。

#### （2）可选的收尾审查闸门

官方做法（`scripts/stop-review-gate-hook.mjs`）：

- 默认关闭，用 `/codex:setup --enable-review-gate` 开启，配置按工作区保存。
- 开启后，每轮结束时 `Stop` 钩子把上一轮最后一条回复交给 Codex 只读核查：上一轮没有直接改代码则放行，改了代码则审查能否交付。Codex 回复的首行必须是 `ALLOW: <原因>` 或 `BLOCK: <原因>`。
- `BLOCK` 时钩子返回 `decision: "block"` 与原因，阻止本轮结束，让 Claude 继续修改。
- 钩子超时 900 秒，内部审查超时 15 分钟。
- 闸门关闭时，同一钩子仍会提示尚在运行的 Codex 任务。

codex-hub 落地（并入第 7.1 节的 `Stop` 钩子）：

- 默认关闭，通过配置开启。
- "本轮是否有改动"由代码判断（例如比较 git 工作区状态与上次审查时的状态），无改动时不调用 Codex。官方插件交给 Codex 自行判断，无改动的轮次也要启动一次 Codex。
- 有改动时调用 `codex_review`（只读）。结论为需要修改时返回 `{"decision": "continue"}`，让主对话继续处理；输入中 `continuationActive` 为真时不再审查，避免循环。
- Antigravity 的 `Stop` 输出能否携带说明文字、说明文字是否送达模型，需真机确认。
- 审查失败、超时或输出格式异常时放行，并在侧栏提示（fail-open）。官方插件在这些情况下一律阻断，用户需手动绕过。
- 审查超时须小于 Antigravity 对钩子的超时上限，具体上限以文档或真机为准。

#### （3）会话转交

官方做法：`/codex:transfer` 将当前 Claude Code 对话记录（`~/.claude/projects/` 下的 JSONL）通过 app-server 的 `externalAgentConfig/import`（迁移项类型 `SESSIONS`）导入为 Codex 线程，并返回 `codex resume <id>`，之后可在 Codex 中接着做。该功能依赖 Codex 原生支持导入 Claude Code 会话，不支持的 Codex 版本会报错。

codex-hub 落地：未查到 Codex 支持导入 Antigravity 的对话格式，不能照搬。替代做法是近似转交：

- Antigravity 钩子输入中的 `transcriptPath` 给出对话记录路径。
- codex-hub 读取对话记录，压缩为交接摘要（目标、已做决定、改动文件、未完成事项），作为 `codex_run` 的首条提示。

优先级低。实施前需确认对话记录格式是否稳定，以及其中是否含有不应交给 Codex 的内容。

#### （4）通过 app-server 对接 Codex

官方做法：所有调用经 `codex app-server`（JSON-RPC：`thread/start`、`turn/start`、`review/start` 等），每个工作区由一个常驻中转进程（broker）复用连接。

codex-hub 可获得的收益：

- 不再读取 `~/.codex` 下的内部 SQLite 与 rollout 文件，降低 Codex 升级改动存储格式带来的破坏风险。
- 获得 `turn/interrupt` 与 `turn/steer`（运行中中断、追加指令），第 5.1 节规则 8 中"改方向先 `codex_cancel` 再 `codex_resume`"可以放宽。
- 内置审查可直接走 `review/start`。

需要避开的问题（来自官方仓库的公开 issue）：

- broker 进程不随会话退出、跨工作区残留、Windows 上进程树堆积：[#416](https://github.com/openai/codex-plugin-cc/issues/416)、[#487](https://github.com/openai/codex-plugin-cc/issues/487)、[#782](https://github.com/openai/codex-plugin-cc/issues/782)、[#791](https://github.com/openai/codex-plugin-cc/issues/791)。
- 会话结束时按记录的 PID 结束进程，不校验该 PID 是否仍属于 broker，存在 PID 复用误杀风险：[#743](https://github.com/openai/codex-plugin-cc/issues/743)。
- broker 每次只服务一个回合，并发任务各自启动 app-server：[#848](https://github.com/openai/codex-plugin-cc/issues/848)。

若引入 app-server：

- 一个 MCP 服务进程至多持有一个 app-server 子进程，随 MCP 进程退出；不做跨进程常驻的 broker。
- 结束进程前校验 PID 与启动时间（与第 4.1 节 `codex_cancel` 的要求相同）。
- 本机 `codex --help` 中 `app-server` 仍标注 `[experimental]`。迁移期间保留现有 `codex exec` 路径作为回退。

#### （5）续跑前提示可续跑会话

官方做法：`/codex:rescue` 启动前查询本 Claude 会话中可续跑的 Codex 线程。用户的话属于"继续""深挖""应用第一条修复"这类跟进时，默认续跑原线程，否则新开。

codex-hub 落地：`codex_list` 按 `agyConversationId` 返回本对话最近一个可续跑的会话；SKILL.md 写明"跟进之前的 Codex 工作时，优先 `codex_resume` 原会话"。

#### 不照搬的部分

| 官方做法 | 不照搬的原因 |
|---|---|
| 审查、状态、转交命令设置 `disable-model-invocation: true`，只能由用户发起 | codex-hub 的工具保持模型可调用；官方仓库中也有用户对此提出异议（[#211](https://github.com/openai/codex-plugin-cc/issues/211)、[#601](https://github.com/openai/codex-plugin-cc/issues/601)） |
| 委派子代理的描述要求"不必等用户开口、主动使用"，且默认以可写模式运行 Codex | 本方案第 5.1 节规则 6 只允许主动发起只读审查、第二诊断，以及用户已批准计划中的任务 |
| 收尾闸门在审查失败、超时时阻断 | 见（2），改为放行并提示 |
| 每个工作区一个常驻 broker | 见（4） |

## 8. 已定决策

| 问题 | 决定 | 理由 |
|---|---|---|
| 写任务未声明写入范围 | 独占工作树（首版不提供 writeScope） | 与现有同步调用完全兼容 |
| 同一工作树并行写 | 首版不支持；第二个写任务使用 `worktree: true` | 同一工作树并行写时改动归属无法保证，且共享锁文件、构建产物与测试环境 |
| 后台任务超时上限 | 首版保持 1,200,000 ms | 先验证进程树清理、终态落盘与写锁释放稳定，再按需放宽 |
| 同时运行上限 | 全局 3 个执行槽，`starting`、`orphaned`、只读任务均计入 | 满额直接返回错误，不做隐藏排队 |
| `danger-full-access` | 全局独占写 | 可写磁盘任意位置，无法按工作树划分 |
| 子代理 | 默认关闭，真机通过第 7.3 节检查后再开 | 规避工具名白名单挂起、worktree 自动清理丢改动等未验证问题 |
| hooks | 延后到第二阶段 | 见第 7.1 节 |
| 跨进程持续运行 | 承诺跨多次工具调用；不承诺 MCP 服务进程退出后继续 | 孤儿任务保留写锁，经 `codex_cancel` 结束 |

## 9. 不纳入本方案

- **命令行唤醒哨兵**（`run_command` 挂起 `codex-ctl wait`，等待宿主完成通知）：Antigravity 后台命令通知存在多起公开问题报告（通知丢失、子进程等待 stdin 导致对话冻结、通知插入正在输出的回复引发重复），失败时不报错、对话静默停止。
- **MCP Tasks**：2025-11-25 版规范中为实验特性，2026-07-28 版改为扩展且与旧版不兼容；未查到 Antigravity 支持情况。

## 10. 测试

离线测试（`tests/verify.mjs`）新增：

**工具行为**

- `waitSeconds: 0` 立即返回；不传时行为与现有同步调用一致。
- 任务在 `codex_run` 返回后、首次 `codex_wait` 前结束，结果仍能被 `codex_wait` 取回，且可重复读取。
- `codex_wait` 的 `any` / `all` 模式、`waitSeconds: 0` 查询、超时返回；未知 `jobId` 只影响对应条目。
- `codex_wait` 被客户端取消后，后台任务继续运行。
- `codex_list` 返回非终态任务及其 `jobId`。

**准入与并发**

- 两个 MCP 进程同时对同一工作树发起写任务，只有一个通过准入。
- 同步调用与异步调用竞争同一工作树时，同步调用同样被拒绝或拒绝对方。
- 第 4 个任务返回 `ERR_SLOTS_FULL`；`starting`、`orphaned`、只读任务计入执行槽。
- 写任务与只读任务可并行；`worktree: true` 写任务不占用当前工作树写锁。
- `danger-full-access` 任务运行期间，任何写任务被拒绝。
- 有非终态任务的会话，`codex_archive` / `codex_delete` 返回 `ERR_SESSION_HAS_ACTIVE_JOB`。

**生命周期**

- 新启动的 MCP 进程不修改 owner 仍存活的任务。
- owner 退出且子进程存活时置为 `orphaned` 并保留写锁；子进程退出后置为 `lost` 并释放。
- `codex_cancel` 校验 PID 与启动时间后终止进程树，可取消其他进程启动的任务；PID 已被复用时拒绝终止。
- Windows 改名重试路径。

**改动归属**

- Codex 通过 shell 命令产生的改动进入 `unattributedChanges`，不进入 `filesChanged`。
- 任务运行期间外部写入的文件进入 `unattributedChanges`。
- CLI 不输出文件改动事件时，`attribution` 为 `"snapshot"`。

真机验收（遵循 `rules/AGENTS.md` 第 5 条）：

- 在 Antigravity 中按第 6 节示例派发写任务、只读任务与 worktree 任务，确认主对话能在同一轮内全部收口。
- 关闭对话后重开，通过 `codex_list` 找回未结束任务。
- 侧栏正确显示运行中、孤儿任务与未归属变化，取消入口可用。

## 11. 参考

- Antigravity Custom subagents：https://antigravity.google/docs/subagents
- Antigravity Plugins：https://antigravity.google/docs/plugins
- Antigravity Hooks：https://antigravity.google/docs/hooks
- Codex 沙箱：https://developers.openai.com/codex/concepts/sandboxing
- Codex exec 事件定义：https://github.com/openai/codex/blob/main/codex-rs/exec/src/exec_events.rs
- MCP 2025-11-25 Tasks：https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks
- 同类实现参考：liizhuoo/codex-antigravity-plugin（`codex_wait` any/all）、Eureka-THU/codex-bridge（等待后转后台）、DWJ0905/codex-bridge（`SessionStart` 注入会话 ID）
- openai/codex-plugin-cc（v1.0.6，2026-12-07 查看）：https://github.com/openai/codex-plugin-cc ，重点文件 `plugins/codex/scripts/stop-review-gate-hook.mjs`、`plugins/codex/scripts/lib/codex.mjs`、`plugins/codex/schemas/review-output.schema.json`
- 联合评审：Antigravity 与 Codex，2026-12-07

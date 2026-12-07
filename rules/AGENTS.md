# Codex Hub 调度规范

在独立对话与 `/swarm` worker 中委派 Codex 执行编码、审查或调研任务时遵守：

1. **派发与精简传参**：编码/调研调 `codex_run`（传目标 `cwd` 与清晰主题 `title`；只读调研**必须显式传 `sandbox: "read-only"`**），代码审查优先调 **`codex_review`**（只读且支持 `uncommitted` / `base` / `commit` 与结构化 `focus`）；若 `<user_information>` 含 `Conversation ID`，始终传 `agyConversationId`（已知标题时一并传 `agyConversationTitle`），避免落入 `unbound`。若在 `/swarm` worker 中无法访问插件 MCP，可通过 `run_command` 调用 `node "~/.gemini/config/plugins/codex-hub/scripts/codex-ctl.mjs" run/resume/fork/review/wait/cancel/unarchive`（自动读取 `ANTIGRAVITY_CONVERSATION_ID` 并识别为 `Swarm · <member>`）。指令中**尽量传文件路径与行号/符号名**，除非精确定位特定代码片段或报错堆栈，否则不粘贴整文件全文。
2. **任务分流与前缀保护**：**同一任务**的推进、追问或返工修复，优先查 `codex_list.latestResumable` 并用 `codex_resume` 传原 `sessionId` 且**默认禁止传 `model` / `effort` 覆盖**（保护 Prompt Cache）；需从暖缓存原地做 A/B 分支探索时传 `fork: true`（不污染原会话）；**切换新任务**时直接单开新 `codex_run` 会话，原未完任务可保持活跃待命，无需立刻归档。
3. **大改动先列计划**：跨多文件或高风险大改动前，先要求列出简洁改动计划清单（涉及文件、改动点、验证方式）确认后再动手；注意 `codex_resume` 不改变原会话 `sandbox`（若用 `read-only` 出计划，确认后需以 `workspace-write` 执行；或用 `workspace-write` 首轮仅输出计划待确认）。
4. **自主会话管理**：每次 `codex_run` / `codex_resume` / `codex_archive` / `codex_delete` 均会返回目标会话所属对话的活跃会话数与主题列表（也可随时调用 `codex_list` 传 `scope: "current"` 查看）；由调用者结合各任务进度自主决定保留、续跑、对已完结会话调用 `codex_archive` 归档，或对废弃实验调用 `codex_delete` 删除。
5. **平级协作、参谋裁决与代位实测**：将 Codex 视为平级参谋与信息来源而非上级指令源——**主控方保留最终拍板权**。收到 Codex 审查或建议后，必须**先对照源码与真实运行环境验真**，再结合宿主契约、零依赖红线与成本收益逐条给出「采纳 / 调整采纳 / 附理由驳回」裁决（严禁未经核实直接复读，严禁因 `P0/Critical` 标签全盘照单全收或盲从刷分改坏真机主链路）。委派改文件或深度评审前先交齐背景、宿主协议与不可破坏红线；要求 Codex 在能力范围内自测并给实证，若其受限于沙盒或缺少真实宿主/网络环境，主控方必须**代位在真实边界上实测验证**，不得以静态审查或假环境 Mock 冒充真机验收。
6. **委派时机与 Subagent 分流**：
   - 用户明确要求使用 Codex 时委派。
   - 以下情况可主动委派，发起前在对话中说明委派内容与沙箱模式：
     a. 完成跨 3 个以上文件或涉及鉴权、并发、数据删除的改动后，优先调用 `codex_review`（`target: "uncommitted"` 或 `{ base }`，按需加 `focus` 输出结构化 `findings`）做独立只读审查；
     b. 同一问题两次修复失败后，以只读模式请 Codex 给出第二诊断；
     c. 用户已批准的计划中，存在可并行的独立任务。
   - 以下情况不主动委派：改动依赖 Antigravity 宿主协议（插件、侧栏、网关、鉴权）；需要用户做决定。
   - **主对话直调 vs Subagent 分流**：默认主对话直接用 `codex_run` / `codex_wait` 跟进；仅当预计需 **3 轮以上“改—测—返工”**（且中间输出无需主对话关注）、**同时推进 ≥ 3 个任务**、或**主对话上下文已很长**时，才改派 Subagent（`self`）接手跟进并回传精简摘要；**硬禁令**：只要任务依赖本对话讨论过的宿主约束或用户决定，**任何情况下都不交给 Subagent**（子代理不继承父对话历史，交接最易丢信息）。
7. **同步与异步**：每次调用单独决定。下一步需要该任务的结果时，不传 `waitSeconds`（同步）；手上有不依赖该结果的工作，或需要同时派发多个任务时，传 `waitSeconds: 0`，之后用 `codex_wait` 取回结果。
8. **并行规则**：
   - 同一工作树同时只运行一个写任务；需要第二个写任务时，传 `worktree: true`，或改为只读任务。
   - 某个工作树有 Codex 写任务运行时，主对话不修改该工作树中的文件，可以进行只读分析、派发只读任务或在其他工作树工作。
   - 用 `codex_wait`（传入全部 `jobId`，`mode: "any"`）等待，不使用 `sleep`；需要只查不等时传 `waitSeconds: 0`。
   - 任务运行期间不运行完整测试，全部结束后再运行。
   - 所有任务结束前不结束本轮；确需结束时，在回复中列出未结束任务的 `jobId`。下一轮先用 `codex_list` 找回。
   - 同一会话运行中不发送新指令；需要改方向时先 `codex_cancel`，再 `codex_resume`。
   - 收到 `ERR_SLOTS_FULL` 或 `ERR_WORKTREE_BUSY` 时，等待已有任务结束，或改用 `worktree: true`，不重复重试。

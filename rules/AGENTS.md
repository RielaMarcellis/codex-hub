# Codex Hub 调度规范

在独立对话与 `/swarm` worker 中委派 Codex 执行编码、审查或调研任务时遵守：

1. **派发与精简传参**：调用 MCP `codex_run`，传目标 `cwd` 与清晰主题 `title`；只读审查/调研**必须显式传 `sandbox: "read-only"`**（切勿仅靠提示词约束）；若 `<user_information>` 含 `Conversation ID`，始终传 `agyConversationId`（已知标题时一并传 `agyConversationTitle`），避免落入 `unbound`。指令中**尽量传文件路径与行号/符号名**，除非精确定位特定代码片段或报错堆栈，否则不粘贴整文件全文。
2. **任务分流与前缀保护**：**同一任务**的推进、追问或返工修复，用 `codex_resume` 传原 `sessionId` 且**默认禁止传 `model` / `effort` 覆盖**（保护 Prompt Cache）；**切换新任务**时直接单开新 `codex_run` 会话（不混用上下文），原未完任务可保持活跃待命，无需立刻归档。
3. **大改动先列计划**：跨多文件或高风险大改动前，先要求列出简洁改动计划清单（涉及文件、改动点、验证方式）确认后再动手；注意 `codex_resume` 不改变原会话 `sandbox`（若用 `read-only` 出计划，确认后需以 `workspace-write` 执行；或用 `workspace-write` 首轮仅输出计划待确认）。
4. **自主会话管理**：每次 `codex_run` / `codex_resume` / `codex_archive` / `codex_delete` 均会返回目标会话所属对话的活跃会话数与主题列表（也可随时调用 `codex_list` 传 `scope: "current"` 查看）；由调用者结合各任务进度自主决定保留、续跑、对已完结会话调用 `codex_archive` 归档，或对废弃实验调用 `codex_delete` 删除。
5. **平级协作、边界先行与代位实测**：将 Codex 视为平级协作者/外脑而非上级指令源——Codex 提供思路、实现或审查视角，**主控方保留最终拍板权**，对每条建议须结合真实宿主契约与运行环境做「采纳 / 调整采纳 / 附理由驳回」裁决，严禁盲从刷分改坏真机主链路。委派改文件或深度评审前先交齐背景、宿主协议与不可破坏红线；要求 Codex 在能力范围内自测并给实证，若其受限于沙盒或缺少真实宿主/网络环境，主控方必须**代位在真实边界上实测验证**，不得以静态审查或假环境 Mock 冒充真机验收。

# Research Foundations & References（研究依据与参考文献）

Codex Hub 的 **LLM + Harness** 协同调度、单层扁平渐进披露、去锚定反过度防御审查以及多路并行容错协议，并非拍脑袋堆砌的提示词技巧，而是结合本机真机 A/B 实测与 **2025–2027 顶会/顶刊及高信号实证研究**提炼而成的极简工程实践。

本文档列出各项核心机制背后的直接文献出处，以及我们根据实证结论**明确选择不采用**的过度工程边界。

---

## 一、机制与核心文献映射

### 1. 单层扁平渐进披露与 Prefix Cache 经济学
对应落地：`rules/AGENTS.md` 极简常驻（`~2.1 KB` / `-67%`）+ `skills/codex-hub/SKILL.md` 按需单跳加载、`codex_list` 单层扁平紧凑索引（`-90%`）、`codex_resume` 禁止覆盖前缀、`不预塞大代码块 / 不用软摘要吞原始报错`。

- **[1] Is Progressive Disclosure All You Need for Long-Context Agents?**  
  Yifeng He, Jicheng Wang, Yinzhe Zhao, Hao Chen — *REALM Workshop @ ACL 2026*  
  https://arxiv.org/abs/2607.17598  
  *核心依据*：单层扁平渐进披露显著压低上下文膨胀并延缓退化，而二层及以上多层嵌套菜单从未带来收益、反而因碎片化拉低准确率。

- **[2] Context Has a Price: Adding and Removing Context for LLM Coding Agents under Prefix Caching**  
  Zerui Yang, Miaomiao Dong, Quan Xue et al. (Huawei 2012 Labs) — *arXiv (Nov 2026)*  
  https://arxiv.org/abs/2611.22238  
  *核心依据*：20,000+ 次 SWE-bench 实测表明，在 0.1× Prefix Cache 折扣下，事前塞入检索代码包反而推高总费用 `33%–42%`，中途裁剪旧历史破坏前缀缓存更导致总费用暴增 `38%–116%`。

- **[3] The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization for Agent Context Management**  
  Tobias Lindenbauer, Igor Slinko, Ludwig Felder, Egor Bogomolov, Yaroslav Zharov (JetBrains Research & TUM) — *NeurIPS 2025 DL4C Workshop*  
  https://arxiv.org/abs/2508.21433  
  *核心依据*：工具输出占单轮 Token ~84%；复杂 LLM 历史摘要会抹平尖锐报错导致 ~15% 轨迹拉长，远不如保留原始报错信号与简洁结构化遮蔽。

- **[4] ReFold: Training-Free Reversible Inter-Turn Context Folding for Long-Horizon Agents**  
  Yupeng Su, Jiayi Tian, Zheng Zhang, Souvik Kundu (UCSB & Intel) — *arXiv (Oct 2026)*  
  https://arxiv.org/abs/2610.07863  
  *核心依据*：用轻量存根与可逆折叠替代不可逆压缩，兼顾前缀缓存命中率与低 Token 开销。

- **[5] MCP-Zero: Active Tool Discovery for Autonomous LLM Agents**  
  Xiang Fei, Xiawu Zheng, Hao Feng (XMU & USTC) — *arXiv (Jun 2025)*  
  https://arxiv.org/abs/2506.01056  
  *核心依据*：按需主动发现工具与状态视图可削减高达 98% 的无关 Schema/元数据上下文占用。

- **[6] Context Engineering for AI Agents: Lessons from Building Manus**  
  Yichao "Peak" Ji (Manus) — *Engineering Report (Jul 2025)*  
  https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus  
  *核心依据*：生产 Agent 输入输出比高达 100:1，保持静态系统前缀与稳定工具 Schema、用文件系统承载大产物是保全 KV-Cache 的关键。

---

### 2. 跨家族异构审查、去锚定、反向盲推与反“安全表演”
对应落地：Antigravity (Gemini) ↔ Codex (OpenAI) 异构互审、`Narrative-Blind` 屏蔽 PR 辩解语与主控猜测、3 行信任边界 + `Explicit Non-Goals` + `Top-3~5` 上限（`findings: []` 为合格好结果）、`反过度防御三问`、源码行号与 `Sink Reachability` 确定性验真。

- **[7] Preference Leakage: A Contamination Problem in LLM-as-a-judge**  
  Dawei Li, Renliang Sun, Yue Huang et al. — *ICLR 2026*  
  https://arxiv.org/abs/2502.01534  
  *核心依据*：同模型或同家族裁判会因隐蔽风格线索产生系统性偏袒，跨家族异构互审是最有效的结构性隔离。

- **[8] Debate or Vote: Which Yields Better Decisions in Multi-Agent Large Language Models?**  
  Hyeong Kyu Choi, Xiaojin Zhu, Sharon Li — *NeurIPS 2025 (Spotlight)*  
  https://arxiv.org/abs/2508.17536  
  *核心依据*：无不对称新证据的多轮同质辩论构成鞅过程（martingale），只会原地随机游走；仅当注入新实证时才值得进入下一轮。

- **[9] When and Why Does Multi-Agent Debate Fail and Does It Really Underperform?**  
  Yongqiang Chen, Gang Niu, James Cheng, Bo Han, Masashi Sugiyama — *ICML 2026*  
  https://arxiv.org/abs/2510.20963  
  *核心依据*：竞争式辩论易退化为修辞博弈，求同式辩论易过早妥协；非零和诚实信息暴露协议（`ColMAD`）显著优于两者。

- **[10] Anchoring Bias in LLM-as-a-Judge Systems: Prior Scores Compromise Evaluation Independence**  
  Ante Lojić Kapetanović, Kemal Altwlkany, Andro Merćep, Tomislav Đuričić, Emanuel Lacić — *CIKM 2026*  
  https://arxiv.org/abs/2608.25869  
  *核心依据*：跨 185,271 次评测显示，先前评分/猜测元数据直接阻断 48% 应发生的纠错，并翻转 10.18% 正确判断。

- **[11] When AI Agrees Too Much: Manipulating Automated Code Review via Bias Injection**  
  Georgios Alexopoulos, Nikolaos Alexopoulos, Diomidis Spinellis, Dimitris Mitropoulos — *ICSE 2027*  
  https://arxiv.org/abs/2603.18740  
  *核心依据*：自然语气的 PR 描述与安抚性注释在真实自动代码审查工具上可造成 97%（32/33）CVE 绕过，审查必须坚持 Code-First & Narrative-Blind。

- **[12] Sycophancy Suppression Can Impair Rational Updating: Anti-Sycophancy Should Preserve the Ability to Update**  
  Huanhuan Ma, Henry Peng Zou, Cheng-Ze Li et al. — *arXiv (Aug 2026)*  
  https://arxiv.org/abs/2608.26511  
  *核心依据*：无据屈服与理性纠错共享表征机制，反谄媚必须是**证据门控**的选择性更新，而非盲目硬顶。

- **[13] Independent Patch Verification for Coding Agents with a Bidirectional Reconstruct-and-Verify Framework (RETRACE)**  
  Chenglin Li, Yisen Xu, Zehao Wang, Shin Hwei Tan, Tse-Hsun Chen (SUSTech & Concordia) — *arXiv (Aug 2026)*  
  https://arxiv.org/abs/2608.08950  
  *核心依据*：屏蔽原需求仅凭 `git diff` 反向倒推补丁行为再对账，可在免执行下稳定拦截需求偏移与夹带改动。

- **[14] Correct Verdicts, Flawed Reasoning: Structured Auditing of LLM-based Vulnerability Reasoning (SRR / VERA)**  
  Boyue Caroline Hu, Kaivalya Ahir, Ronghao Ni, Limin Jia — *arXiv (Oct 2026)*  
  https://arxiv.org/abs/2610.06366  
  *核心依据*：即便漏洞结论正确仍有约 60% 存在幻觉推理链，必须做源码级结构化路径核验。

- **[15] PoC-Gym: Towards More Reliable LLM-Assisted Proof-of-Concept Exploit Generation**  
  Derin Gezgin, Amartya Das, Shinhae Kim et al. — *LLM4SE 2026*  
  https://arxiv.org/abs/2602.04165  
  *核心依据*：通过运行时校验的 LLM 复现样本中仍有 44% 未命中真实脆弱点，代位实测必须核验目标 `file:line` 可达性。

---

### 3. Token-ROI 路由、早停、硬核数学与算子优化
对应落地：强串行/小活单 Agent 直做、区分缺推理 vs 缺观测（先建暴力 oracle / 参考实现与基线）、受阻单向整段交接、双阈值早停与有裁判 Best-of-2 竞赛。

- **[16] Towards a Science of Scaling Agent Systems**  
  Yubin Kim, Ken Gu, Chanwoo Park et al. (Google Research, DeepMind & MIT) — *arXiv (Dec 2025 / 2026)*  
  https://arxiv.org/abs/2512.08296  
  *核心依据*：260 组受控实验表明，多 Agent 在可并行任务上最高 `+80.8%`，强串行任务上却暴跌 `-70.0%`；中心化校验可将错误放大率从 `17.2×` 压低至 `4.4×`。

- **[17] A Unified Approach to Routing and Cascading for LLMs**  
  Jasper Dekoninck, Maximilian Baader, Martin Vechev (ETH Zurich) — *ICML 2025*  
  https://arxiv.org/abs/2410.10347  
  *核心依据*：统一事前路由与基于硬质量估计器的级联升级（Cascade Routing），扩展质量–成本前沿最高 ~14%。

- **[18] Conformal Thinking: Risk Control for Reasoning on a Compute Budget**  
  Xi Wang, Anushri Suresh, Alvin Zhang et al. (JHU & Apple) — *ICML 2026*  
  https://arxiv.org/abs/2602.03814  
  *核心依据*：双阈值早停（达标止过思、停滞早止损）在控制错误率上界的同时最高节省 52% 推理 Token。

- **[19] TACIT-Switch: Cost-Aware Model Escalation for LLM Agents from Censored Supervision**  
  Ji'an Lei, Jian Huang — *arXiv (Aug 2026)*  
  https://arxiv.org/abs/2608.27911  
  *核心依据*：基于累积轨迹风险执行一次干净的单向整段交接（one-way handoff），避免多模型来回踢皮球。

- **[20] s1: Simple test-time scaling**  
  Niklas Muennighoff, Zitong Yang, Weijia Shi et al. (Stanford / UW / AI2) — *arXiv (Jan 2025)*  
  https://arxiv.org/abs/2501.19393  
  *核心依据*：困难数学推理上合理分配测试时算力预算可带来显著质变。

- **[21] KernelBench: Can LLMs Write Efficient GPU Kernels?**  
  Anne Ouyang, Simon Guo, Simran Arora et al. (Stanford) — *arXiv (Feb 2025)*  
  https://arxiv.org/abs/2502.10517  
  *核心依据*：LLM 生成底层算子易现精度偏差或伪加速，必须以参考实现正确性与目标硬件实测速比为唯一准绳。

- **[22] CodeMonkeys: Scaling Test-Time Compute for Software Engineering**  
  Ryan Ehrlich, Bradley Brown, Jordan Juravsky et al. (Stanford) — *arXiv (Jan 2025)*  
  https://arxiv.org/abs/2501.14723  
  *核心依据*：异构模型并行采样 + 真实测试执行引导择优，可显著超越单一模型上限。

---

### 4. 多路并行拆解、执行门禁合入与故障隔离回滚
对应落地：冻结接口蓝图 + 隔离公共枢纽文件、独立 `worktree` + 串行 `git merge` 回归门禁、规划前置可执行断言与验收收据、`git` + `fork` 双检查点回滚、连续同错指纹 `codex_cancel` 熔断、产物血缘精准隔离。

- **[23] When Parallelism Pays Off: Cohesion-Aware Task Partitioning for Multi-Agent Coding (Co-Coder)**  
  Xu Yang, Lunyiu Nie, Ethan Chandra et al. (UT Austin & Oxford) — *NeurIPS 2026*  
  https://arxiv.org/abs/2606.00953  
  *核心依据*：冻结文件级接口蓝图并显式隔离结构枢纽文件、按高内聚社区切分并行任务，比按文件并行与同类多 Agent 方案通过率 `+14.0%`、提速 `2.10×`、降本 `35%`。

- **[24] Effective Strategies for Asynchronous Software Engineering Agents (CAID)**  
  Jiayi Geng, Graham Neubig (CMU) — *COLM 2026*  
  https://arxiv.org/abs/2603.21489  
  *核心依据*：中心化依赖 DAG + 独立 `git worktree` 异步执行 + 串行 `git merge` 测试门禁，在长程工程基准上大幅领先单 Agent。

- **[25] Multi-agent Collaboration with State Management (STORM)**  
  Mengyang Liu, Taozhi Chen, Zhenhua Xu et al. (SJTU / PKU 等) — *arXiv (May 2026)*  
  https://arxiv.org/abs/2605.20563  
  *核心依据*：跟踪共享接口与基线漂移、上游变更及时通知下游重基线，可将并行冲突消灭在合并之前。

- **[26] Verification-Aware Planning for Multi-Agent Systems (VeriMAP)**  
  Tianyang Xu, Dan Zhang, Kushan Mitra, Estevam Hruschka (Purdue & Megagon) — *EACL 2026*  
  https://arxiv.org/abs/2510.17109  
  *核心依据*：规划阶段为子任务前置结构化 I/O 边界与可执行验收断言，以确定性门禁取代口头汇报。

- **[27] Why Do Multi-Agent LLM Systems Fail? (MAST)**  
  Mert Cemri, Melissa Z. Pan, Shuyi Yang et al. (UC Berkeley) — *arXiv (Mar 2025)*  
  https://arxiv.org/abs/2503.13657  
  *核心依据*：1,600+ 轨迹实证显示，规格不清、目标错位与**任务验收失效**是多 Agent 失败的三大主因。

- **[28] AgentRewind: Recoverable Execution for Long-Horizon LLM Agents**  
  Yu Zhuang, Kefei Chen, Yitong Duan et al. (UCAS / 清华 IIIS / 中科院) — *arXiv (Aug 2026)*  
  https://arxiv.org/abs/2608.14380  
  *核心依据*：同步回退代码状态与会话上下文、并仅携带精炼失败教训分叉重试，可将长程成功率大幅拉升（`+25.6 pp`）。

- **[29] DoVer: Intervention-Driven Auto Debugging for LLM Multi-Agent Systems**  
  Ming Ma, Jue Zhang, Fangkai Yang et al. (Microsoft Research) — *ICLR 2026*  
  https://arxiv.org/abs/2512.06749  
  *核心依据*：通过定向单点因果干预（如热缓存 `fork` 修正假设）验证故障归因并直接恢复失败轨迹。

- **[30] Airlock: Bounding the Multi-Agent Blast Radius via Selective Online Containment**  
  Zhonghao Zhan, Javad Forough, Yefan Zhang et al. (Imperial & Oxford) — *arXiv (Nov 2026)*  
  https://arxiv.org/abs/2611.06727  
  *核心依据*：按产物消费血缘精准隔离故障分支，避免一处失败全盘回滚健康并行工作。

- **[31] When Agents Do Not Stop: Uncovering Infinite Agentic Loops in LLM Agents (IAL-Scan)**  
  Xinyi Hou, Shenao Wang, Yanjie Zhao, Haoyu Wang (HUST) — *arXiv (Jul 2026)*  
  https://arxiv.org/abs/2607.01641  
  *核心依据*：无界反馈环是生产死循环主因，必须对“执行→审查→返工”环路绑定最大轮次与错误指纹熔断。

- **[32] TestGRAD: Evolving Test Suites via Failure Pattern Momentum for SWE-Agent Ensemble**  
  Pengfei He, Jiayuan Zhou, Shaowei Wang, Ruiqi Pan — *arXiv (Oct 2026)*  
  https://arxiv.org/abs/2610.10242  
  *核心依据*：编写能区分候选补丁差异的差分回归测试，并以结构化失败签名压缩报错历史。

- **[33] LLM-Based Multi-Agent Blackboard System for Information Discovery in Data Science**  
  Alireza Salemi, Mihir Parmar, Palash Goyal et al. (UMass & Google Cloud) — *NeurIPS 2026*  
  https://arxiv.org/abs/2510.01285  
  *核心依据*：公共黑板仅交换紧凑契约与产物指针、隔离各 worker 内部探索轨迹，避免主控上下文爆炸。

- **[34] KVFlow (NeurIPS 2025) & Autellix (NSDI 2026)**  
  Zaifeng Pan et al., [arXiv:2507.07400](https://arxiv.org/abs/2507.07400) · Michael Luo et al., [arXiv:2502.13965](https://arxiv.org/abs/2502.13965)  
  *核心依据*：工作流编排应避免长写任务队头阻塞关键路径短审，并保持同任务会话前缀的粘滞复用。

---

## 二、我们明确「不采用」的重型方案（守住单机零依赖边界）

根据上述实证研究与单机桌面插件的真实定位，我们**刻意拒绝**以下负 ROI 过度工程：

1. **不做会话中途自动 LLM 摘要压缩器**：[2][3] 已实证在 0.1× 前缀缓存下反而推高费用 `38%–116%` 且导致轨迹拉长 `15%`。
2. **不做多层嵌套渐进菜单与动态增删 MCP 工具集**：[1][6] 已实证二层以上渐进披露降准、动态抖动工具定义击穿 KV-Cache。
3. **不做无新实证的多轮投票辩论委员会**：[8][16] 证明同质多轮空辩接近随机游走，不如单轮异构盲审 + 主控中心化实测拍板。
4. **不搬离线超网/RL 路由训练与重型本地图引擎**（如 MaAS [arXiv:2502.04180](https://arxiv.org/abs/2502.04180)、AgentConductor RL [arXiv:2602.17100](https://arxiv.org/abs/2602.17100)、Strata [arXiv:2508.18572](https://arxiv.org/abs/2508.18572)、Rover 全仓 CPG [arXiv:2605.17279](https://arxiv.org/abs/2605.17279)）：对本地单用户零依赖插件属于过度设计，仅吸收其轻量调度原则。

---

## 三、灵感致谢

- 主动分工、去锚定提问与只读边界整理等实践思路亦借鉴自社区开源项目 [`nagi-studio/skills` (`rookie/team`)](https://github.com/nagi-studio/skills/tree/main/skills/rookie/team)。

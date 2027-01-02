# 混合 Swarm 工作流桥接设计（`packages/serve/src/swarm/` × `workflow-*`）

> English version: [2026-12-31-hybrid-swarm-workflow-bridge.md](./2026-12-31-hybrid-swarm-workflow-bridge.md)

## 1. 背景与范围

Daemon 优先的 Swarm 编排器（`packages/serve/src/swarm/`，合入于 #22615）围绕共享消息板与计划文档协调多个常驻协作成员。常驻成员适合探索性、强耦合的多文件编码任务；但对于可枚举的 N 项批处理任务（全仓文件审计、批量修复测试、多产物巡检），若交由常驻成员执行，长对话历史会带来 `O(N * T^2)` 的 token 开销膨胀。

与此同时，`packages/core/src/agents/runtime/workflow-*` 已具备动态工作流能力（`WorkflowOrchestrator`、`WorkflowSandbox`、`WorkflowBudgetImpl`、`WorkflowJournal`）。本设计对应 #23370 的 **Wave 3 — PR 3a**：通过 daemon 侧的类型化适配器，将 `packages/serve` 中的 Swarm 协调器桥接到动态工作流运行时。

## 2. 架构约束

1. **对 `packages/harness/` 零侵入** —— 不修改 harness 内部实现与 CLI 基准路径。
2. **`packages/core/src/agents/runtime/` 不引入 Swarm 状态** —— 核心 workflow 模块保持对 Swarm 透明；输入清单校验、团队预算账本持久化以及取消传播全部收敛在 `packages/serve/src/swarm/swarm-workflow-bridge.ts` 与 `SwarmOrchestrator` 中。
3. **仅向协调器暴露** —— `swarm_workflow` 仅注册在协调器会话的第一方 MCP 工具集中（`SwarmMcpServer.listTools('coordinator')`）。普通成员看不到该工具，直接调用会被拒绝。
4. **工作区隔离** —— 默认无头工作流执行通过 `runWithWorkspaceRuntimeStorage` 与 `readSettingsSnapshot` 读取目标工作区配置，不污染 daemon 进程的 `process.env`，并在 `finally` 中回收临时 `Config`。

## 3. 设计方案

### 3.1 协调器 MCP 工具（`swarm_workflow`）

在 `SwarmMcpServer` 中为协调器新增第 6 个工具 `swarm_workflow`，入参包括：

- `items`：非空可枚举输入清单 `Array<{ id: string; payload?: unknown }>`（1..1000 项，ID 必须唯一、非空且不含控制字符或原型链保留键）。
- `script`：工作流 JavaScript 脚本，先经 `workflowPreLaunchGate(script)` 预检，再在 `WorkflowOrchestrator` 沙箱中执行，接收 `args = { swarmId, items, itemIds, extra? }`。
- `args`（可选）：透传为 `args.extra` 的附加参数对象。
- `max_tokens`（可选）：单次运行输出 token 上限，进一步受 Swarm 团队剩余预算约束。
- `max_wall_clock_ms`（可选）：单次运行墙钟超时上限。
- `title`（可选）：记录到 Swarm 用量账本中的运行标题。

### 3.2 强制两阶段输入 ID 集合等价校验

仅做数组长度校验无法发现“静默丢弃分片 B 同时重复执行分片 A（或伪造分片 Z）”的错误。`swarm-workflow-bridge.ts` 通过基于频次统计的集合差分（`missingIds`、`duplicateIds`、`unexpectedIds`）在两个强制边界执行校验：

1. **派发前校验（`pre_dispatch`）**：脚本中每次 `agent(prompt, opts)` 调用都必须通过 `opts.stepId` 或 `opts.label` 显式标明目标项 ID。在触发底层子代理调用前，包装层即拒绝缺失、未知或重复的 ID，并抛出运行级 `SwarmWorkflowVerificationError`（`__wfRunFailure: true`），确保 `parallel()` 快速失败且不为无效分片消耗 token。脚本执行结束后，再执行 `verifyInputIdSetEquality(expectedIds, dispatchedIds)`，防止脚本静默跳过某些输入项或捕获派发异常后伪造结果。
2. **汇总后校验（`post_collection`）**：支持从 `[{ id, result }]`、`{ results: ... }` 或以项 ID 为键的对象解析返回值，并在接受结果前执行 `verifyInputIdSetEquality(expectedIds, collectedIds)`。任何缺失、重复或意外 ID 都会确定性失败。

### 3.3 统一团队预算与生命周期记账

- **持久化账本（`usage.json`）**：`SwarmStore` 在 Swarm 目录下与 `meta.json`、`roster.json`、`board.jsonl`、`plan.json` 并列持久化 `SwarmUsageLedger`（包含 `budgetTokens`、`totalOutputTokens`、`workflowOutputTokens`、`memberOutputTokens`、`memberTokensByName`、`workflowRuns`、`updatedAt`）。`SwarmLiveOrPersistedSnapshot` 返回 `usage`，并将 `usage.updatedAt` 纳入 ETag 计算。
- **激活预算配置**：`POST /session/:id/swarm/activate` 支持可选参数 `budgetTokens`（`null` 或不超过 `HARD_MAX_TOKENS_CEILING` 的正整数），非法值返回 `400 invalid_budget_tokens`。
- **统一用量汇总**：在常驻成员轮次结束及启动工作流前，尽力通过 `bridge.getSessionStatsStatus` 刷新常驻成员输出 token。每次工作流运行构造受 `min(teamRemaining, maxTokens)`（未设上限时回落至 `resolveMaxTokensPerWorkflow()`）约束的 `WorkflowBudgetImpl`，将实时 token 增量同步到活动 Swarm 的在途计数器以保证并发运行共享团队上限，将 `WorkflowJournal` 持久化至 `<swarmDir>/workflows/<runId>.jsonl`，并在 `finally` 中原子写入最终消耗与终态（`completed`、`failed`、`cancelled`、`budget_exceeded`），确保校验失败或取消时的实际消耗同样可追溯。
- **取消信号传播**：`ActiveSwarmSession` 通过 `workflowAborts` 跟踪全部在途工作流的 `AbortController`。调用 `stopSwarm()` 时立即中止所有在途工作流，向底层子代理传播取消信号并记录 `cancelled` 状态及已消耗 token。

## 4. 验收标准

- 协调器可通过 `swarm_workflow` 派发可枚举批次，按输入清单顺序获取经校验的逐项结果；普通成员无法调用该工具。
- 编排脚本在派发或结果汇总阶段丢弃、重复或伪造任意输入 ID 时，在接受结果前确定性失败。
- 工作流 token 消耗体现在 Swarm 团队用量中（`usage.json`、`SwarmSnapshotResponse` 与 `swarm(action: "status")`），与常驻成员共享团队预算上限，并在调用 `stopSwarm()` 时干净终止。

## 5. 后续工作

- **PR 3b**：热上下文分叉（`swarm(action: "add", fork)`）、`fork_reset` 以及受配置门控的协调器 KV 缓存预热。
- **PR 3c**：Swarm 停止后的异步离线 Dream 整合到 Git 团队记忆（隔离 worktree + `--ff-only` 合并）以及可选的薄层 `packages/qwen` `AppPlugin`。

# Swarm 热上下文分叉、`fork_reset` 与门控 KV 缓存预热

> English version: [2026-12-31-swarm-warm-fork-kv-warming.md](./2026-12-31-swarm-warm-fork-kv-warming.md)

## 1. 背景与范围

daemon-first Swarm 编排器（`packages/serve/src/swarm/`，经 #22615 合入）此前在添加 worker 时显式拒绝 `fork` 参数，缺少面向长轨迹 worker 的上下文重置动作，也没有在长时间 worker 执行期间维持已挂起（parked）Coordinator KV 缓存热度的机制。

本设计覆盖 #23370 的 **Wave 3 — PR 3b**：

1. **热上下文分叉（`swarm(action: "add", fork: "coordinator" | "<member>")`）**：通过 ACP 会话分支（`bridge.branchSession` 配合 `sourceType: "side_task"`）让新派生的 worker 继承共享前缀与热上下文。
2. **长轨迹重置（`swarm(action: "fork_reset", name, summary)`）**：将衰退或固化的 worker 轨迹清空并切入全新上下文，注入精简已验证摘要与活跃公告板指针，同时完整保留成员名册槽位、隔离 Git worktree 与 `board.jsonl` 审计历史。
3. **可选门控的 Coordinator KV 缓存预热**：当至少一名 worker 正在运行且已挂起的 Coordinator 上下文超过配置阈值时，按周期发起轻量化 KV 缓存保活；默认通过 `experimental.swarmKvCacheWarming` 关闭（需显式开启），并在唤醒、worker 结束或停止 Swarm 时立即取消且不泄漏定时器。

## 2. 架构约束

1. **零改动 `packages/harness/`** —— 不触碰 harness 内部实现与 CLI 基准路径。
2. **零改动 `packages/core/`、`packages/cli/` 与 `packages/acp-bridge/`** —— 全部三项能力均复用既有 ACP bridge 原语（`branchSession` 搭配 `sourceType: "side_task"`、`changeSessionCwd`、`setSessionWorktree`、`setSessionModel`、`setSessionConfigOption`、`getSessionContextUsageStatus`、`generateSessionBtw`）。
3. **KV 缓存预热默认关闭（显式门控）** —— 响应 #23370 的 triage 建议，KV 缓存预热默认参数（`240s` 间隔、`32K` token 阈值）统一受 `experimental.swarmKvCacheWarming.enabled`（默认 `false`）及可选激活参数 `kvCacheWarming` 控制，避免未经验证的默认调参自动生效。
4. **工作区配置隔离** —— `session-swarm.ts` 通过共享的 `readSettingsSnapshot` 辅助函数按工作区读取 `experimental.swarm` 与 `experimental.swarmKvCacheWarming`，不污染 daemon 全局 `process.env`。

## 3. 设计方案

### 3.1 热上下文分叉（`swarm(action: "add", fork)`）

- 移除 `SwarmMcpServer` 中对 `args['fork']` 的显式拒绝，并在 `SWARM_TOOL_DEF` 中暴露 `fork` 参数。
- 校验 `fork` 指向当前 Swarm 中已存在、未 `killed` 且具备活跃会话的成员（`coordinator` 或活跃 worker），并禁止与 `resume: true` 组合使用。
- 调用 `bridge.branchSession(forkFromSessionId, { name, sourceType: 'side_task', sourceId: forkFromSessionId, replayInheritedHistory: false })`。使用 `sourceType: 'side_task'` 可在源会话（尤其是正在回合中调用 `swarm(action: "add", fork: "coordinator")` 的 Coordinator）仍处于活跃回合时安全分支而不触发 `BranchWhilePromptActiveError`，在模型上下文中完整保留父前缀以复用缓存，同时在子会话 UI 回放中隐藏重复的父历史。
- 当指定 `workspace: "branch"` 时，先创建隔离 worktree，分支后通过 `ensureSessionInWorktree`（`changeSessionCwd`）与 `setSessionWorktree` 将分支会话定位至该 worktree，任一步骤失败均完整回滚会话与 worktree。
- 在名册记录与 `status` 输出中保留 `forkedFrom` 来源标记，并在初始任务提示中提醒 worker 复用已继承上下文、避免重复读取未变更文件。
- 工具权限边界继续由 `SwarmMcpServer.listTools(role)` 与角色校验保障；更细粒度的 fork profile 预设可在 #7625 落地后平滑对接。

### 3.2 长轨迹重置（`swarm(action: "fork_reset", name, summary)`）

- 在 `SWARM_TOOL_DEF` 中新增 `fork_reset` 动作，接收必填 worker `name` 与非空 `summary`。拒绝重置 `coordinator`（绑定宿主会话）、已 `killed` 成员、并发重复重置以及无权操作的同级成员（仅允许 Coordinator、worker 自重置或添加该 helper 的父 worker）。
- 切换前先采集旧会话用量，再通过 `resetSwarmWorkerSession` 在既有 worktree 目录中派生全新空上下文会话（校验 `worktreePath` 与 `worktreeBranch`，绝不新建或删除 worktree）。
- 向 `board.jsonl` 追加系统审计记录，并原子更新名册（切换 `sessionId`、递增 `resetCount`、推进 `lastDeliveredSeq`、清除过期 `forkedFrom`），同时保留 `name`、`role`、`addedBy`、worktree 路径/分支、模型配置与历史消息。
- 在 `handleBridgeEvent` 与 `retireUnwatchedMember` 中增加 `m.sessionId === sessionId` 校验，并在名册切换前中止旧会话的事件订阅，彻底避免旧会话关闭事件覆盖新会话状态。
- 通过 `buildForkResetPrompt` 为新会话注入精简已验证摘要及活跃公告板指针（当前 head、审计帖编号、Swarm 目标、分配给该成员的计划项、未解决的 `FAIL` 帖子以及近期 `FACT`/`PATCH_SUMMARY` 编号）。
- 退役旧会话时绝不删除 worktree；对于 worker 自重置（`callerName === member.name`），通过已 `unref` 的 `setImmediate`（并登记于 `retiringSessionIds` 供 `stopSwarm` 统一回收）延迟关闭旧会话，确保当前 MCP 工具调用响应顺利写回。

### 3.3 门控 Coordinator KV 缓存预热（`SwarmKvWarmingController`）

- 实现于 `packages/serve/src/swarm/swarm-kv-warming.ts` 并接入 `SwarmOrchestrator`。
- 配置来源于工作区设置 `experimental.swarmKvCacheWarming`（默认 `enabled: false`、`intervalMs: 240_000`、`minContextTokens: 32_000`）与 `POST /session/:id/swarm/activate` 可选覆盖参数 `kvCacheWarming`。
- 仅当 `enabled === true`、团队预算未触发硬上限、Coordinator 处于挂起状态（`waiting`、在线且非 `awaitingApproval`）且至少一名非 Coordinator worker 处于活跃 `working` 状态时，才启动单个 `unref` 定时器。
- 每次触发时通过 `getSessionContextUsageStatus` 读取 Coordinator 上下文 token 数（不可用时回退至 `getSessionStatsStatus`）；若低于 `minContextTokens`，则在本轮挂起期间停止继续探测，直至 Coordinator 下次唤醒并重新挂起。
- 超过阈值且仍满足条件时，调用 `bridge.generateSessionBtw(coordinatorSessionId, SWARM_KV_WARMING_PROMPT, signal)`，复用 `runForkedAgent` 缓存路径（`fullHistory: true`、`preserveTools: true`、`disableFunctionCalls: true`）刷新前缀缓存且不向 Coordinator 对话记录写入任何消息。
- 连续失败时采用指数退避（连续失败 3 次后停止直至下次挂起周期），并在 Coordinator 唤醒、所有 worker 空闲或 `stopSwarm()`/`dispose()` 时立即清除定时器并中止在途探测。

## 4. 验收标准

- `swarm(action: "add", fork: "coordinator")`（及 `fork: "<member>"`）可通过热分支会话派生正常工作中的成员，继承上下文并由 `SwarmBudgetTracker` 记录前缀缓存复用指标。
- `swarm(action: "fork_reset", name, summary)` 支持 Coordinator 触发与 worker 自重置，将活跃上下文切换为注入已验证摘要与公告板指针的新会话，同时保留 worktree、名册槽位与 `board.jsonl` 历史。
- Coordinator KV 缓存预热默认关闭，仅在显式开启、存在活跃 worker 且上下文达到阈值时运行，并在唤醒、worker 完成或停止 Swarm 时干净停止且无定时器泄漏。

## 5. 后续工作

- **PR 3c**：Swarm 停止后的异步离线 Dream 团队记忆整合（隔离 worktree 内执行并以 `--ff-only` 合入）及可选薄 `packages/qwen` `AppPlugin`。

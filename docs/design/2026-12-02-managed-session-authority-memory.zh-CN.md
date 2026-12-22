# Managed Session Authority 常驻内存优化

[English](2026-12-02-managed-session-authority-memory.md) | [简体中文](2026-12-02-managed-session-authority-memory.zh-CN.md)

## 问题背景

在 Hosted Harness 持续压测（4 vCPU、8 GiB 内存、4 GiB Node 老生代）中，2,000 个活跃长会话（每会话约 1,024 条已提交事件）刚冷加载完 RSS 就达到约 3.33 GiB（约 1.6 MiB/会话），并在持续发压 6 分 51 秒后触发 V8 JavaScript 堆 OOM（`Ineffective mark-compacts near heap limit`，完整 Mark-Compact 后存活堆达 3,615.6 MB）。

PR #18934 降低了 Store 读取压力，并将 `ManagedMessageBodyCache` 改为可配置（进程共享默认 256 MiB），但该缓存仅限制消息正文。每个 `LocalManagedSessionAuthority` 实例仍会在会话整个生命周期内全量保留 `events` 数组、`eventIds` 索引和 `transactions` 事务表，随新 Turn 提交持续增长。

## 基线堆分析实测

在 Node 24（`--expose-gc` + V8 `.heapsnapshot`）上对 200 个真实 `LocalManagedSessionAuthority.open()` 实例采样，确认了常驻 JS 堆的精确分布：

- **压测同构负载（Delta 密集型）**（6 个已终结 Turn、1,021 条事件含 990 条 `message.delta`、1,015 条事务、1,694 KiB JSONL）：
  - 存活堆 **1,285.0 KiB/会话**（折算 2,000 会话约 2,510 MiB，不含 `HostedSession` 外壳、`ManagedMessageBodyCache` 和在途 Turn 临时对象）。
  - 单个 `LocalManagedSessionAuthority` 的 V8 堆快照按字段拆解（合计 1,238.3 KiB）：
    - `events`：**809.4 KiB（65.4%）**——绝大部分是 `message.delta` 对象以及每条事件重复分配的 `sessionKey` / `subject`。
    - `transactions`：**400.8 KiB（32.4%）**——绝大部分是每个流式文本块写一条的 `assistantDelta` 事务记录。
    - `eventIds` Map 表开销：**28.1 KiB（2.3%）**。
- **工具调用密集型真实会话**（20 个已终结 Turn、841 条事件 = 341 条语义事件 + 500 条 `message.delta`、821 条事务）：
  - 存活堆 **1,111.2 KiB/会话**（折算 2,000 会话约 2,170 MiB）。

## 现实约束与为何不做“通用全事件窗口”

直接把 `LocalManagedSessionAuthority` 改成“只留最近 N 条事件、更早历史全部从 Store 按需读取”会破坏现有关键约束：

1. **53 个生产文件中有 129 处同步全量扫描**：`authority.eventsInSequenceRange(1, committedSequence)` 是同步接口，每轮 Turn 都会调用（包括 `ManagedSessionMessageProjection.projectRecords` 遍历全量 `message.committed` / `checkpoint.committed` / `context.compacted`）。若将语义事件逐出内存改为按需查 Store，不仅要大规模异步重构，还会把刚优化掉的每轮 Store/MySQL 读取压力重新打回来。
2. **既有架构边界**：[从原生 journal 快照恢复 Managed HTTP 会话](2026-10-26-managed-http-snapshot-recovery.zh-CN.md) 已明确，紧凑状态格式与全量历史消费者迁移必须先于通用 authority 内存窗口。
3. **全仓仅 4 处生产代码消费 `message.delta`**：
   - `HostedTextDeltaStream.retractOriginal`（`packages/cli/src/serve/hosted-text-deltas.ts`）——仅在接管恢复时查看**未终结** Turn 的 delta。
   - `observation-routes.ts`（`/session/:id/events`、`/session/:id/transcript`）与 `event-ingest.ts`（`events/push`）——三处扫描 `eventsInSequenceRange(1, cursor)` 仅为了构造 `streamedDeltaIds: Set<string>`，而增量帧读取本身已在 `async` 路径中。
4. **稠密数组下标假设**：`LocalManagedSessionAuthority` 在 `eventsInSequenceRange`、`readEvents` 和 `operationFromTransaction` 中当前直接假设 `this.events[sequence - 1].sequence === sequence`。
5. **Store 事务回放语义**：Java Store（`JournalCommit.java`）已在 `ma_session_journal_tx` 上强制命令键唯一并提供 `GET /transactions:lookup`，但 `JournalCommit.replay` 在 `POST /transactions:commit` 上要求 `transactionId` 和 `firstSequence` 完全一致；重试已逐出事务时会生成新 `transactionId`，Store 会返回 HTTP 409 `managed_session_idempotency_conflict`。如果不通过 `GET /transactions:lookup` 接住该冲突，逐出 `transactions` 会误判损坏并 fence 掉 writer。

## 目标与范围边界

### 目标

- 显著降低 Hosted 长会话的 `LocalManagedSessionAuthority` 常驻堆（目标：Delta 密集负载降低 >75%，工具密集负载降低 >65%），且随 Turn 持续累积堆保持平稳。
- 正常 Turn 执行、实时 SSE / `events/push` 及全新事务提交路径**零新增 Store 往返**。
- **不改 Java Store 协议或表结构**，直接复用现有 `GET /transactions` 与 `GET /transactions:lookup` 接口。
- 保持单机本地 JSONL CLI 会话、接管恢复、Turn 中途撤回、SSE 断线补读、Transcript 分页及事务幂等/冲突语义 100% 兼容。

### 非目标

- 逐出非 delta 语义事件（`input.accepted`、`message.committed`、`tool.intent`、`tool.receipt`、`turn.settled`、`domain.committed`、`context.compacted` 等）或引入紧凑 authority 快照格式。
- 修改 Java `managed-agent-server` 路由、SQL 表结构或线协议。
- 消除冷加载期瞬时缓冲（已由 `coldOpenLimit = 8` 限制并发）。

## 分阶段设计方案

### 阶段一：事件对象共享与 Admission 缓存封顶

1. **事件解析期共享 `sessionKey` 与 `subject`**：
   - 在 `packages/core/src/managed-runtime/managed-session-records.ts` 为 `parseManagedSessionEvent` 增加可选对象共享钩子（复用 `sessionKey` 和按字段复用的 `subject`），供 `scanManagedSessionJournal` 和 `LocalManagedSessionAuthority` 调用。
   - 同一会话内全部事件共享同一 `sessionKey` 实例，同一 activation epoch 内共享同一 `subject` 实例，零语义变化。
2. **限制 `HostedSession.admissions` 容量**：
   - 在 `packages/cli/src/serve/hosted-harness-session/session-state.ts` 新增 `rememberHostedAdmission` 与 `MAX_HOSTED_ADMISSIONS = 128`（由 `turn.ts` 与 `takeover-routes.ts` 调用），且永不逐出 `session.active?.promptId` 与 `session.recoveredTurn`。更早的已终结 prompt 重试继续走现有 journal 的 `input.accepted` + `admissionRef` 持久化校验回退。

### 阶段二：卸载已终结 `message.delta` 与 `assistantDelta` 事务并支持 Store 按需补读

1. **在 `ManagedSessionJournalHandle` 增加可选持久化事件区间读能力**：
   - 在 `packages/core/src/managed-runtime/managed-session-storage.ts` 增加可选方法 `readCommittedEvents?(options: { afterSequence: number; limit: number }): Promise<readonly ManagedSessionEvent[]>`。
   - 在 `HttpManagedSessionJournalHandle`（`packages/core/src/managed-runtime/http-managed-session-store.ts`）中实现：维护稀疏的 `(firstSequence, journalRevision)` 锚点表（每 64 个 revision 记 1 条，1,024 条事务约 500 字节），按锚点定位后调用现有 `GET /transactions?workspaceId=...&afterRevision=...&limit=100`，保持完整 SHA-256 摘要与序号连续性 fail-closed 校验。
   - 本地 JSONL（`LocalJsonlManagedSessionJournalHandle`）不实现该能力，本地 CLI 继续全量常驻，零行为变化。
2. **轻量 `streamedDeltaMessageIds(throughSequence)` 索引**：
   - 在 `LocalManagedSessionAuthority` 维护 `streamedDeltaFirstSequence: Map<string, number>`（每条流式消息仅存首条 `message.delta` 序号）。
   - 将 `observation-routes.ts`（`/events`、`/transcript`）与 `event-ingest.ts` 中从序号 1 全扫 `message.delta` 的逻辑替换为 `authority.streamedDeltaMessageIds(...)`，同时消除常驻内存占用与 O(历史长度) 的 CPU 扫描。
3. **稀疏 `this.events` 存储 + 已终结 Turn 的 delta 卸载**：
   - 当 `journal.readCommittedEvents` 可用时：
     - **冷加载 `open()` 阶段**：先收集所有已出现 `turn.settled` 的 `turnId`。属于已终结 Turn 的 `message.delta` 不写入 `this.events` 与 `this.eventIds`，同时移除其 `assistantDelta` 事务项；**未终结 Turn** 的 `message.delta` 完整保留在内存，保证接管恢复（`retractOriginal`）仍为纯内存同步操作。
     - **实时 `turn.settled` 阶段**：将该 Turn 的 `message.delta` 从 `this.events` / `this.eventIds` / `this.transactions` 移出，转入**进程共享的有界近期已终结 delta 缓存**（`ManagedRecentDeltaCache`，默认全进程 32 MiB FIFO/LRU，参照 `ManagedMessageBodyCache` 使用 `WeakMap` + `FinalizationRegistry` 按 authority 隔离与回收）。
     - 紧随 `turn.settled` 的 `events/push` 刷尾与实时 SSE / `/transcript` 读取全部命中该进程共享缓存，**零额外 Store 请求**，同时全进程所有会话的已终结 delta 内存硬封顶在 32 MiB。
   - 当 `hasEvictedDeltas` 为 true 时，`eventsInSequenceRange`、`readEvents` 和 `operationFromTransaction`（`eventAtSequence`）改为对有序 `this.events` 二分查找；稠密模式保留原有 O(1) 下标快路径。
4. **异步 `readCommittedEvents` 透明补读**：
   - 新增 `authority.readCommittedEvents({ afterSequence, limit }): Promise<readonly ManagedSessionEvent[]>`：先合并 `this.events` 与 `sharedRecentDeltas` 填充连续区间 `[afterSequence + 1, min(committed, afterSequence + limit)]`，仅在仍有缺失序号（如旧游标 `/transcript?cursor=0` 或长断线 SSE `Last-Event-ID`）时才按需调用 `this.journal.readCommittedEvents(...)` 从 Store 补齐。
   - 将 `observation-routes.ts`（`/events`、`/transcript`）与 `event-ingest.ts` 切换为调用 `await authority.readCommittedEvents(...)`。

### 阶段三：拆分事务索引并接入 `transactions:lookup` 实现有界普通事务去重

1. **在 `ManagedSessionJournalHandle` 增加可选事务点查能力**：
   - 增加可选方法 `lookupTransaction?(operation: string, commandId: string): Promise<ManagedSessionCommittedTransaction | undefined>`。
   - 在 `HttpManagedSessionJournalHandle` 中调用现有 `GET /transactions:lookup?workspaceId=...&operation=...&commandId=...`，严格核验返回事务的作用域、命令身份、字节长度与 SHA-256 `recordDigest`。
   - 当 `POST /transactions:commit` 返回 HTTP 409 `managed_session_idempotency_conflict` 时，`HttpManagedSessionJournalHandle.appendTransaction` 抛出可回滚的 `ManagedSessionIdempotencyConflictError`（不置位永久写失败，也不标记为未决追加）。
2. **拆分 `LocalManagedSessionAuthority` 事务表**：
   - `extensionTransactions` + `extensionCommandIdToOperation`：永久保留所有含 `domain.committed` 或 `operation.replayed` 事件的事务（每会话量极小），并在 `extensionCommandIdToOperation` 中仅索引 Stage H `domain.committed` 与 `operation.replayed` 命令，将 `committedExtensionOperationByCommandId` 从 O(全部事务) 降为 O(1) 且避免非 Stage H domain 遮蔽同 `commandId` 的 Stage H 命令。
   - `installedActivations: Set<string>`：永久记录已安装的 `activationId` 供 `hasInstalledActivation` 使用，无需保留完整事务对象。
   - `transactions`（普通事务）：
     - 无 `journal.lookupTransaction` 时保持无界（本地 JSONL）。
     - 有 `journal.lookupTransaction` 时保留最近 **64** 条普通事务（FIFO 逐出），已终结的 `assistantDelta` 事务已在阶段二直接清理。
3. **被逐出普通事务的精确幂等与冲突语义**：
   - 热路径（全新命令）：`commit()` 直接发 `POST /transactions:commit`，**零额外 RTT**。
   - 提交前冲突保护：当 `hasEvictedTransactions` 为 true，且 `expectedSequence` 不匹配或待提交事件的 `eventId` 已在 `this.eventIds` 中时，先调用 `journal.lookupTransaction(operation, commandId)` 确认是否属于历史幂等重放，避免误报 sequence/eventId 冲突。
   - Store 冲突解析：若 `appendTransaction` 抛出 `ManagedSessionIdempotencyConflictError`，`commit()` 调用 `journal.lookupTransaction(operation, commandId)`：
     - `contentDigest` 一致：返回 `{ ...existing.receipt, committedSequence: this.committed, replayed: true }`，不重复应用事件、不 fence writer。
     - `contentDigest` 不一致（或未查到）：抛出 `ManagedSessionConflictError`，且不置位 `this.writeFailure`。
   - `commitDomainRecord` 在返回前防御性校验不应出现非 domain 的 `replayed` 回执。

## 风险与缓解

| 风险                                                           | 缓解措施                                                                                                                                        |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Delta 卸载后 `events[sequence - 1]` 稠密下标失效               | 凡 `hasEvictedDeltas` 为 true 统一走 `eventAtSequence` 与二分范围查询；稠密日志保留 O(1) 快路径。                                               |
| `turn.settled` 后实时 `events/push` / SSE 触发 Store 读        | 实时已终结 delta 移入全进程 32 MiB 有界 `ManagedRecentDeltaCache`，紧随其后的刷尾全部命中内存且总内存硬封顶。                                   |
| 接管恢复 `retractOriginal` 读不到 delta                        | 仅逐出已有 `turn.settled` 的 Turn 的 `message.delta`；未终结 Turn 完整保留在 `this.events`。                                                    |
| 已逐出普通事务重试触发 Store 409 并误 fence writer             | 将 `managed_session_idempotency_conflict` 识别为可回滚冲突，走 `GET /transactions:lookup` 校验摘要并正确返回重放或冲突，不置位 `writeFailure`。 |
| 冷游标 `/transcript` 或长断线 `Last-Event-ID` 访问被逐出 delta | `readCommittedEvents` 检测序号缺口后经稀疏 revision 锚点从 Store 按需补读并做完整摘要与连续性校验。                                             |
| 本地 JSONL 单机 CLI 回归                                       | 逐出策略仅在 journal handle 提供 `readCommittedEvents` / `lookupTransaction` 时启用，本地 JSONL 完全不触发。                                    |

## 验证计划与验收标准

- **单元测试（`packages/core`、`packages/cli`）**：
  - 事件对象共享验证 `sessionKey` / `subject` 引用复用且不改变解析与校验行为。
  - 已终结 `message.delta` 在冷加载与实时 `turn.settled` 下的卸载验证：未终结 Turn delta 保留（接管 `retractOriginal` 正常）、`streamedDeltaMessageIds` 在卸载后仍准确、刚终结后的尾部读取命中 `ManagedRecentDeltaCache`（0 次 Store 读）、冷游标读取无缝回查 Store 且无序号缺口。
  - 事务索引拆分与 Store 点查验证：`committedExtensionOperationByCommandId` 正常命中，已逐出普通事务同摘要重试返回 `replayed: true` 且不重复写入/不 fence，异摘要重试抛 `ManagedSessionConflictError` 且不 fence，`expectedSequence`/`eventId` 预检触发 `lookupTransaction` 正常识别重放。
  - `HttpManagedSessionJournalHandle` 测试覆盖 `readCommittedEvents`（锚点定位、多页读取、SHA-256 篡改拒绝、连续性检查）与 `lookupTransaction`（命中、未命中、篡改拒绝、`managed_session_idempotency_conflict` 不 fence）。
  - `HostedSession` 覆盖 `observation-routes`（`/events`、`/transcript`）、`event-ingest` 与 `turn.ts`（`admissions` 容量上限与持久化回退）。
- **堆内存复测**：
  - 使用同一 Node 24 堆采样脚本复测 200 会话两种负载，验证 Delta 密集负载常驻堆降低 >75%、工具密集负载降低 >65%，且持续追加多轮 Turn 后存活堆保持平稳。
- **全仓校验**：
  - 执行 `npm run build`、`npm run typecheck`、`packages/core` 与 `packages/cli` 定向 `vitest` 套件、`npm run lint`，并完成两轮连续干净自审。

## 开放问题

- `ManagedRecentDeltaCache` 默认 32 MiB 与 `DEFAULT_MAX_ORDINARY_TRANSACTIONS` 默认 64 后续是否需要暴露为环境变量配置，暂保持常量以遵循简洁优先原则，待线上或压测数据证明需要再补充。

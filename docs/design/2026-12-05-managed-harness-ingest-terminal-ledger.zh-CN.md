# Managed Harness Ingest 终态账本

[English](2026-12-05-managed-harness-ingest-terminal-ledger.md) | [简体中文](2026-12-05-managed-harness-ingest-terminal-ledger.zh-CN.md)

状态：随本设计实现，2026-12-05。现状描述已对照 `main` 的 `65ff511cec` 核实。本文是 #19232 的 A0 项，即 #19230 测量的后续工作。它基于 [event ingest](2026-11-27-managed-harness-event-ingest.md)，并与 ingest 准入采纳（B1，设计见 #19233）配合。

## 1. 问题与现状

SDK 的 `HostedHarnessClient` 在内存中维护一个准入账本 `activePrompts`，每个 Session 一条。`submitTurn` 在发送 `POST /session/:id/prompt` 之前把 prompt 登记到这里。之后的 `submitTurn` 如果发现另一个 prompt 的条目，会先发送 `GET /session/:id/status`，只有 Harness 回答没有运行中的 Turn 时才清除该条目。

只有 `observeEvent` 会为已结束的 Turn 移除条目，而它只有 `HarnessEventStream` 调用，即从 Harness 事件流读到 `turn_complete` 或 `turn_error` 时。经 event ingest 投递的 Turn 从不打开这个流：Harness 把事件推送给 `HarnessEventIngest`，后者在 SQL 中结算 Turn，但不通知任何其他组件。因此一个 Session 上第一个之后的每个常驻 ingest Turn，都会在 prompt 之前先发一次状态探测。

在 pull 模式下，每次探测都要多走一次 `ma_harness_request` 交换。在 Harness 侧，状态路由先最多等待 2 s 的 `session.active.settling`，再运行 `inspectHostedRecovery`，扫描整个日志。在 #19230 的 32/s 运行中，从 worker 启动到首次 prompt 入队的 P95 为 101.66 s，其中 89.99 s 是累计的状态探测时间。30 s 后超时的探测被报告为 "Hosted Harness session already has a running turn"，随后重试并再次探测。即使在 15/s 下，探测的 P95 也有 95 ms。

## 2. 目标与范围

### 目标

- 稳态的常驻 ingest Turn 在发送 prompt 之前不做状态探测，无论该 Session 上一个 Turn 是由本控制面实例还是其他实例结算。
- 凡是上一个 Turn 在 Harness 上的结果尚未被证明的地方，探测保持不变。
- 现在紧跟在已结算 Turn 之后的 prompt，不会仅因该 Turn 的清理仍在进行而被拒绝。

### 非目标

- 记录丢失的准入（B1）、交换截止时间（A1）、Harness 请求过期或 pusher 退避（A2）。
- 修改 stream 模式的账本、探测的 fail-closed 规则，或者协议与 schema。

## 3. 设计决策

| 决策       | 选择                                                                                                                  | 理由                                                                                                                                       |
| ---------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 本地通知   | `HarnessEventIngest` 记录终态事件后调用 `HarnessConnector.observeTerminal(tenant, session, writerId, promptId)`       | ingest 的 writer ID 就是 Harness 的 boot ID，它确定了哪个 pool channel 的 client 持有该条目。                                              |
| 账本更新   | 公开的 `HostedHarnessClient.observeTerminal(sessionId, promptId)`，执行与 `observeEvent` 相同的 bin 锁内更新          | 无论经哪种传输到达，终态事件都是同一个事实，因此现有的重放规则（`terminalPromptIds`）继续成立。                                            |
| 跨实例     | 在 `submitTurn` 之前，若 leaf connector 的 client 持有另一个 prompt 的条目，就向 SQL 查询 Harness 是否已结算该 prompt | 推送可能到达任意控制面实例。一次带索引的读取替代了一次 Harness 交换和一次日志扫描。                                                        |
| 证明       | 该 prompt 的 Turn 有一个 `source_key` 非空的终态公开事件                                                              | 只有从 Harness 日志记录的事件带有 source key；Java 自己写的 `turn.failed` 和 `turn.cancelled` 没有。`hasNativeTerminal` 已使用同样的规则。 |
| 结果未证明 | 保留条目，`submitTurn` 照常探测                                                                                       | Java 判定失败的 Turn（例如 `hosted_harness_unavailable_after_admission`）可能仍在 Harness 上运行。                                         |
| 清理交接   | `POST /session/:id/prompt` 在以 `hosted_turn_active` 拒绝之前，最多等待 2 s 的 `session.active.settling`              | 过去这段等待由状态探测承担。终态事件在清理结束之前就已提交，所以下一个 prompt 可能在清理期间到达。                                         |

## 4. 设计

### 4.1 单实例

1. pusher 提交以 `turn_complete` 或 `turn_error` 结尾的批次。`HarnessEventIngest.record` 结算 Turn 并返回 true。
2. `HarnessEventIngest` 调用 `observeTerminal(tenantId, sessionId, request.writerId(), turn.promptId())`。`SdkHarnessBoundary` 转发该调用。`HarnessPoolConnector` 把它交给 owner boot 等于该 writer ID 的 channel 的 leaf connector；这样的 channel 至多一个。
3. leaf 调用 `HostedHarnessClient.observeTerminal(sessionId, promptId)`。Harness Session ID 等于托管 Session ID。
4. 在 `activePrompts` 的 bin 锁内，client 记录 `terminalPromptIds[sessionId] = promptId`，并在条目指向该 prompt 时移除它。其他 prompt 的条目保留。

该 Session 上的下一次 `submitTurn` 找不到条目，立即发送 prompt。通知在 ingest 自身的 SQL 写入之后执行，只修改内存。

### 4.2 由其他实例结算 Turn

当推送落在另一个实例上时，负责分派的实例的 client 仍保留该条目。`QwenHostedHarnessConnector.doSubmit` 在 `submitTurn` 之前运行 `retireSettledPrompt`：

1. 读取 `client.activePromptId(sessionId)`。如果没有条目，或条目就是正在提交的 prompt（重试），则结束。
2. 调用 `isHarnessSettledPrompt(tenantId, sessionId, previousPromptId)`：

   ```sql
   SELECT e.source_key IS NOT NULL FROM ma_turn t
     JOIN ma_public_event e ON e.tenant_id = t.tenant_id AND e.session_id = t.session_id
      AND e.turn_id = t.turn_id
    WHERE t.tenant_id = ? AND t.session_id = ? AND t.prompt_id = ?
      AND e.stream_kind = 'SESSION' AND e.is_terminal = 1
    ORDER BY e.sequence_id DESC LIMIT 1
   ```

   在 MySQL 8.4 上，执行计划通过 `uk_ma_turn_prompt_id` 把 Turn 解析为常量，然后读取该 Turn 在 `idx_ma_event_turn` 中的范围，保留最新的终态行。因此这次检查的代价是对上一个 Turn 的事件做一次索引范围读取，用来替代一次 Harness 交换和一次完整日志扫描。

3. 如果结果为 true，调用 `client.observeTerminal(sessionId, previousPromptId)`。否则保留条目，`submitTurn` 照常探测。

该规则同样覆盖 stream 模式，例如事件流中断、随后由其他实例结算的 Turn。

### 4.3 Harness prompt 路由

`admitPrompt` 与以前一样，先处理同一身份的重放和 quiescing 检查。在以 `hosted_turn_active` 拒绝另一个 prompt 之前，如果 `session.active.settling` 已设置，它现在最多等待 `HOSTED_SETTLING_WAIT_MS`（2 s）。随后它在等待已用掉的前提下重新进入一次，所有检查都基于当前状态重新执行。未处于 settling 的运行中 Turn 仍会立即拒绝。状态路由和 prompt 路由通过 `awaitHostedSettling` 共用这段等待。

## 5. 变更

- `sdk-java/.../HostedHarnessClient.java`：`observeTerminal` 和 `activePromptId`。`observeEvent` 委托给同一个账本更新。
- `contracts/.../HarnessConnector.java`：默认空操作的 `observeTerminal(tenantId, sessionId, bootId, promptId)`。
- `contracts/.../TurnExecutionStore.java`、`persistence/.../AgentTurnExecution.java`、`ManagedAgentReadEntries.java`：`isHarnessSettledPrompt`。
- `control-plane/.../HarnessEventIngest.java`：记录终态事件后通知 connector。
- `adapters/.../SdkHarnessBoundary.java`、`HarnessPoolConnector.java`、`QwenHostedHarnessConnector.java`：路由和 `retireSettledPrompt`。
- `cli/.../hosted-harness-session/turn.ts`、`observation-routes.ts`、`session-state.ts`：prompt 路由的清理等待和共享辅助函数。

协议、schema 和配置均无变化。已发布的 SDK client 新增两个公开方法 `observeTerminal` 和 `activePromptId`，均为增量添加，现有签名不变。

## 6. 失败与竞争语义

| 窗口                                            | 结果                                                                                                |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 同一 prompt 的迟到 202 在通知之后到达           | 202 分支找不到条目，不会重新登记，与经事件流观察到终态事件之后相同。                                |
| 终态事件之后的同一身份重试                      | `terminalPromptIds` 表明其日志重放不再欠终态事件，因此重放不会登记标记，与 stream 模式相同。        |
| 通知丢失（崩溃、channel 刚关闭）                | 条目保留。下一次提交的 SQL 检查会清除它，否则照常探测。                                             |
| 上一个 Turn 被 Java 判定失败而 Harness 仍在运行 | 不存在来自 Harness 的终态事件，因此照常探测。                                                       |
| 上一个 Turn 的事件已被裁剪到 replay floor 以下  | 无法证明，因此照常探测。                                                                            |
| prompt 在 2 s 内结束的清理期间到达              | 清理结束后被接纳。                                                                                  |
| 清理超过 2 s                                    | 等待之后以 `hosted_turn_active` 拒绝。SDK 释放自己登记的标记，dispatcher 重试，与任何忙碌拒绝相同。 |

有了 B1，被采纳准入的终态事件走同一个通知，因此迟到 202 遗留的条目也会被清除。

## 7. 兼容性与发布

- **控制面混合版本。** 旧实例既不通知也不查询 SQL；它的下一次提交照常探测。
- **Harness 混合版本。** 旧 Harness 在清理期间立即拒绝 prompt。SDK 释放自己登记的标记，dispatcher 重试。代价是一次重试，不影响正确性。
- **回滚。** 不持久化任何状态。

## 8. 验证计划

- **SDK**（`HostedHarnessClientTest`）：观察到另一个 prompt 的终态事件时条目保留；观察到条目所属 prompt 的终态事件时（即使是大写形式）条目被清除，下一个 prompt 不经状态请求直接发送。
- **Ingest**（`HarnessEventIngestTest`，以及在 MySQL 8.4 上运行的 `HarnessEventIngestMySqlIT`）：终态批次以 writer ID 和 prompt ID 通知一次，非终态批次不通知；`isHarnessSettledPrompt` 只在出现 Harness 终态事件之后为 true，对其他租户为 false，对 Java 判定失败的 Turn 为 false。
- **Connector**：`HarnessPoolConnectorTest` 只把通知路由到匹配的 boot。`QwenHostedHarnessConnectorTest` 在 `submitTurn` 之前清除已证明的条目，保留未证明的条目，且从不为正在提交的 prompt 查询 SQL。
- **Harness**（`hosted-harness-session.runtime-cleanup.test.ts`）：运行中的 Turn 立即拒绝下一个 prompt；超过等待时间的清理在约 2 s 后拒绝它；在等待期间结束的清理会接纳它。
- **基准**：重跑 #19230 的 15/s 对照组和 32/s 负载，统计每个 Turn 在 prompt 入队前的 `GET /session/:id/status` 交换次数。

## 9. 验收标准

- 稳态的常驻 ingest Turn 在 `POST /session/:id/prompt` 之前不发出任何 `GET /session/:id/status`，单实例和跨实例均如此。
- #19230 负载中入队前的状态探测时间降到约为零。
- Harness 结果未被证明的 Turn 仍然执行 fail-closed 探测。
- 上一个 Turn 的清理在 2 s 内完成时，不会产生新的拒绝。

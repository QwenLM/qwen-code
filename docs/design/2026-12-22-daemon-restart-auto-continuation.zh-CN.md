# Daemon 受控重启自动续跑（Opt-in Auto-Continuation）与崩溃循环熔断

> English version: [2026-12-22-daemon-restart-auto-continuation.md](./2026-12-22-daemon-restart-auto-continuation.md)

## 概述

`qwen serve` 目前已经具备基于单会话 prompt ledger 的重启恢复发现与手动恢复链路（`restart-recovery-scan.ts`、`restart-recovery-cache.ts`、`POST /sessions/recovery/continue` 与 `RestartRecoveryPanel`），但重启后的续跑完全依赖人工点击。

本设计在现有重启恢复基建上补齐**默认关闭、显式开启（opt-in）、配置异常时 fail-closed** 的服务端受控重启自动续跑能力，并引入持久化**崩溃循环熔断器**、严格的跳过条件、宿主机负载与内存准入闸门以及结构化日志与 UI 可观测性。

## 目标

- **安全默认与 fail-closed**：`serve.restartRecovery.autoContinue` 默认为 `false`；当任意层级的配置文件不可读或解码失败时，强制 fail-closed 关闭自动续跑，绝不覆盖用户的 opt-out。
- **持久化崩溃循环熔断**：复用现有只追加的 JSONL prompt ledger 持久化计数（完全向下兼容），单会话未完成回合最多自动续跑 **3 次**非计划进程丢失，第 **4 次**触发熔断并停止自动续跑，同时保留给人工在 `RestartRecoveryPanel` 中审视、手动续跑或忽略。
- **区分计划内重启与异常崩溃**：计划内优雅关机/升级重启（`daemon_shutdown`）与会话正常完成回合（`completed`）时，清零崩溃循环计数；仅 `in_flight`、`daemon_lost`、`channel_closed`、`interrupted` 等非计划中断累加计数。
- **宁可不续、绝不误续**：严格跳过已归档、已活跃、已有更新用户消息/已推进、用户主动 Stop/Cancel、中断前正等待用户审批/提问（pending permission / elicitation）、命中永久 transcript 失败（`isPermanentRecoveryTranscriptFailure`）、需工具副作用确认（`interrupted_turn`）以及未受信任 workspace 的会话。
- **异步非阻塞与幂等有界**：在 workspace runtime 激活后经冷却延迟异步执行，不阻塞 daemon 启动就绪；受有界并发与宿主机负载/内存压力闸门约束；通过写前幂等标记确保同一中断记录绝不重复投递两次。
- **可观测性**：对每次自动续跑的已续跑、跳过原因、延迟、熔断输出结构化 daemon 日志，并在 `POST /sessions/recovery` 与 `RestartRecoveryPanel` 中清晰标识已熔断条目。

## 非目标

- 不引入 SQLite outbox 表或额外编排存储；直接复用本仓现有 prompt ledger、`RestartRecoveryCache`、`restoreColdSessionForRecoveryContinue` 与 `bridge.continueSession` 链路。
- 不绕过悬空工具调用（`interrupted_turn`）的 `confirmToolTurn` 安全确认，也不自动 dismiss 被跳过或已熔断的条目。
- 不允许代码仓库级开启：`serve.restartRecovery` 列入 `WORKSPACE_RESTRICTED_SETTINGS`，防止克隆仓库的 `.qwen/settings.json` 擅自开启无人值守自动续跑。

## 配置与 Fail-Closed 语义

### 配置 Schema（`packages/settings`）

在 `SERVE_RESTART_RECOVERY_SETTING` 中新增 `serve.restartRecovery`（并在 `WORKSPACE_RESTRICTED_SETTINGS` 中限制 `{ section: 'serve', key: 'restartRecovery' }`）：

| 配置键                                 | 类型      | 默认值                                              | 边界        | 用途                                                           |
| -------------------------------------- | --------- | --------------------------------------------------- | ----------- | -------------------------------------------------------------- |
| `serve.restartRecovery.autoContinue`   | `boolean` | `false`                                             | —           | 显式开启受控重启自动续跑的布尔开关。                           |
| `serve.restartRecovery.maxConcurrency` | `number`  | `3`（复用 `RESTART_RECOVERY_CONTINUE_CONCURRENCY`） | `1..4`      | 单次 workspace 自动续跑的最大并发数。                          |
| `serve.restartRecovery.cooldownMs`     | `number`  | `5000`                                              | `0..300000` | workspace 激活后的启动冷却延迟，以及高负载推迟重试的退避间隔。 |

### Fail-Closed 解析策略

`resolveRestartRecoveryAutoContinueConfig(workspaceCwd, loadSettings)` 通过无副作用快照（`readSettingsSnapshot(workspaceCwd, { environment: daemonEnv, workspaceTrusted: true, globalLayersSnapshot })`，通过 daemon 注入的启动环境解析，并可用时复用 daemon 启动时的全局层快照，使多 workspace 启动的用户设置读取保持 O(1)）读取配置，因此激活轮询不会迁移、规范化或回写工作区/用户配置文件：

1. 若快照读取抛出异常（例如任意层级配置文件 JSON 非法、文件不可读或版本不受支持），返回 `{ autoContinue: false, failClosedReason: 'settings_load_error' }`。
2. 若 `LoadedSettings` 标记了文件损坏或自动恢复（`loaded.corruptedPath !== undefined || loaded.wasRecovered`），一律返回 `{ autoContinue: false, failClosedReason: 'settings_decode_error' }`，防止用户层设置损坏导致系统层/默认层的 `autoContinue: true` 覆盖用户原本的 opt-out。
3. 仅当 `loaded.merged.serve?.restartRecovery?.autoContinue === true` 且无解码错误时才启用自动续跑；workspace 层的值由 `WORKSPACE_RESTRICTED_SETTINGS` 剥离，仓库配置无法开启。

## 持久化 Ledger 扩展与崩溃循环熔断

在 `packages/acp-bridge/src/replay/prompt-ledger.ts` 中以完全向下兼容的方式扩展只追加记录（`readPromptLedgerRecordsAsync` 严格过滤非 `PromptLedgerRecord` 记录，不影响既有回放与对账逻辑）：

1. 在 `PromptLedgerTerminalRecord` 上增加可选字段 `awaitingUserInput?: boolean`：在 `flushPromptTerminals` 写 `daemon_shutdown` / `channel_closed` 等终态前捕获 `entry.pendingPermissionIds.size > 0` 并持久化。
2. 新增 `PromptLedgerAwaitingUserInputRecord`：
   ```json
   {
     "v": 1,
     "kind": "awaiting_user_input",
     "promptId": "...",
     "pending": true,
     "at": 1700000000000
   }
   ```
   通过 `MultiClientPermissionMediator`（`onPromptAwaitingUserInput`）在当前主回合打开首个非后台权限/提问请求时同步写入 `pending: true`，仅当最后一个待决请求正常结束（`option`、`timeout` 或 `agent_cancelled`）时写入 `pending: false`——若因 `session_closed` 中止则**不写** `pending: false`。由此确保无论 SIGKILL 硬崩还是优雅关机，中断前等待用户审批/提问的事实都不会丢失。
3. 新增 `PromptLedgerAutoContinueAttemptRecord`：
   ```json
   {
     "v": 1,
     "kind": "auto_continue_attempt",
     "promptId": "...",
     "cause": "in_flight",
     "attempt": 1,
     "at": 1700000000000
   }
   ```
   在实际发起 `continueSession` **之前**同步追加（写前幂等防重标记）。

### 计数与熔断不变量

`evaluateRestartRecoveryEntries(entries)` 单遍顺序扫描 ledger 尾部记录，计算 `RestartRecoveryDetails`：

- **清零重置点（`unplannedRecoveryCount = 0`）**：
  - 正常完成：`terminal === 'completed'`
  - 用户取消：`terminal === 'cancelled'`
  - 计划内优雅重启：`code === 'daemon_shutdown'`
  - 其他非进程丢失的普通终态
  - 人工忽略：时间戳不早于最新 prompt 记录的 `kind === 'recovery_dismissed'`
- **非计划进程丢失累加（按不重复 `promptId` 集合计数，确保单次崩溃中多条排队消息不会误触发熔断）**：
  - 非计划原因的 `auto_continue_attempt`（`cause !== 'daemon_shutdown'`）
  - `code === 'daemon_lost'`、`code === 'channel_closed'` 或非 `daemon_shutdown` 的 `terminal === 'interrupted'` 随后紧跟新尝试（同一次崩溃批次为多条排队 prompt 冲刷出的兄弟终态只合并为一次待定丢失，不会彼此累加）
- **熔断阈值（`MAX_UNPLANNED_AUTO_CONTINUATIONS = 3`）**：
  - 计划内重启（`daemon_shutdown`）：清零先前崩溃计数，以 `attempt: 0` 发起自动续跑，不消耗崩溃配额。
  - 非计划中断（`in_flight` / `daemon_lost` / `channel_closed` / `interrupted`）：
    - 第 1 次崩溃（`unplannedRecoveryCount === 0`）→ 自动续跑 #1（`attempt: 1`）
    - 第 2 次崩溃（`unplannedRecoveryCount === 1`）→ 自动续跑 #2（`attempt: 2`）
    - 第 3 次崩溃（`unplannedRecoveryCount === 2`）→ 自动续跑 #3（`attempt: 3`）
    - 第 4 次崩溃（`unplannedRecoveryCount >= 3`）→ `autoContinueCircuitBroken = true`，触发熔断并停止自动续跑，保留条目在 `RestartRecoveryPanel` 中供人工审视、手动续跑或忽略。

## 跳过条件与安全闸门

| 检查项                     | 判定方式                                                                                                                                  | 处置与日志 reason                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 默认关闭                   | `autoContinue !== true`                                                                                                                   | 跳过该 workspace（`disabled`）                                                                                         |
| 配置不可读或损坏           | 配置快照读取抛错或 `corruptedPath` / `wasRecovered` 为真                                                                                  | fail-closed 关闭（`settings_load_error` / `settings_decode_error`）                                                    |
| 未受信任或非活跃 workspace | `runtime.trusted !== true`、`entry.state !== 'active'` 或 `entry.internal`                                                                | 跳过该 workspace（`workspace_untrusted` / `workspace_not_active`）                                                     |
| 宿主机负载 / 内存压力      | `getLoadAdmissionSnapshot()?.overloaded === true` 或 `getHostMemorySnapshot()?.level` 为 `warning` / `critical`                           | 暂停本轮剩余条目（不消耗崩溃配额、不写 attempt 标记），按冷却时间有界推迟重试（`host_overloaded` / `memory_pressure`） |
| 非重启类中断               | 中断原因不在 `{ daemon_shutdown, in_flight, daemon_lost, channel_closed, interrupted }`（例如 `workspace_removed`、`trust_reconfigured`） | 跳过（`ineligible_interruption`）                                                                                      |
| 幂等防重                   | Ledger 已有同 `interruptedPromptId` 的 `auto_continue_attempt` 或进程内去重集命中                                                         | 跳过（`already_attempted`）                                                                                            |
| 崩溃循环熔断               | 非计划中断且 `unplannedRecoveryCount >= 3`                                                                                                | 停止自动续跑，记 warn 日志（`crash_loop_limit_reached`），在 `RestartRecoveryPanel` 标明已熔断                         |
| 等待用户审批 / 提问        | Ledger `awaitingUserInput === true` **或** transcript 末尾命中 `findRestorableAskUserQuestion`                                            | 跳过（`awaiting_user_input`）                                                                                          |
| 已归档会话                 | active 存储中不存在或已位于 archived 存储                                                                                                 | 跳过（`session_archived`）                                                                                             |
| 已恢复活跃会话             | `runtime.bridge.getSessionSummary(sessionId)` 存在或恢复时返回 `already_live`                                                             | 跳过（`session_already_active`）                                                                                       |
| 已有更新用户消息 / 已推进  | 重读 ledger 已变化或 settled、transcript 在 `interruptedPromptId` 后存在更新 `user` 记录、或恢复计划为 `clean` / `!canContinue`           | 跳过（`newer_user_message` / `session_progressed` / `not_continuable`）                                                |
| 用户主动 Stop / Cancel     | Ledger `cancelled`、`getLastApiPromptCancellation` 命中、或存在 `recovery.cancellationConfirmationId`                                     | 跳过（`user_cancelled` / `cancellation_confirmation_required`）                                                        |
| 永久 transcript 失败       | `isPermanentRecoveryTranscriptFailure(err)` 或 `recovery.kind === 'degraded_history'`                                                     | 永久跳过（`permanent_transcript_failure` / `degraded_history`）                                                        |
| 未确认工具调用回合         | `recovery.kind === 'interrupted_turn'`                                                                                                    | 跳过（`tool_turn_confirmation_required`），保留人工「确认并继续」                                                      |
| 非用户 / 未知来源会话      | `sourceUnknown` 或隐藏/非用户来源                                                                                                         | 跳过（`ineligible_source`）                                                                                            |

## 执行流程

1. Daemon 启动注册路由时，在 `registerSessionRoutes` 中创建 `RestartRecoveryAutoContinueController`，对已激活且受信任的 workspace 异步排程，并订阅 `workspaceRegistry.onRuntimeActivated` 响应后续动态添加或重新信任的 workspace；同时将 `stop()` 注册至 `serveAppLifecycle`。
2. 对配置为 `autoContinue: true` 的受信任 workspace，通过 `.unref()` 定时器等待 `cooldownMs`，不阻塞 HTTP 就绪探针与进程退出。
3. 通过 `RestartRecoveryCache` 在既有恢复时间窗口内发现候选会话，并在 `maxConcurrency`（默认复用 `RESTART_RECOVERY_CONTINUE_CONCURRENCY`）并发上限下逐个处理。
4. 在冷恢复子进程启动前执行零 spawn 预检（重读 ledger 防 TOCTOU、校验归档/活跃/来源、冷读 transcript 校验更新消息/取消/提问/永久损坏/工具确认）。通过预检的会话复用 `restoreColdSessionForRecoveryContinue` 加载并二次校验 `getSessionContextStatus().recovery`，写前同步落盘 `auto_continue_attempt` 标记后调用 `runtime.bridge.continueSession(...)`（`expectedInterruption: 'interrupted_prompt'`）。
5. 若冷加载后二次校验未通过，立即关闭本次新加载且无活跃回合的会话，避免空载内存滞留。

## 可观测性

- **结构化 Daemon 日志**：每次 workspace 级 fail-closed/负载延迟以及每个候选会话的最终决策（`continued`、`skipped`、`circuit_broken`、`deferred`、`failed`）均通过 `daemonLog` 输出包含 `workspaceCwd`、`sessionId`、`interruptedPromptId`、`interruption`、`action`、`reason` 以及（适用时）`unplannedRecoveryCount`、`attempt` 的结构化日志。
- **API 与 Web Shell 展示**：`DaemonRestartRecoveryItem`（`POST /sessions/recovery`）仅在命中熔断时附带可选字段 `autoContinueCircuitBroken: true` 与 `unplannedRecoveryCount`（普通条目保持原字段不变，100% 向下兼容）；`RestartRecoveryPanel` 为已熔断条目清晰展示「自动续跑已熔断」提示，并保留手动「继续」与「忽略」操作。

## 验收标准

1. 默认配置关闭自动续跑（`serve.restartRecovery.autoContinue === false`）；任意层级配置损坏或不可读时 fail-closed；仓库级 `.qwen/settings.json` 无法开启 `serve.restartRecovery`。
2. 连续非计划崩溃最多自动续跑 3 次，第 4 次触发熔断并停止自动续跑，条目在 `POST /sessions/recovery` 与 `RestartRecoveryPanel` 中可清晰识别为已熔断。
3. 计划内 `daemon_shutdown` 与正常 `completed` 回合均清零崩溃循环计数。
4. 所有跳过条件（已归档、已活跃、已有更新用户消息、用户主动 Stop/Cancel、等待用户审批/提问、永久 transcript 失败、未受信任 workspace、需工具确认的 `interrupted_turn`）均有完整单测覆盖。
5. 并发严格受限，同一中断记录幂等不重复触发，宿主机高负载或内存压力时暂停且不消耗崩溃配额。

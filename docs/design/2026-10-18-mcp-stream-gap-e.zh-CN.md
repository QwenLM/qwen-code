# Hosted MCP 故障门禁 FG12e：事件流断流

[English](2026-10-18-mcp-stream-gap-e.md) | [简体中文](2026-10-18-mcp-stream-gap-e.zh-CN.md)

## 问题与范围

issue #14447 列出公开/WebShell 事件流在长 MCP 工具调用与配置替换期间的断开/续传门禁。本设计核实后确认：MCP 记录不产生 task 事件（issue 自己引用 H1 设计 `:27`）；`ext://hold` fixture 是原始 `resource_read`，不是工具调用；公开/WebShell 流承载的是 Spring event store 的 turn/agent 事件，不是 MCP 记录事件。

围绕原始 operation 的独立门禁观察不到事件；lane 的 model/tool 路径可以驱动 MCP 工具调用。**结论：把流断言延迟到 FG12f**，复用现有 model/tool 夹具；不新增类或预算账目。

## 现状

- 公开流是 `GET /v1/agents/sessions/{sessionId}/events`，由 `ManagedEventStreamService` 提供，用 `Last-Event-ID` / `after` 续传。
- WebShell 流是 `POST /api/agent/web-shell/v1/events/stream`，`afterSequence` 在 body 里，没有 `Last-Event-ID` 头。两条路由不是同一机制。
- 两条流都从 Spring event store（`ma_public_event` / 事件记录）重放，不是 Harness journal；Harness 的 `/session/:id/events` 是第三条路由。
- MCP 原始操作 fixture（`ext://hold`）不产生 turn/tool 事件。lane 确实有模型驱动的 turn：`HostedExtensionsIT.modelReply()` 为发现的 MCP 工具发出 `tool_calls`，并通过公开事件 API 提交 turn；FG12c rig 也启动本地模型服务并驱动 baseline prompt。`HostedMcpRestartFaultGatesIT.modelReply()`（FG12c）发的是 `FG12C_DONE`；`HostedMcpReplyLossIT`（FG12a）发的是 `FG12_DONE`。两个 stub 都不发 `tool_calls`；`HostedExtensionsIT.modelReply()` 才发，所以工具调用需要该路径，或让 stub 发出 tool call。

## 账本

FG12e 不设独立账本。流续传用例属于 FG12f / turn 投递；本切片只记录结论与路由事实，不制造空门禁。

## 决策

1. **FG12e 并入 FG12f。** 不新增 `HostedMcpStreamFaultGatesIT`、不新增 fork 预算账目、不建 `fg12e` 证据根。
2. **公开流与 WebShell 流机制不同。** 公开路由用头续传；WebShell 路由用 body 游标。不要写成同一种续传机制。
3. **流来源是 Spring event store**，不是 Harness journal；见证必须读对的序列。
4. **延迟是范围选择，不是缺夹具。** 现有 model/tool 路径可以驱动流续传用例；FG12f 应复用 `HostedExtensionsIT.modelReply()`（tool_calls）或让 stub 发出 tool call，而不是新预算一个模型夹具。

## 验收

- FG12f 设计记录该延迟，并在任何流用例中复用现有 model/tool 夹具。
- 本文档指向 FG12f，不宣称存在 MCP 流门禁。
- 不新增类，不改预算。

## 待决问题

- 通用的 turn 级公开/WebShell 流续传门禁是否值得单独开一个切片（现有 model/tool 夹具已具备）？
- WebShell 路由是否需要在 FG12f 设计里单独写续传契约？

## 跟进：Runtime 连接替换（2026-10-22）

FG12f 之后，#14447 状态表与 #12380 的 Stage F 表仍列着 e 的一个未覆盖边界：真正的 Runtime MCP 连接替换。FG12f 的替换用例（其决策 5）在运行中的 Session 保持固定的前提下提交新的 AgentDefinition 修订，并没有替换任何 Runtime 连接。FG12f 认为 Harness 私有配置路由无法为 Spring 创建的 Session 承担这个用例。这个限制来自测试入口，不来自产品：

- client id 由 Harness 在为 create 或 load 打开 Session 时签发（`hosted-harness-session.ts` 中的 `clientId: randomUUID()`），随 attachment 返回，与 Broker 无关。Spring 把它保存在 `QwenHostedHarnessConnector.attachments` 的 `HarnessSessionRef` 上，并在每次调用 Harness 时带上。公开 API 从不暴露它，所以只用公开 API 的测试发不出这条命令。
- Spring 从不发送 `POST /session/:id/mcp/configurations`，显式替换仍是 Harness 私有命令，与 issue 的约束一致。自 #15119 起，`HostedHarnessClient` 会发送 Session 级 MCP 管理路由（`POST /session/:id/mcp/management`），但该路由在 Turn 进行中以 `hosted_turn_active` 拒绝，所以经 Spring 发出的变更不会落在被挂住的调用期间。FG13 的 Hook 门禁已经读取同一个 attachment 来调用 Harness 私有的 status 路由，本用例做法相同。
- 该路由只在 `mcpBusy`、`mcpRecovering` 或 `blocked` 置位时拒绝，Turn 进行中并不拒绝，所以替换可以落在一次被挂住的模型驱动 MCP 工具调用期间。
- Runtime 把替换作为一条新连接打开：更高的 `configRevision`、新的连接代、新的 stdio 进程。随后把旧的兄弟连接标为 `retiring`。有未决调用的兄弟连接要等该调用结束才关闭：`settled()` 在 retiring 连接的 `pending` 清空后关闭它。

### 用例

`HostedMcpStreamGapIT#runtimeConnectionReplacementDuringTheHeldCallKeepsBothStreamsOnMySql`，复用现有类与启动流程：

1. 发布修订 1，创建 Session，打开一个公开观察者和一个 WebShell 观察者，提交 `EXT_HOLD`。夹具把调用挂在修订 1 的进程上。切断两个观察者。
2. 以 Spring 的 attachment 发送修订 2 的 configure 命令，`expectedRevision: 1`。命令在调用仍被挂住时就已 settled。
3. 释放调用，等 Turn 结束，两个观察者各用自己的游标（`Last-Event-ID` 或 `afterSequence`）续传。
4. 提交 `EXT_REPLACED`。

用例断言：

- 每条路由的并集都是从序列 1 起的已提交账本，无缺口、无重复，并且恰好携带一次被挂住调用的结果。
- 替换启动了第二个 server 进程（修订 `[1, 2]`），提交了第二条已 settled、连接代更高的配置，公开 catalog 报告修订 2。此时修订 1 的进程仍然存活，副作用尚未发生。
- 被挂住的调用只应答一次，由它启动时所在的进程应答：模型看到 `EXT_MCP_1_EXT_HOLD`，副作用的 pid 是修订 1 的 pid。修订 1 的进程在调用排空后退出。
- 下一次调用跑在替换后的连接上：模型看到 `EXT_MCP_2_EXT_REPLACED`，副作用的 pid 是修订 2 的 pid。没有第三个进程启动，证明文件有两行。

### 变异见证

每个见证都改动该类运行的打包 bundle（`dist/`），两者均为红：

- **M1（Runtime）：** 即使兄弟连接仍有未决调用也关闭它。替换 settled 后立即在「revision 1 is retiring, not closed, while its call holds」处变红。
- **M2（Harness）：** 替换后保留该 server 的第一份 catalog（只在缺失时 `catalogs.set`）。在「Turn … expected COMPLETED」处变红：被挂住的调用仍只应答一次，但下一次模型请求前的 refresh 会重新 configure 过期的修订 1 catalog，Runtime 拒绝后 Turn 以 `Runtime MCP configuration failed.` 失败。

### 预算

在 Linux aarch64、JDK 21、MySQL 8.4.6 上实测：三次整类运行中本用例分别耗时 12.9 s、13.8 s、13.7 s，整类 4/4 全绿，分别为 143.3 s、144.6 s、144.4 s；单独运行（含冷启动）为 25.9 s。它比另外三个用例短，是因为它的第二个 Turn 会写入被切断客户端留下的半开 SSE 连接，Tomcat 30 s 的优雅关闭因此没有需要等待的请求。按类内最大耗时的 2 倍计预算：在 FG11d queue-one 用例（#15187）之上再加 28 s，健康总和由 10636 s 升至 10664 s，fork 由 11236 s 升至 11264 s。fork 加包裹共 11864 s，仍在 198 分钟的 Verify 步之内，余 16 s，job 上限不变。

### 不覆盖

- 未发生排空失败时被取代配置在关闭时的释放。FG12a 的 configure 替换用例（`HostedMcpReplyLossIT`）通过 Harness 关闭了一个替换过的 Session；retiring 连接排空失败时的关闭路径由下方跟进切片覆盖。

## 跟进：FG12e 剩余替换边界（#15750，2026-12-26）

在 `HostedMcpStreamGapIT` 中新增五条打包 Hosted 用例，补齐 #15750 中列出的全部 FG12e 剩余边界：

1. **经 Spring 的 Session 级 MCP 管理路由（#15119）（`sessionMcpManagementRouteRefusesDuringActiveTurnAndReplacesWhenIdleOnMySql`）：** `EXT_HOLD` 挂起期间，公开管理路由 `POST /v1/agents/sessions/{id}/mcp-management/commands`（`edit` 到修订 2）在 Spring 空闲门禁处以 `409 turn_active` 被拒，Harness 私有路由 `POST /session/{id}/mcp/management` 以 `409 hosted_turn_active` 被拒；两者均不启动修订 2、不改写 catalog，`EXT_HOLD` 仍在修订 1 上仅结算一次。Turn 结束 Session 空闲后，同一公开管理路由将管理修订推进到 1、排空并退出修订 1、将 catalog 更新为修订 2，并由修订 2 执行 `EXT_REPLACED`。
2. **原始 `mcp_operation` 在途时的替换（`replacementRefusedWhileRawMcpOperationIsInFlightOnMySql`）：** 通过 `POST /session/{id}/mcp/operations` 挂起原始 `resource_read`（`ext://hold`，置位 `session.mcpBusy = true`），验证 `POST /session/{id}/mcp/configurations` 返回 `409 hosted_mcp_operation_active` 且不启动修订 2；释放原始操作并确认其在修订 1 上结算一次后，重试替换成功并由修订 2 执行 `EXT_REPLACED`。
3. **retiring 连接未能排空（`retiringConnectionFailingToDrainKeepsReplacementHealthyAndBlocksCloseOnMySql`）：** 在挂起的 `EXT_HOLD` 期间，修订 1 派生脱离进程组的 `stdout-holder` 子进程继承 stdout 超过 5 s 排空窗口，同时修订 2 替换落地。`EXT_HOLD` 结算且修订 1 server 进程在 stdin 关闭后退出后，修订 2 仍保持健康并仅执行一次 `EXT_REPLACED`，而生命周期关闭的 `settle_resources` 以 `503 workspace_lifecycle_resources_unsettled` 拒绝，保留修订 1 为 `releasing`、Runtime 会话 `READY` 与存储持有者占位；直到子进程物理关闭 stdout 后重试 `settle_resources`，两条配置均转入 `released` 且存储持有者清零。
4. **非 stdio 传输（`streamableHttpReplacementDuringHeldCallKeepsBothStreamsOnMySql`）：** 在回环 `streamable-http` MCP 服务（`fixture-http` 修订 1 与 2）上运行挂起调用期间的替换与公开/WebShell 双流断流续传，零 stdio 进程启动，验证修订 1 的会话终止 `DELETE`（`terminateSession`）推迟到挂起调用排空之后才发送，且 `EXT_REPLACED` 落在修订 2 上。
5. **替换后的 Harness 重启（`harnessRestartAfterReplacementReloadsReplacementRevisionOnMySql`）：** 在修订 2 结算且修订 1 退出后 SIGKILL 并冷重启 Harness，验证冷加载遵守已提交的替换（`configRevision 2 / serverRevision 2`），复用持久化 worker 上存活的修订 2 连接而不回退到准入时的修订 1，公开 catalog 维持修订 2，并由修订 2 执行 `EXT_REPLACED`。

### 变异见证（M3–M7）

每条单守卫变异均直接作用于打包 bundle 产物（`dist/chunks/`），在真实 MySQL 8.0.46 上验证对应门禁变红后逐字节还原（SHA-256 核对一致）：

- **M3（`/session/:id/mcp/configurations` 的 `mcpBusy` 守卫）：** 去掉 `session.mcpBusy` 后，`replacementRefusedWhileRawMcpOperationIsInFlightOnMySql` 变红（`expected: 409 but was: 202`）。
- **M4（`drainConnection` 中的 `closeDone` 等待）：** 去掉 `await connection.closeDone` 后，`retiringConnectionFailingToDrainKeepsReplacementHealthyAndBlocksCloseOnMySql` 变红（`[undrained retiring predecessor stays releasing] expected: "releasing" but was: "drained"`）。
- **M5（`StreamableHTTPClientTransport` 的 `terminateSession()`）：** 跳过 `terminateSession()` 后，`streamableHttpReplacementDuringHeldCallKeepsBothStreamsOnMySql` 变红（`[revision 1 terminates its HTTP session after drain] Expecting actual: [] to contain exactly [1]`）。
- **M6（`HostedMcpSession.initialize()` 取最新配置记录）：** 将 `at(-1)` 改为 `at(0)` 后，`harnessRestartAfterReplacementReloadsReplacementRevisionOnMySql` 变红（冷加载回退到修订 1，导致 `Turn expected: "COMPLETED" but was: "FAILED"`）。
- **M7（`/session/:id/mcp/management` 的 `session.active` 守卫）：** 去掉 `session.active` 后，`sessionMcpManagementRouteRefusesDuringActiveTurnAndReplacesWhenIdleOnMySql` 变红（`expected: "hosted_turn_active" but was: "hosted_mcp_configuration_conflict"`）。

### 跟进预算

在 Linux x86_64、JDK 21、MySQL 8.0.46 上实测：五条新用例冷库运行耗时 `67.92 s`（9/9 整类运行 `171.38 s` 中类内热库合计 `45.33 s`）。按冷库耗时的 2 倍计预算（`+136 s`）：`hostedForkHealthySeconds` 由 `12531 s` 增至 `12667 s`，Hosted 共享 fork 由 `13431 s` 增至 `13567 s`，Verify 步由 `234 min` 增至 `237 min`（余 `53 s`），`hosted-harness-mysql` 作业上限由 `357 min` 增至 `360 min`（保持 33 分钟准备余量不变）。

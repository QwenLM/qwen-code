# Hosted MCP 故障门禁 FG12d：release 状态格

[English](2026-10-18-mcp-release-fault-gates-d.md) | [简体中文](2026-10-18-mcp-release-fault-gates-d.zh-CN.md)

## 问题与范围

issue #14447 是 #12380 的 Stage F 轮次 FG12：为 Hosted MCP 的两个域 `mcp_configuration` 与 `mcp_operation` 补故障门禁。FG12c 的重启矩阵延后了一格 **`harness-kill-releasing`**，因为继续 `${configurationId}:release` 需要 lifecycle v2 的 close 序列。本切片实现该格。

整仓 Spring/Broker 重启两格仍然拆出。整仓 Spring 重启会替换内存中的 `WorkspaceStorageGuard`，而该守卫在 storage holder 仍被占用时拒绝 `register`；重启后的 Spring 会在到达 Broker release 之前回答 `workspace_unavailable`，无法隔离 owner-release 恢复。FG12d 不新增只替换 Broker 的接缝，也不做可持久恢复的守卫，因此那两格继续阻塞（FG12c 决策 2）。

## 现状

- `HostedMcpRestartFaultGatesIT` 启动打包 Harness、durable worker、真实 stdio MCP server、MySQL、Broker 前置代理与 lifecycle v2；FG12c 的五格已绿。
- lifecycle v2 的 close 序列是 `effects` → `prepare_resources` → `settle_resources`。`HostedMcpSession.closeResources` 在查询或派发 `${configurationId}:release` **之前**提交 `releaseState: releasing`；只有 release settled 之后，它才提交 `drained`、释放 owner 并标记 `released`。
- release 派发合法地先回答 `running`；后续 `mcp-status` 查询把它解析为 `settled`。因此替换 Harness 是通过查询原 operation id 续跑，而不是新造一个 release。

## 门禁账本

| Case                     | 注入                                                                                                | 期望                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------ | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `harness-kill-releasing` | 在 `releaseState: releasing` 已提交、且 `mcp-release` 派发被 Broker 代理持住时 SIGKILL 打包 Harness | 替换 Harness 加载同一 `runtimeSessionId` 与同一 lifecycle claim；按原 id 查询并完成 `${configurationId}:release`；恰好一次 `mcp-release`；没有第二次 `mcp-configure` 或 `mcp-invoke`；最终 `releaseState` 只在线上应答 settled 之后才为 `released`，绝不伪造 settled。结论性的 `mcp-status` 应答被持在代理内：它被扣住期间记录保持 `releasing`、`settle_resources` 尚未应答；只有应答交付之后才出现 `drained`/`released`。 |

## 决策

1. **扩展现有类，不新增类。** 该格复用 FG12c 的 boot 与夹具，因此“新增一个类”的 fork 预算六处账目不变。证据按 case 分目录：FG12c 留在 `target/fg12-cases/fg12c/`，FG12d 落在 `target/fg12-cases/fg12d/`。
2. **直接驱动 lifecycle v2。** Java 协调器不是本门禁的主体。测试用 `beginWorkspaceLifecycle(..., protocolVersion = 2)` 准入一个 CLOSE 操作并 claim 它，然后用同一 authority 依次发送三个阶段；在 `effects` 之后，它通过更新 `ma_session_head.phase` 代替协调器完成 DRAINING 迁移；协调器的 effects receipt 与时间戳未覆盖（协调器不在范围内）。
3. **持住 release 派发，在 `releasing` 之后杀进程。** 代理在转发前停住 `mcp-release`；测试先断言数据库记录为 `releasing` 且派发在飞，再 SIGKILL Harness。放开 hold 后，原派发到达 Runtime 并登记该操作，替换 Harness 的查询才有可结算的对象。
4. **带原 claim 重载。** load 携带 `lifecycleProtocolVersion: 2` 与原 `{operationId, claimGeneration}`；替换 Harness 在 release 仍为 `running` 时有界重试 `settle_resources`，settled 查询后提交 `drained`/`released`。
5. **先断言线上序列，再断言状态。** 恰好一次 `${configurationId}:release` 的 `mcp-release`、至少一次同 id 且 settled 的 `mcp-status`（有界重试可能发多次）、基线之后没有 `mcp-configure`/`mcp-invoke`、一次 `mcp.start`、`runtimeSessionId` 不变。只有该序列成立后才断言 `releaseState: released`。若 release 始终不 settle，路由回答 503，记录停在 `releasing`/`drained`；有界重试会失败，而不是接受伪造的 `released`。
6. **结论性应答用 hold 见证，不做事后推断。** 线上出现一次 settled 查询只能说明该应答存在过，不能说明状态等到了它。代理因此在 Broker 产出 settled `mcp-status` 之后扣住这条应答；扣住期间测试断言记录仍为 `releasing`、close 路由尚未应答，放开后才期待 close 完成且记录为 `released`。release 派发本身不能作为见证：它合法地先回答 `running`。

## 夹具设计

- 复用现有 rig：打包 Harness（`hosted-harness` profile、lifecycle v2 环境）、durable worker、`hosted-mcp-fault-process.mjs`、MySQL、Java Broker 代理与 lifecycle v2。
- 测试直接种 session 行，因此在准入 close 前把 `ma_session.tool_profile` 钉成 `hosted-workspace-mcp/1`；生产中的 Harness create 路由做同样的事。
- 代理除 hop-by-hop 头外全量透传，因此 `X-Qwen-Lifecycle-Operation-Id` 与 `X-Qwen-Lifecycle-Claim-Generation` 能到达 Broker；不新增 lifecycle 头白名单。
- 证据：`target/fg12-cases/fg12d/<tenant>/` 下的 `proxy.json`、`wire.json`、`harness.log` 与 `processes.jsonl`。workflow 已上传 `target/fg12-cases/`，新子目录自动包含。

## 预算

`hosted-harness-mysql` profile 现在只在 MySQL 上运行。下文中的 MariaDB 10.11 耗时为历史测量结果。

不新增类，因此六处 fork 账目不变：类 `@Timeout` 600 s、共享 healthy 与 CI fork（当前值见 `hosted-process-ci.test.js`）及其字面钉点、本地 `hosted-mcp-gates` profile（`**/HostedMcp*IT.java`）、workflow 注释、artifact 根 `target/fg12-cases/`。

JDK 21 实测（加入应答 hold 之后）：六格整类在 MySQL 8.0.46 上 32–37 s（两次）、在 MariaDB 10.11 上 40.5 s，release 格 6.0–7.0 s。FG12c 的 49 s 余量本就按 2×（约 98 s）预算，整类仍在该余量内；共享 healthy 和 CI fork 均不动。#14618 合入后，MySQL 和 MariaDB 均通过了 schema 校验。现在 hosted profile 只校验 MySQL。artifact 根已覆盖 `fg12d`，无需改上传路径或元测试。

## 验收

- `mvn -q -DskipTests test-compile checkstyle:check` 干净。
- `HostedMcpRestartFaultGatesIT` 的六个用例在 JDK 21 和 MySQL 8.0.46 上全部通过。新用例在杀进程前先自证注入（数据库 `releasing` 与在飞的 `mcp-release`）。
- `fg12d` 证据显示一次 `mcp-release`、至少一次同 id 且 settled 的 `mcp-status`、一次 `mcp.start` 与一次 `mcp.exit`、最终 `released`，且没有第二次 configure/invoke。
- settled 的 `mcp-status` 应答被扣住期间，记录仍为 `releasing`、`settle_resources` 尚未应答；两者只在应答交付后才推进。
- 本切片不跑 TS 变异见证（按 FG12d 任务书）。剩余风险：绿依赖 release 在 60×1 s 重试窗口内 settle；更慢的 Runtime 会让门禁变红，而不是带着未结算记录变绿。
- 整仓 Spring/Broker 重启在 `WorkspaceStorageGuard` 拒绝被占用 storage 期间继续拆出，不用第二套 rig 伪造。

## 待决问题

- 在 release 派发到达 Runtime **之前**杀进程，会走“同 operation id 重派发、查询未命中”的分支。本门禁故意让原派发落地以钉住查询路径；pre-dispatch 变体是后续候选。

## 后续格：派发前取消

#14880 第 2 项要求一个派发前取消：取消到达时 `mcp_operation` 处于 `run.execution = intent`，结算为 `not_started_proven` 且零副作用。该项记录说，由于公开路由会直接开始派发，没有种行 helper 就到不了这个窗口。实际上通过受支持的路由就能到达：`invoke()` 先提交 `intent`，再 acquire owner（`POST …/tool-sessions:acquire`），之后才提交 `dispatch_started`。cancel 路由不受在飞 invoke（`mcpBusy`）阻挡，派发前取消分支也从不联系 Broker。

| Case                     | 注入                                                                                                                          | 期望                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cancel-before-dispatch` | 目标 `mcp_operation` 在库中仍为 `intent` 时，代理扣住到达的第一个 owner acquire；测试经 `…/mcp/operations/{id}/cancel` 取消它 | invoke 仍被扣住时，cancel 已回答 `settled` + `managed_mcp_cancelled`；记录为 `cancelled`/`not_started_proven`、`cancelRequested: true`、无 `resultRef`。放开 acquire 后，原 invoke 回答同一视图，同 id 重试与 status 读取亦然。被扣的 acquire 之后没有任何 MCP 控制请求（`mcp-invoke`、`mcp-cancel`、`mcp-status`）到达 Broker，fixture 不记录副作用，也没有第二个 server 启动。 |

决策：

1. **扣 acquire，不种行。** 种一条 `intent` 行会绕过记录写入方与 authority 的 revision 链，而它们正是被测代码。扣 acquire 让每次写入都由 Harness 完成；代理只读取库中记录来决定扣哪一次 acquire。intent 提交之前 `refresh()` 发出的 acquire 会放行；hold 只生效一次，所以（若派发前分支被删）cancel 需要的 acquire 会被转发。
2. **断言被扣 acquire 之后的线上序列。** 即使续跑的 invoke 忽略本地证明、转而询问 Runtime，它仍会回答 `managed_mcp_cancelled`，因为 `accept()` 会先重读记录。只有"被扣 acquire 之后没有 `mcp-status`"能抓住这一点，所以门禁断言其后完全没有 MCP 控制请求。

变异见证，每个都重建进该格实际运行的 bundle（`hosted-mcp-session.ts`）：

| 变异 | 改动                                       | 结果                                                                                                                       |
| ---- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| M1   | `cancel()` 跳过其 `intent` 分支            | 红：cancel 去 acquire，发出 Runtime 从未登记过的原生 `mcp-cancel`，回答 `outcome_unknown` 而不是 `managed_mcp_cancelled`。 |
| M2   | `invoke()` 在 owner acquire 之后不重读记录 | 红：在已取消记录上提交过期的 `dispatch_started` 被拒，续跑的 invoke 回答 503。                                             |
| M3   | `invoke()` 重读记录但忽略本地证明          | 只在线上序列变红：续跑的 invoke 仍回答 `managed_mcp_cancelled`，但被扣 acquire 之后出现了 `mcp-status`。                   |

每个变异都重建进 `dist/cli.js` 并只跑该格；之后重建的未变异对照为绿。

预算：该格在八格整类运行（94.5 s，JDK 21、MySQL 8.4.6、Linux aarch64）中实测 9.1 s，按 2× 计入共享 healthy 18 s（9871 → 9889 s），因此 `hosted-harness-mysql` fork 移到 10489 s，185 分钟的 Verify step 仍能包住（fork 加包裹共 11089 s）；job 上限保持 288。`hosted-mcp-gates` 的 1200 s profile 与 artifact 根 `target/fg12-cases/fg12d/` 不变。

未覆盖：configuration 的派发前取消（configuration 只在关闭期间由 `reconcileEffects()` 取消）与 MCP 工具调用（工具调用走普通工具生命周期，不经 `mcp_operation`）。

## 后续格：跨 Spring 重启的 R1-1

#14880 第 3 项，也是 #14447 FG12d 行里的 R1-1 那一格：在一次 lifecycle v2 关闭中，drain 回执提交之后，owner 释放在到达 Broker 之前被拒；随后通过重启 Spring 替换 Broker。#13109 的真实栈轮次记录过：此后 detach 每次都回答 503、storage holder 一直保留，因为重启后的 Broker 以 `runtime_reconciliation_required` 拒绝释放。

**记录在案的阻塞点在 rig，而不在守卫。** 上文"问题与范围"和 FG12c 决策 2 记录说：整仓 Spring 重启会重新登记 storage，而 `WorkspaceStorageGuard` 在 holder 仍被占用时拒绝登记。生产环境启动时从不重新登记：`register` 是运维步骤（`WorkspaceStorageRegistrationMain`），登记记录在 `ma_storage_owner` 中，挂载根来自配置。这次拒绝来自 IT 自己的 `startSpring()`，它每次启动都会登记 storage 并插入 Workspace 行。改为只种一次，就能在不改产品代码的前提下做到重启。

**R1-1 在 `main` 上已不再复现。** 被替换后的 Broker 没有该 Session 的本地上下文，所以 Harness 的重试会走到 `releasedSession`。此时 Session 行仍为 READY，binding 仍为 READY 且 generation 相同，lifecycle v2 关闭也已把 Harness 标为 draining。#13673 在这条路径上加的分支（`RuntimeBrokerService` 中 managed-context 的 `releaseSavedSession` 分支）会直接释放已保存的 Session。因此 #13109 评审建议的重试（先 acquire 再 release）对这条路径已无必要。

| Case                              | 注入                                                                                                                                 | 期望                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owner-release-refused-restarted` | `prepare_resources` 之后，代理在转发前以 503 拒绝 owner 释放（`POST …/tool-sessions/{id}:release`）；随后重启 Spring 及其内嵌 Broker | 被拒的 `settle_resources` 回答 503 `workspace_lifecycle_resources_unsettled`，此时记录为 `drained`、holder 仍占用、binding 与 Runtime Session 为 READY；重启不改变其中任何一项。之后有界重试 `settle_resources` 成功；重启后代理恰好只看到一次调用，即 owner 释放，回答 200，没有 acquire，也没有任何 MCP 控制。holder 清空，记录为 `released`，Runtime Session 为 RELEASED；`mcp-release`、`mcp.start`、`mcp.exit` 各一次。 |

决策：

1. **在 JVM 内重启，而不是杀掉 JVM。** Broker 的 `close()` 只取消内存中的工作、不写库，durable local provisioner 关闭时也不会终止 worker，所以重启后的 Broker 看到的库状态和存活 worker，与被杀掉的 Broker 留下的完全相同。这正是 R1-1 所需的状态；单独起一个控制面 JVM 只会多一个夹具，不会改变这一点。
2. **只重试仍未激活的写者，并钉住线上序列。** 该类的写者租约（30 s，见"写者租约"）长于约 3 s 的重启，所以重启后的第一次尝试通常就能结算。如果某次尝试到达时 Harness 的 Session 写者仍未激活，路由会回答 `workspace_lifecycle_resources_unsettled`。循环只重试这个错误码和 `hosted_turn_active`，这个集合就是记录在案的约定。重启后的线上断言是精确的（只有一次 owner 释放，回答 200），因此即使出现未结算的尝试，它也不得到达 Broker。这项覆盖是机会性的：未激活状态是客户端自己的写者授权，测试无法从数据库强制制造；而 `DRAINING` 下带 claim 的续租会接受已过期的租约行。在 #15068 之前使用 3 s 租约时，未结算的首次尝试才是常见路径。

变异见证：关掉 #13673 的分支（`if (false && record.isActive() && …isManagedContext() …)`）后，该格变红：每次重试都会转发 owner 释放，重启后的 Broker 回答 503，holder 一直被占用，正是 #13109 记录的 R1-1 症状。共 3 次运行，全部在恢复断言处变红；恢复后的对照为绿。

预算：该格在九格整类运行（103.4–103.8 s，两次，JDK 21、MySQL 8.4.6、Linux aarch64）中实测 11.4–11.9 s，单独连续运行 5 次均通过。按 2× 计入共享 healthy 24 s（10050 → 10074 s），因此 `hosted-harness-mysql` fork 移到 10674 s，188 分钟的 Verify step 仍能包住（fork 加包裹共 11274 s，余量 6 s）；job 上限保持 291。下一个加入该 fork 的格必须同时提高 Verify step 与 job 上限。

未覆盖：在 owner 释放过程中杀掉 Broker（请求已到达 Broker，但它在应答前死亡）、`drained` 之前的 Spring 重启（FG12c 拆出的 Spring 格；同样的"只种一次"改动可以解开它们）、以及跨主机恢复。

## 写者租约

v2 关闭被准入之后，store 会 fence 普通写者续租，而 Harness 要等第一个 lifecycle 阶段到达时才会带 claim 续租（#15011）。客户端每半个租约续一次，所以在 3 s 租约下，一次被 fence 的续租最多只留给 claim 1.5 s。claim 若晚于此到达，`effects` 会在路由层以 `hosted_lifecycle_recovery_required`（503）失败；store 层的原因是 "The Managed Session writer grant is stale or unavailable."。一个重复执行关闭前置的探针在一台主机上的 75 次前置中观察到 3 次，在另一台主机上的 150 次中为 0 次。在第一次带 claim 的续租之前注入 2.5 s 间隔时，3 s 租约在一轮中 6 次失败 4 次、另一轮 6 次失败 3 次，30 s 租约两轮都没有失败。

因此该类的每个用例都使用 30 s 写者租约，包括 `harnessKillDuringReleaseResumesTheOriginalReleaseOnMySql`：它的关闭前置在 Harness 被杀之前、仍存活时执行。被杀的 Harness 无法释放租约，所以 `killHarness()` 会在数据库中把该写者持有的租约置为过期，并断言确实找到了一条、且其中没有一条仍然有效。这代替了等待租约过期，让替换的 Harness 可以立即接管；更新只针对死掉的写者，不会影响其他写者的租约。生产环境中的这个窗口本身在 #15011 跟踪。

使用全类统一租约后，在 JDK 21、MySQL 8.4.6、Linux aarch64 上复测：整类两次 9/9 通过（104.4 s 与 105.9 s）。R1-1 格耗时 10.8–11.4 s，此前记录为 11.4–11.9 s；其余用例都在原有区间内，因此上文的预算条目仍然成立。这两次运行早于按写者限定的置过期；改为按写者限定后，整类再次 9/9 通过（104.8 s；再加上租约已失效的检查后为 107.8 s），杀 Harness 的用例耗时 11.9–13.4 s。置过期由断言钉住，而不是靠耗时推断：没有它，每个杀 Harness 的用例仍会通过，但要先等满 30 s 租约（评审运行中每个用例约慢 27 s）。

`HostedMcpStoreFaultGatesIT` 不在这次改动范围内，仍暴露在这个窗口下：它有三个格在 3 s 写者租约下跑同样的关闭前置（`prepareClose()`：先 `admitClose`，再在存活的 Harness 上执行 `effects`），且没有测量过。它的五处杀 Harness 都不做置过期，所以那里若改用更长的租约，必须同时带上同样的死写者置过期，否则每个杀 Harness 的用例都要等满租约。这一残留记录在 #15011。

## 后续格：两个 server 时首次 release 被拒

#15750 承接的 FG12d 格：Session 配置两个 server 时，第一次 `mcp-release` 在转发前被拒。现有 `firstReleaseRefusedBeforeForwardingResumesUnderTheSameId` 只覆盖一个 server；本后续格复用同一夹具，不新开类。

| 用例                                | 注入                                                                                                                                                                                              | 期望                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `first-release-refused-two-servers` | Session pin `fixture` revision 1 与 `fixture2` revision 3；worker MCP 配置只为该用例加入 `fixture2` revision 3。`prepare_resources` 之后，proxy 在转发前拒绝下一次 `mcp-release`；settle 路由重试 | 第一个配置的 release 返回 503，并以同一个 `${configurationId}:release` id 重试；随后第二个配置以自己的 id 释放。恰好三个 release 控制（503、同 id 200、另一个 id 200），两个配置都 `released`，两个 fixture server 都退出（`mcp.start` revision 1 与 3，两次 `mcp.exit`），baseline 之后没有 `mcp-configure`/`mcp-invoke`。 |

决策：

1. **同一类，按用例配置。** `HostedMcpRestartFaultGatesIT` 只在该方法的 boot 中加入 `fixture2`；`baseline(session, 2)` 等待两个配置 settled。不新开类、不新增 profile，产物根仍是 `target/fg12-cases/fg12d/`。
2. **两个 pin，两个配置。** Session 的 `mcpServers` 带 `mcpPin(1)` 与 `mcpPin("fixture2", 3)`；Harness 为每个 server 安装一个配置。revision 3 把第二个 server 的 fixture 事件与 `fixture` 的 revision 1 区分开。
3. **同 id 重试是承重断言。** 第一个 503 与随后的 200 带同一个 `${configurationId}:release` id；第三个 200 带另一个配置的 id。只有第一个配置 settled 之后才会到达第二个配置。

变异见证：在打包 CLI 的副本中让 `drainConfigurations` 只遍历 `configurations.slice(0, 1)`。两个 server 的用例在 `settle must complete` 处变红，因为第二个配置保持 active；一个 server 的用例仍绿，因此是这个用例钉住了第二个配置。还原后的 bundle 复绿。

预算：两个 server 的用例在 JDK 21、MySQL 8.4.6、Linux x86_64 上单独实测 16.16–16.24 秒（两次），十用例整类 81.6 秒。按 2× 记 32 秒加入共享健康总和（11504 → 11536 秒），`hosted-harness-mysql` fork 移到 11536 秒，Verify 步骤移到 203 分钟（含 wrap 共 12136 秒），job 上限移到 326（293 + 33）。`hosted-mcp-gates` profile 与产物根不变。

## 后续格：工具结果未知时 detach 被拒

#15750 的 FG12d 行还要求：工具结果未知时 detach 必须被拒。本类已有的 unknown 结果用例（`stdioKillDuringRequestSettlesOutcomeUnknownOnMySql` 与 `workerKillDuringOperationSettlesOutcomeUnknownOnMySql`）只停在 unknown；本后续格在记录处于 `recovery_blocked` / `outcome_unknown` 时调用 Harness 的 detach 路由。

| 用例                            | 注入                                                                                                                            | 期望                                                                                                                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `detach-refused-unknown-result` | 通过私有路由发起 `ext://hold` 原始操作；杀掉 stdio fixture；等 `outcome_unknown` / `recovery_blocked`；POST Harness detach 路由 | detach 返回 409 `hosted_turn_active` 或 503 `managed_session_close_failed`（close 捕获 MCP recovery 错误）；没有 `mcp-release` 控制；操作保持 unknown；Session 保持 attached、可重开 |

决策：

1. **以 Harness detach 路由为门禁。** 控制面 lifecycle close 已由 R1-1 与两 server 用例覆盖；本格直接调 `POST /session/{id}/detach`，即生产 detach 到达 `HostedMcpSession.close()` 的路径。
2. **unknown 是永久的，不是定时窗口。** 带 `ext://hold` 读在飞时杀掉 stdio fixture，操作只能由原 Runtime 代的确定性应答结算；detach 没有可赛跑的窗口。
3. **拒绝码取自已记录的关闭应答。** 测试接受 409 `hosted_turn_active`（MCP busy/recovering）与 503 `managed_session_close_failed` / `hosted_mcp_recovery_required`；拒绝 200/204，并断言没有 release 控制、记录仍是 unknown。

变异见证：在打包 CLI 副本的 close 路径中把 `session.mcp?.close()` 包进 `try { … } catch {}`；detach 返回 204，用例在状态断言处变红。还原后的 bundle 复绿。

预算：该用例在 JDK 21、MySQL 8.4.6、Linux x86_64 上两次实测取最慢 27.4 秒（27.4/17.4），按 2× 记 55 秒。`hosted-harness-mysql` fork 移到 11591 秒，Verify 移到 204 分钟，job 上限移到 327（294 + 33）。

## 后续格：stopped worker 的 lifecycle-v2 close

#15750 的 FG12d 行还要求一格遇到**已停 worker** 的 lifecycle-v2 close，及其 stop proof。R1-1 格在 worker 存活时替换 Broker；本格保留 Broker，在配置已 drained 之后杀掉 durable worker，因此 close 只能凭原 worker 持久化的 stop receipt 完成。

| 用例                              | 注入                                                                                                                                                                                                                                                       | 期望                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `close-stopped-worker-stop-proof` | 把 v2 close 驱动到 `prepare_resources`；在转发前拒绝第一次 owner release，让配置在 worker 存活时提交 `drained`；SIGKILL durable worker；下一次 settle 被拒；在同一 claim 下执行协调器的 MCP recovery 臂（`recoverStoppedWorkspaceResources`）；重试 settle | 第一次 settle 答 503 `workspace_lifecycle_resources_unsettled`，记录 `drained`、一个 `mcp-release`、一个 `mcp.exit`。kill 后的 settle 同样答 503。recovery 退休 binding：`binding_state` `RELEASED` 且持久化了 `drain_receipt_json`，其 `bindingId`/`generation` 与退休行一致，Runtime Session `RELEASED`、storage holder 清空。重试的 settle 答 200，配置 `released`。kill 之后每个代理调用都是 owner release（无 acquire、无 MCP 控制）；恰好一个 `mcp.start`，没有替换 worker。 |

决策：

1. **worker 死在 `drained` 之后，而非之前。** 配置仍 `active` 时杀 worker，留下的是无法派发的 `mcp-release`——那是 detach-unknown 格已门禁的未知/受阻形态。stop-proof 路径属于 release：配置在活 worker 上 drain，然后 close 必须在没有 worker 的情况下退休 binding。
2. **stop proof 就是持久化的 drain receipt。** recovery 臂观察到原 worker 缺失且 loss evidence 匹配，先 durable stop、持久化 receipt，**然后**才释放 session 行（`releaseStoppedSession` 拒绝空 receipt）、清空 storage holder（`releaseRetiredHolders` 只凭持久化 receipt 清空）。用例读取 `ma_runtime_binding.drain_receipt_json`，把它的 `bindingId`/`generation` 与退休行比对；没有 receipt 的 `RELEASED` 就是伪造的退休。
3. **测试代打协调器的 recovery 触发。** `SessionLifecycleCoordinator` 在 MCP profile 的 Harness settle 失败时执行 `recoverStoppedWorkspaceResources`；本格以已准入 close 的 `{operationId, claimGeneration}` 调用同一个 embedded-Broker 臂，正如它用 SQL 更新代打 DRAINING 围栏。协调器的触发逻辑不是被测对象——Broker 的 drain 与 stop-proof 机制才是。这把本切片「直接驱动 lifecycle v2」的决策扩展到 Harness 独自无法完成的这一个阶段。
4. **不与死进程交换。** kill 之后代理只看到 owner release：受阻 settle 的 503 与重试 settle 的 200。recovery 在 JVM 内。不得有 acquire 或 MCP 控制越过，也不得出现第二个 `mcp.start`。

变异见证：在 `drainClaimedBinding` 的 absence 臂跳过 `renewal.persistDrainReceipt(proof, authority)`。recovery 随即在 stop-proof 步骤失败（`Original drain claim expired`），用例在 binding 断言之前报错；还原后的文件逐字节一致（sha256 校验），用例复绿。

预算：用例在 JDK 21、MySQL 8.4.6、Linux x86_64 上单独测得 33.09 s 与 27.16 s（变异还原后的运行 18.21 s）；十二用例整类 152.9 s。按最坏 33.1 s 的 2× 计 67 s 加入共享健康总和（11591 → 11658 s），`hosted-harness-mysql` fork 移至 11658 s，Verify 步骤移至 205 分钟（fork 加 wrap 共 12258 s，余 42 s），job 上限移至 328（295 + 33）。

## 后续格：空闲或 `drained` 前重启 Spring/Broker，以及 `drained` 后击杀 Harness

#15750 的 FG12c 与 FG12c/d 行承接了 #14990 一次播种 `startSpring()` 改动后已解锁的其余重启与击杀组合：在 MCP Session 空闲时重启 Spring 及其内嵌 Broker、在 lifecycle-v2 释放提交 `drained` 之前重启它们，以及在提交 `drained` 之后、owner release 成功之前 SIGKILL Harness。

| 用例                         | 注入                                                                                                                                                                                                                            | 期望                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spring-restart-idle`        | `baseline` 之后，在活跃 MCP Session 空闲时重启 Spring 及其内嵌 Broker；随后执行一次原始 `resource_read`（`ext://proof`）并完成 lifecycle-v2 close                                                                               | 重启 Spring 不改变任何 Runtime 行、storage holder 或 stdio 进程（`mcp.start = 1`、`mcp.exit = 0`）。随后的 `resource_read` 在原 binding 与原 generation 上完成，仅有一次 `mcp-invoke`、零次 `mcp-configure`、不启动第二个 server；close 将原 binding 退休为 `RELEASED` 并清空 storage holder。                                    |
| `spring-restart-releasing`   | 将 lifecycle-v2 close 驱动到 `prepare_resources`；在转发前拒绝第一次 `mcp-release`，使 `releaseState` 持久化为 `releasing` 且 `mcp.exit = 0`；重启 Spring/Broker；重试 `settle_resources`                                       | 重启后记录仍为 `releasing` 且 holder 仍在位。重试 `settle_resources` 先查 `${configurationId}:release` 的 `mcp-status`，再以同一操作 id 重发 `mcp-release`（先 `503` 后 `200`），stdio server 物理退出一次，storage holder 清空，原 binding/generation 退休为 `RELEASED` 且 `releaseState = released`。                           |
| `harness-kill-after-drained` | 将 lifecycle-v2 close 驱动到 `prepare_resources`；以 503 拒绝第一次 owner release（`POST …:release`），使 `releaseState` 提交为 `drained` 且 holder 仍在位；SIGKILL Harness；在同一 close claim 下重载；重试 `settle_resources` | 击杀 Harness 后记录保持 `drained`、Runtime Session 保持 `READY`。重载之后代理在击杀后仅看到一条请求——返回 `200` 的 `POST …:release`——没有 acquire、没有 `mcp-configure`、没有 `mcp-invoke`、没有 `mcp-status`，也没有第二次 `mcp-release`。holder 清空，原 binding/generation 转为 `RELEASED`，`releaseState` 提交为 `released`。 |

决策：

1. **直接扩展 `HostedMcpRestartFaultGatesIT`，不新建测试类。** 三格共用现有的 Broker 代理、durable worker、一次播种的 `restartSpring()` 与 `killHarness()`/`reload()` 夹具；两条 Spring 重启格的证据落在 `target/fg12-cases/fg12c/`，`drained` 后击杀 Harness 格落在 `target/fg12-cases/fg12d/`。
2. **用转发前拒绝 `mcp-release` 钉住 `drained` 之前的边界。** 在转发前拒绝 `mcp-release` 能确定性地把 `releaseState = releasing` 落盘，同时保持 stdio server 仍在运行（`mcp.exit = 0`），与 R1-1（`drained` 之后重启 Spring）边界清晰分离。
3. **对 `drained` 后击杀 Harness 的网络线序做精确断言。** 从 `drained` 重载必须跳过 `drainConfigurations`、只发 owner release。断言击杀后的代理记录仅含唯一一条 `POST …:release`，可立即捕获任何多余的 acquire、status 查询或重复 `mcp-release`。

变异见证：移除 `HostedMcpSession.drainConfigurations`（`packages/serve/src/hosted-mcp-session.ts`）中的 `if (configuration.releaseState === 'drained') continue;` 守卫并重新打包 `dist/cli.js`。`harnessKillAfterDrainedResumesOwnerReleaseOnceOnMySql` 变红失败（`the replacement Harness finishes the owner release` 在 30 次重试内无法结算）；逐字节还原 `hosted-mcp-session.ts`（sha256 校验一致）并重建 bundle 后，三个用例全部复绿。

预算：三个用例在 JDK 21、MySQL 8.0.46、Linux x86_64 上冷表首轮实测 54.01 s（`34.348 s`、`10.742 s`、`8.193 s`），变异还原后暖库复测 32.29 s（`15.626 s`、`8.800 s`、`7.528 s`）。按最坏 54.01 s 的 2× 计 109 s，`hostedForkHealthySeconds` 由 `12274` 移至 `12383`，`hosted-harness-mysql` fork 由 `13174` 移至 `13283`，Verify 步骤由 `230` 移至 `232` 分钟（较 `fork + 600 s` 余 `37 s`），job 上限由 `353` 移至 `355`（`322 + 33`）。

## 后续格：server 持有继承的 stdout 超过 5 s drain

#15750 的 FG12d 表格还余留一格此前仅有 TypeScript 单测钉住的 drain 边界：stdio MCP server 的独立子进程持有继承的 stdout 管道超过 Runtime 的 5 s drain 超时窗口。

| 用例                     | 注入                                                                                                                                                                                                    | 期望                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `inherited-stdout-drain` | `baseline` 之后执行一次原始 `resource_read`（`ext://hold-stdout`），派生一个继承 stdout 且不写入数据的独立孙进程；将 lifecycle-v2 close 驱动至 `settle_resources`，持住期间重试一次，再释放孙进程并重试 | stdio server 自身退出（`mcp.exit = 1`），但孙进程仍持住 stdout 超过 5 s drain 窗口。两次 `settle_resources` 均返回 HTTP 503（`workspace_lifecycle_resources_unsettled`），网络线序为 `${configurationId}:release` 记录 `outcome_unknown`（`managed_mcp_drain_unknown`），`releaseState` 保持 `releasing`，binding 保持 `READY`，storage holder 保持 `1`，零次 owner release。孙进程退出并关闭管道后，再次重试 `settle_resources` 仅通过 `mcp-status` 解析原 `${configurationId}:release`（不再派发新的 `mcp-release`），执行唯一一次 owner `POST …:release`（`200`），将原 binding/generation 退休为 `RELEASED`，清空 storage holder，并提交 `releaseState = released`。 |

决策：

1. **直接扩展 `HostedMcpRestartFaultGatesIT` 与 `hosted-mcp-fault-process.mjs`。** 不新建测试类或 profile，证据落在 `target/fg12-cases/fg12d/`。`ext://hold-stdout` 以 `stdio: ['ignore', 'inherit', 'ignore']` 派生同一夹具脚本的独立 `stdout-holder` 子进程，使其位于 stdio launcher 进程组之外、不破坏 JSON-RPC 帧格式，并在测试写入释放标记文件时（或达到 120 s 安全上限 / `@AfterEach` 清理时）干净退出。
2. **同时验证首次 5 s 超时与窗口内重试。** 在孙进程仍持住 stdout 时重试 `settle_resources`，证明 Runtime 始终在原 `${configurationId}:release` id 下保持 `outcome_unknown`，既不伪造新的 release，也不提前提交 `drained`。
3. **验证迟到的物理关闭仅经 status 查询完成结算。** 孙进程退出后，`connection.closeDone` 在内存中结算原 `${configurationId}:release` 操作，因此最后一次 `settle_resources` 通过 `mcp-status` 直接完成，不再增加任何 `mcp-release` 派发。

变异见证：移除 `ManagedMcpRuntime.drainConnection`（`packages/serve/src/managed-mcp-runtime.ts`）中的 `await connection.closeDone;` 守卫并重新打包 `dist/cli.js`。`serverHoldingInheritedStdoutPastDrainSettlesAfterPhysicalCloseOnMySql` 变红失败（`[timed-out drain must keep releaseState releasing] expected: "releasing" but was: "drained"`）；逐字节还原 `managed-mcp-runtime.ts`（sha256 校验一致）并重建 bundle 后，用例复绿。

预算：用例在 JDK 21、MySQL 8.0.46、Linux x86_64 上冷表首轮实测 29.21 s，变异还原后暖库复测 24.97 s。按最坏 29.21 s 的 2× 计 59 s，`hostedForkHealthySeconds` 由 `12472` 移至 `12531`，`hosted-harness-mysql` fork 由 `13372` 移至 `13431`，Verify 步骤由 `233` 移至 `234` 分钟（较 `fork + 600 s` 余 `9 s`），job 上限由 `356` 移至 `357`（`324 + 33`）。

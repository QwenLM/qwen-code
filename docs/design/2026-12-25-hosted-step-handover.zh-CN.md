# 在两步之间交接运行中的 Turn

[English](2026-12-25-hosted-step-handover.md) | [简体中文](2026-12-25-hosted-step-handover.zh-CN.md)

状态：已实现，2026-12-25：两步之间的 Turn 见 [#22428](https://github.com/QwenLM/qwen-code/pull/22428)，等待用户的 Turn（第 3.8 节）在当前分支。基线：`main` 的 `0822ae4e22`，第 1 节描述的是基线行为。本设计在只处理空闲 Session 的 [2026-12-24-hosted-drain-hook-mcp-handover](2026-12-24-hosted-drain-hook-mcp-handover.zh-CN.md) 基础上扩展，并复用 [2026-11-16-managed-stateless-harness](2026-11-16-managed-stateless-harness.zh-CN.md) 的收尾流程。

## 1. 问题与现状

Harness 收到 SIGTERM 后停止接收新工作，把空闲的 Session 交接给其他 Harness，并等待运行中的 Turn，直到退出等待上限（`QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS`，默认 45 秒）。到达上限时进程退出。

- **超过上限的 Turn 会被切断。** 一个 Turn 由多步组成：每步是一次模型请求，加上它要求执行的工具。一步很短，但一个 Turn 可能有几十步，运行很多分钟。调大上限只对能在上限内结束的 Turn 有用，而且每次发布都会变慢。
- **被切断的 Turn 按崩溃恢复。** 下一个 Harness 要等旧租约到期；如果当时有模型请求或 Shell 命令正在执行，也不是每种情况都能接管。
- **还有两类空闲 Session 会让退出等满上限。** 跑过 Shell 的 Session 会保留输出发布器（`session.shell.publisher`），`releaseIdleOwner` 把它算作占用。公开 Shell profile 带 MCP 的 Session 则被一条单独的规则拒绝。在 `main` 的 `4e03a329d6` 上以 20 秒上限实测：所有 Turn 在 SIGTERM 后约 7 秒就已结束，进程仍到 20.0 秒才退出。

两步之间没有任何正在执行的工作：工具结果已保存，PostToolUse Hook 已执行，下一次模型请求还没开始。中断 Turn 的恢复流程本来就从这一点继续（阶段 `results_ready`）。缺少的只是让正在退出的 Harness 主动停在这里。

## 2. 目标与范围

目标：

- 正在退出的 Harness 在 Turn 的当前一步结束后，把它交给另一个 Harness。工具、Hook 和模型请求都不会执行两次，已发布的文字不会丢失。
- 下一个 Harness 立即开始，不需要等租约到期。
- 跑过 Shell 的空闲 Session，无论是否带 MCP，都不再拖住退出。
- 在部署允许停靠的情况下，等待用户的 Turn 不再拖住退出。

不在范围内：

- 审批停靠拒绝的等待中 Turn，以及默认打开停靠（[#20037](https://github.com/QwenLM/qwen-code/issues/20037)）。
- 单步本身超过退出上限，例如一条很长的 Shell 命令。上限仍需要覆盖最长的一步。
- 有存活的后台 Shell、Monitor 或子 Agent 的 Turn，子 Session 的 Turn，由唤醒启动的 Turn，以及还有其他未处理输入的 Session。它们留到自己结束。
- 崩溃后的恢复。

## 3. 设计

### 3.1 步边界

模型循环在手上有已保存的工具结果、准备发送下一次模型请求时，调用 `stepBoundary`。Harness 正常接收工作时，该调用立即返回。在正在退出的 Harness 上，它提出交接这个 Turn，并等待答复：

- **拒绝**：Turn 在本进程继续，下一步结束后再问一次。
- **接受**：该调用永不返回，因此本 Harness 不会再碰这个 Turn。审批停靠也用同样的方式冻结等待中的 Turn。

被另一个 Harness 接管的 Turn 走 `managed-runtime/continue` 路由。它调用同一个边界，所以下一次发布时这个 Turn 可以再次交接。

### 3.2 什么情况下可以交接

以下条件必须全部满足，并在不可逆的步骤之前再检查一次：

- 该 Turn 是 Session 唯一未处理的输入，不是由唤醒启动的，也不属于子 Session。
- 保存的检查点处于 `results_ready`，其中每个工具项都已落定。
- 由 Harness 自己推送该 Turn 的事件，因为控制面是从推送的结束标记得知交接的。
- 控制面公告了 `stepHandOver`（见第 3.5 节）。
- 该 Turn 没有被取消。
- Session 通过空闲挂起的存活工作检查：没有后台工作，没有未完成的 Hook 或 MCP 操作，没有未落定的子任务，没有生命周期操作。

### 3.3 交接过程

Session 走空闲挂起的收尾流程，沿用现有的顺序、重试和闸门：关闭 Hook、MCP 与发布器 owner，释放 Runtime 租约，静默，封存日志，释放 placement。有两处不同：

- 封存时不带 `parkedTurn`，因为这个 Turn 等的是派发，不是答复。
- 封存之后，Harness 推送最后一批事件，并带上结束标记 `handed_over`。

收到 `handed_over` 后，控制面在一个事务内释放该 Turn 的派发租约。Turn 保持 `RUNNING` 且没有 owner，因此下一次派发扫描（1 秒）会把它交给另一个 Harness；后者加载 Session，并从已保存的工具结果继续。

同一个事务还会为离开的 Harness 追加一条 `stream.reconciled` 事件。Harness 丢失时，控制面会清空它为未完成 Turn 发布过的文字，因为无法确定这段文字的结尾。交接之后文字是完整的，而这条事件正是现有的“不需要撤回”标记。

### 3.4 带 Shell 的空闲 Session

- 发布器不再算作占用的工作，而算作 owner。`releaseIdleOwner` 在关闭 Hook 与 MCP owner 之后、请求 Store 静默之前关闭它们。后台 Shell、Monitor 和被持有的 Runtime 仍会留住 Session，各由自己的条件判断。
- 空闲挂起和退出共用的检查中，去掉“公开 Shell profile 带 MCP”这条规则。通过 API 关闭这类 Session 仍需要生命周期操作。释放并不会终结它：`suspend()` 让 MCP owner 之后可以重新获取，与其他 profile 一致。因此空闲挂起也会作用于这类 Session。
- 接管之后，带 MCP 的 Session 会持有一个属于 MCP owner 的 Runtime 租约。关闭该 owner 就会结清它，所以它也不再算作占用的工作。

### 3.5 版本协商

旧版控制面会拒绝结束标记 `handed_over`。因此 writer grant 增加能力位 `stepHandOver`，与 `wakeDispatch` 一起公告。没有该能力位时，正在退出的 Harness 像现在一样保留运行中的 Turn。两边都可以先部署或先回滚；两边都更新后，交接才会开始。

### 3.6 失败处理

- **冻结之前的检查失败**，例如读取 Store 出错。本次尝试被撤销，Turn 在本进程继续，下一步结束后再问一次。
- **收尾过程中 owner 无法关闭，或 Store 没有应答。** 适用空闲挂起的重试和关闭的闸门。租约到期后，Turn 由另一个 Harness 恢复，等同于在步边界上崩溃，而那时没有任何正在执行的工作。
- **结束标记丢失。** 日志已封存，但派发租约要到期（60 秒）才会释放，之后 Turn 被派发。前几步已发布的文字可能被清空，与现在的任何一次接管相同。
- **进程在交接途中被杀。** 同上。
- **此时收到取消。** 冻结之前取消优先，Turn 在本进程取消。冻结之后 Session 答复正在关闭，取消由下一个 Harness 处理。

### 3.7 其他方案

- **只调大退出上限。** 仍有很多 Turn 会被切断，每次发布也要等最长的那个 Turn。但为了容纳较长的单步，上限仍然需要。
- **在步边界直接退出，不做交接。** 可以恢复，但要等租约到期，并且文字会被撤回。
- **在一步的中途迁移 Turn。** 模型流和正在运行的命令都无法迁移。

### 3.8 等待用户的 Turn

[审批停靠](2026-11-21-managed-action-parking.zh-CN.md)已经能让等待审批或等待回答的 Turn 离开它的 Harness：Session 带着 `parkedTurn` 封存，结束标记为 `parked`，答复到达后再次派发该 Turn。有两点使它对退出没有帮助：

- **它只在空闲延迟之后开始，而且在正在退出的 Harness 上从不开始。** 现在，退出流程会在下一轮（0.5 秒）停靠这类 Turn，沿用审批停靠的准入规则和收尾流程。被这些规则拒绝的 Turn 像以前一样留下。
- **答复可能在 Harness 停靠途中到达。** 此时控制面会拒绝 `parked`，因为已经没有打开的 Action。而 writer 已经封存，在派发租约到期（60 秒）之前没有人能继续这个 Turn。现在控制面把这种情况当作 `handed_over` 处理：释放租约并保留文字，由下一次扫描派发该 Turn。这对退出之外的停靠同样有用。期间被取消的 Turn 仍会被拒绝。

停靠默认仍然关闭。chart 的 `server.actionParking` 会同时打开 `action-parking.enabled` 和 `runtime-broker.mcp-parking.enabled`，因为带 MCP 的 Session 两者都需要。打开后，等待中的 Turn 在退出之外也会停靠，空闲延迟为 60 秒。

## 4. 风险

- **运行中的 Turn 会停顿。** 用户会在两步之间看到约 1 秒的停顿，另加 Session 在下一个 Harness 上的启动时间。
- **发布期间，其余 Harness 的加载变多。** 各 Turn 在自己的一步结束时才迁移，所以会自然分散。同时冷启动的上限照样适用。
- **没有其他 Harness 在运行。** Turn 会等到有 Harness 能接手，超过认领截止时间（默认 120 秒）后可能失败；而在改动之前，它还有机会在退出上限内跑完。chart 的滚动更新会先启动新 Pod 再停止旧 Pod，所以这只影响停掉 Harness 却没有替代的情况。
- **滚动发布中，一个 Turn 可能迁移多次。** 每次迁移都是安全的，代价也大致相同。

## 5. 验证

单元测试：

- `hosted-harness-session.step-handover.test.ts`：正在退出的 Harness 在一步结束后交接 Turn，静默、封存、结束标记、释放的顺序符合预期；第二个 Harness 接管后再次交接。Harness 没有退出、能力位缺失、Harness 不自己推送事件、交接时读取 Store 失败时，Turn 留在本进程。已取消的 Turn 按取消处理。
- `hosted-harness-session.approval-drain.test.ts`：退出流程立即停靠等待中的 Turn 并释放其 Session；没有停靠能力位时，Turn 留在本进程。
- `hosted-harness-session.drain-release.test.ts`：跑过 Shell 的空闲 Session，以及带 MCP 的 Shell Session，都会被释放。
- `HarnessEventIngestTest`：`handed_over` 释放租约，Turn 可被再次派发，文字保留；日志领先于已推送事件时，该标记被拒绝。在答复之后到达的 `parked` 标记会让 Turn 被交接。

`HostedHookMessageDisplayReloadIT` 中的 `sigtermHandsARunningTurnToTheNextHarnessAfterItsStepOnMySql` 使用真实进程：MySQL、两个打包后的 Harness 和一个持久 Worker。第一个 Harness 在一次模型请求期间收到 SIGTERM，该请求随后要求执行一个工具。

`HostedPublicWorkspaceIT` 中的 `sigtermParksAWaitingApprovalAtOnceAndANewHarnessResumesItOnMySql` 在审批未处理时停止一个 Harness。进程必须远早于空闲延迟和退出上限退出；批准后，新的 Harness 完成该 Turn。

另有一个使用相同组件的本地探测程序，同时运行多个 Session，并先后停止两个 Harness，退出上限为 20 秒。这些 Session 覆盖单独和同时使用 Hook、MCP、Shell 的情况，以及文件工具：

|                                        | 改动前          | 改动后          |
| -------------------------------------- | --------------- | --------------- |
| 第一个 Harness 从 SIGTERM 到退出       | 20.0 秒（上限） | 3.2 秒和 3.9 秒 |
| 第二个 Harness 从 SIGTERM 到退出       | 未运行          | 2.3 秒和 2.6 秒 |
| 迁移到下一个 Harness 的 Turn           | 无              | 除一个外全部    |
| 重复执行或丢失的工具、Hook 和 MCP 调用 | 无              | 无              |
| 已发布的文字                           | 完整            | 完整            |

留下的那个 Turn 在第一个 Harness 停止时正在输出最后一条回复，并在那里结束。

未覆盖：需要工具发布功能的后台 Shell，以及在已部署环境中的运行。

## 6. 验收标准

- 正在退出的 Harness 在每个运行中 Turn 的当前一步结束后把它交出去，并在最后一步结束后几秒内退出。
- 迁移的 Turn 中，每个工具、Hook 和模型请求只执行一次，文字完整。
- 有后台工作的 Turn、由唤醒启动的 Turn，以及工具结果未知的 Turn，绝不交接。
- 控制面或 Harness 不认识该能力位时，退出流程对运行中 Turn 的处理与以前相同。
- 跑过 Shell 的空闲 Session 不会拖住退出。
- 打开停靠后，等待用户的 Turn 不会拖住退出；无论答复在迁移之前、途中还是之后给出，都只生效一次。

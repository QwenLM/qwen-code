# Harness 退出时交接空闲的 Hook 与 MCP Session

[English](2026-12-24-hosted-drain-hook-mcp-handover.md) | [简体中文](2026-12-24-hosted-drain-hook-mcp-handover.zh-CN.md)

状态：已在当前分支实现，2026-12-24。基线：`main` 的 `e14367122a`，第 1 节描述的是基线行为。本设计把 [2026-11-16-managed-stateless-harness](2026-11-16-managed-stateless-harness.zh-CN.md) 的 owner 收尾方式用到 [2026-10-21-managed-shared-harness](2026-10-21-managed-shared-harness.zh-CN.md) 的退出释放流程中。

## 1. 问题与现状

Harness 收到 SIGTERM 后停止接收新工作，把空闲的 Session 交接给其他 Harness，然后退出。交接由 `releaseIdleOwner` 完成，每 500 毫秒一轮，逐个处理 Session，直到没有 Session 挂在本进程上，或到达退出等待上限（`QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS`，默认 45 秒）。

它从不交接带 Hook 或 MCP server 的 Session。`heldResources` 只要看到 `session.hooks` 或 `session.mcp` 存在，就算作占用资源，所以这类 Session 即使完全空闲也会被拒绝。用 Session 测试夹具在基线上复现：

| 正在退出的 Harness 上的 Session  | 是否交接         | 此时发来的新消息               |
| -------------------------------- | ---------------- | ------------------------------ |
| 不带 Hook，跑过或没跑过 Turn     | 约 60 毫秒后交接 | 转到下一个 Harness             |
| 带 Hook，空闲，跑过或没跑过 Turn | 4 秒内未交接     | 409 `hosted_harness_quiescing` |

以下几点来自阅读代码，第 5 节有一次实测：

- 只要有一个这样的 Session，Harness 就到不了 `DRAINED`，进程总会等满整个退出上限。
- 到达上限时，进程不封存该 Session 的日志就退出。下一个 Harness 要等旧的写租约到期才能接管，最长再等 60 秒（在此之前返回 `harness_owner_still_live`）。
- 因此滚动发布期间发出的消息最长可能等约 105 秒，另加重试退避。消息会延迟，不会丢失。
- 空闲超过 10 分钟的 Session 不受影响，因为空闲挂起已经把它关闭。

这条规则来自最早的共享池改动（#15255）。当时还没有办法在不终结 Hook 或 MCP owner 的情况下关闭它。空闲挂起（#17690）补上了这个能力，现在就用它关闭空闲 Hook 与 MCP Session 的 owner，但退出流程没有跟着更新。

## 2. 目标与范围

目标：

- 正在退出的 Harness 像交接其他空闲 Session 一样，交接带 Hook 或 MCP server 的空闲 Session。
- Hook 或 MCP 结果未知的 Session 仍然拒绝交接。
- 一个收尾很慢的 Session 不拖延其他 Session 的交接。
- 不改 Java、通信协议、日志格式、表结构和配置。

不在范围内：

- 正在运行的 Turn、等待审批的 Turn、仍在运行的后台 Shell 或 Monitor。它们保持现有行为。
- 带 Hook 或 MCP 的 Session 中，被中断的 Turn 的恢复。[2026-12-22-hosted-first-model-start-recovery](2026-12-22-hosted-first-model-start-recovery.zh-CN.md) 排除了这类 Session，本次改动不改变这一点。
- 退出等待上限的默认值，以及在部署 chart 中为它增加配置项。
- 已退出 Harness 的最后一次轮询仍可能领走 Session（见第 4 节）。它影响所有 Session，在本次改动之前就存在。
- Harness 未退出时，挂载中的空闲 Hook Session 的租约时长（#13133）。

## 3. 设计

### 3.1 什么情况下可以交接

在 `releaseIdleOwner` 的检查中，Hook 与 MCP 对象本身不再算作占用，改为检查它们是否有未完成的工作，条件与空闲挂起相同：

- 有未完成的 Hook 操作（`hooks.hasPendingOperations`）；
- 有未完成的 MCP 操作，或未落定的 MCP 配置；
- 生命周期协议 1 下的公开 Shell profile 带 MCP，空闲挂起同样排除这种情况。[2026-12-25-hosted-step-handover](2026-12-25-hosted-step-handover.zh-CN.md) 去掉了这一条。

其他条件不变。实例上报的 `heldResources` 计数也不变：仍挂在本进程上的 Session 仍然占有它的 owner。

### 3.2 交接顺序

1. 照旧标记释放（`ownershipRelease`）。从这时起，所有会修改 Session 的请求都返回 409 `hosted_harness_quiescing`，Java 把它当作等待处理；唤醒也不会启动。因此不需要新的标记来保护正在关闭的 owner。
2. 照旧检查未处理的输入。在这一步失败时，还没有动过任何 owner。
3. 用 `close({ terminal: false })` 关闭 Hook owner，再用 `suspend()` 关闭 MCP owner。空闲挂起用的就是这两个调用。它们归还 Runtime 挂载，owner 之后可以重新获取。不会触发 `SessionEnd` 或 `SessionDelete` Hook。
4. 照旧停止续租、释放 activation、释放 placement。释放事务同时封存日志，所以下一个 Harness 可以立即接管，停放的 MCP owner 也能被识别为已停放。

关闭 owner 可能提交日志记录，需要有效的 writer，所以必须在停止续租之前完成。

### 3.3 失败处理

关闭 owner 失败时，Session 留在本进程，下一轮再试。这两个调用都可以重复执行，空闲挂起的重试已经这样做：已关闭的 Hook owner 没有可释放的东西，`suspend()` 则会再次停放或关闭同一个 MCP owner。释放标记保持不变，所以部分关闭的 owner 不会再处理任何请求。如果先到达退出上限，进程退出，Session 按现有方式恢复。

如果只是 placement 释放失败，下一轮用相同的 operation 和 proof 重试，不会再次关闭 owner。这是现有行为。

### 3.4 同时处理多个 Session

关闭 owner 需要调用 Runtime Broker，单个请求最长 30 秒才超时。按现在的逐个处理方式，一个慢的 Session 会挡住排在它后面的所有 Session，包括不带 Hook 的。因此改为用现有的 `runWithConcurrency` 每次处理八个。同时冷启动的上限也是八个。

前一轮还在等待慢的 owner 时，每 500 毫秒仍会开始新的一轮，并跳过正在交接的 Session。否则，在这段等待期间才结束 Turn 的 Session，要等慢的 owner 关闭后才能交接。

在原型中，让一个 owner 用 2 秒关闭：逐个处理时，第二个 Session 在 2,027 毫秒后交接；每次处理八个时，在 48 毫秒后交接。

### 3.5 其他方案

- **在退出的 Harness 上直接运行空闲挂起。** 它释放 placement 依赖 `wake-dispatch`，而该开关默认关闭；它的重试与阻塞规则是为继续提供服务的 Harness 设计的。两处都要为退出流程开特例。
- **调大退出上限。** 对这类 Session 反而更糟：它们会让进程等得更久，也更久地拒绝消息。

## 4. 风险

- **退出期间 Broker 不可用。** owner 无法关闭，进程会等到退出上限。这正是所有 Hook 与 MCP Session 今天的行为。
- **退出开始时 Broker 负载增加。** 每个 Harness 最多同时关闭八个 Session。
- **下一条消息要重新获取 Hook owner。** 早前在预发环境测得约 230 毫秒（p50），而现在要等待退出和租约到期。
- **回滚。** 撤销改动即恢复旧行为。已交接的 Session 就是普通的已封存 Session，两个版本都能打开。

## 5. 验证

`hosted-harness-session.drain-release.test.ts` 用模拟的 Broker 和 Store 驱动 Session 路由：

- 带 Hook 的空闲 Session 和带 MCP server 的空闲 Session 都会被释放。owner 在请求 Store 静默之前关闭，实例到达 `DRAINED`。
- 未完成的 Hook 操作、未完成的 MCP 操作、未落定的 MCP 配置，都会让 Session 留在本进程，且不动它的 owner。工作落定后，Session 被释放。
- 生命周期协议 1 下，公开 Shell profile 带 MCP 的 Session 留在本进程。从 [2026-12-25-hosted-step-handover](2026-12-25-hosted-step-handover.zh-CN.md) 起，它会被释放。
- 关闭失败后，Session 留在本进程并拒绝请求，由之后的某一轮释放。
- 只有 placement 释放失败时，用相同的请求重试，不会再次关闭 owner。
- 一个 owner 仍在关闭时，另一个空闲 Session 可以先释放；在此期间工作才落定的 Session 也可以。

`HostedHookMessageDisplayReloadIT` 中的 `sigtermHandsAnIdleHookSessionToTheNextHarnessOnMySql` 使用真实进程：MySQL、打包后的 Harness、持久 Worker 和命令 Hook。一个执行过 Hook 的 Turn 结束后，启动第二个 Harness，并向第一个发送 SIGTERM。第一个进程必须远早于退出上限就退出，且 placement 为 `RELEASED`；下一条消息必须由第二个 Harness 应答，且该次 Hook 只执行一次。测试在进程退出后立即发送这条消息。

同一测试环境，写租约改为默认的 60 秒，在一台 Linux 主机上各运行一次：

|                                     | 改动前   | 改动后     |
| ----------------------------------- | -------- | ---------- |
| 从 SIGTERM 到进程退出               | 45.0 秒  | 0.4 秒     |
| 退出时的 placement                  | `ACTIVE` | `RELEASED` |
| 退出时立即发送的消息，到 Turn 完成  | 57.2 秒  | 32.3 秒    |
| 退出 3 秒后发送的消息，到 Turn 完成 | 未运行   | 0.6 秒     |

32.3 秒来自已退出进程的最后一次长轮询：它当时仍能领走该 Session。[领取设计](2026-12-14-managed-harness-fresh-poll-claims.zh-CN.md)的第 10 节消除了这段等待。

预发环境的运行不包含在本次改动中。

## 6. 验收标准

- 所有 Session 都空闲时，正在退出的 Harness 在到达上限前退出，无论这些 Session 是否带 Hook 或 MCP server。
- 下一个 Harness 接管这类 Session 时不需要等旧的写租约到期。
- 退出流程绝不交接 Hook 或 MCP 结果未知的 Session。
- 不带 Hook 和 MCP 的 Session 保持现有的交接方式。

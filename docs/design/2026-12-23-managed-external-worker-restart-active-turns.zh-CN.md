# 有活动轮次时的 External worker 重启

[English](2026-12-23-managed-external-worker-restart-active-turns.md) | [简体中文](2026-12-23-managed-external-worker-restart-active-turns.zh-CN.md)

状态：A 部分已实现，B 部分为提案。

## 问题

[重新绑定原外部 Workspace worker](managed-external-reattach.zh-CN.md) 覆盖了没有活动轮次时的 worker 原地重启。正在等待审批或正在执行命令的一轮没有覆盖。

以下每种情况都在 #22185 合并后的代码上运行过一次，使用真实的 worker、Harness 和 MySQL 8.4。worker 被强制终止，再用原启动文档启动。

| worker 重启时的轮次状态 | 执行记录  | 轮次                                      | 取消之后                                          |
| ----------------------- | --------- | ----------------------------------------- | ------------------------------------------------- |
| MCP 调用等待审批        | `UNKNOWN` | 一直是 `RUNNING`                          | 25 秒后仍是 `CANCELLING`（来自更早的一次运行）    |
| `write_file` 等待审批   | 无        | 以 `hosted_harness_recovery_blocked` 停放 | 1 秒内变为 `CANCELLED`，但下一条消息 8 秒内未启动 |
| Shell 命令正在执行      | `UNKNOWN` | 以 `hosted_harness_recovery_blocked` 停放 | 18 秒后仍是 `CANCELLING`                          |

Shell 场景还得到两个结果：

- **一条 `UNKNOWN` 记录会挡住共享 worker 上的所有 Session。** 另一个 Session 的 `write_file` 以 `not_started` 结束，提示 “Shared Workspace dispatch slot is blocked by unresolved UNKNOWN execution”。从代码看，同一规则也会挡住读取。只有记录变为 `SETTLED` 或 `ABANDONED` 才能解除，而重启后的 worker 无法为这两种状态提供证据。
- **命令比它的 worker 活得更久。** worker 被终止后，Shell 命令仍然正常执行完毕。

## 原因

1. **明确的拒绝被记录为结果未知。** 重启后的 worker 在记录或启动调用之前就返回 `409 managed_context_unavailable`，但派发器把所有派发错误都记为 `UNKNOWN`。
2. **Harness 只在一轮开始时准备 worker。** 审批之后，它继续使用新进程并不具备的上下文、文件历史、扩展包和 MCP 连接。
3. **没有办法证明旧进程的调用发生了什么。** 新进程对它回答 `unknown`，与回答任何没见过的调用一样。`ABANDONED` 要求绑定处于 `LOST`，而原地重启会保留绑定。worker 会把 Shell 进程组记录到 ledger 文件，但新进程启动时会覆盖该文件。

## 目标与非目标

- 等待审批的一轮在重启后可以继续，获批的调用最多执行一次。
- 正在执行的调用会让该轮以“结果未知”结束，其他 Session 可以重新使用 worker。
- 结果未知的调用绝不重新发送，也绝不报告为“未开始”。
- 非目标：让正在执行的命令跨重启存活，或找回它的输出。
- 非目标：改变其他 Runtime provider。

## A 部分：从未开始的调用

**A1. 把明确的拒绝记录为 `not_started`。** 对外部 Workspace，派发器只在以下两种情况下把记录结算为 `not_started`，而不是 `UNKNOWN`：

- worker 对 execute 返回 `409 managed_context_unavailable`。每个调用最多发送一次，而 worker 在记录调用之前就给出这个回答。
- TCP 连接无法建立，因此没有发送任何字节。这覆盖 worker 停机期间发出的调用。这种情况由代码推断，没有复现。

其他错误仍为 `UNKNOWN`，包括超时、连接被重置和无法解析的回答。

**A2. 在一轮内重新准备 worker。** 对外部 Workspace，Harness 重复一轮开始时的准备工作：acquire Runtime，恢复扩展包和 Hook，登记 Shell publisher。它在两个时机执行：

- 审批等待结束后、派发获批的一批调用之前。
- 某个调用因 A1 中的原因未开始之后，在下一次需要 MCP 的模型请求之前，以及派发下一批之前。

这些请求是幂等的，因此没有重启的 worker 不受影响。如果请求失败，该轮继续：没有上下文的 worker 会在每个调用开始之前拒绝它。

只有当 worker 因为不认识该 Session 或其文件历史而拒绝准备文件修改时，才会重新绑定已保存的文件历史。如果 worker 无法准备好或无法连接，这一批中的 `write_file` 和 `edit` 调用会被拒绝，Session 不会卡住。为保证安全，控制面用单独的错误码 `managed_runtime_unreachable` 表示连接从未建立。准备阶段的其他失败仍然需要恢复。

此后，获批的文件或 Shell 调用正常执行。获批的 MCP 调用属于一个已不存在的连接，因此以 `not_started` 结束，其结果会提示模型再次调用该工具。Harness 在下一次模型请求前重新连接。新的调用会再次请求审批。不采用把审批转移到新连接的做法：用户批准的是针对特定服务器配置的调用，不应为少见情况放宽这项检查。

## B 部分：正在执行的调用

`ABANDONED` 的现有含义就是“结果永远无法观察到”，Harness、取消流程和共享槽位都已支持它。满足以下三点时，使用它是安全的：

1. 执行该调用的进程已不存在。
2. 它启动的命令已不存在。
3. 当前进程永远不会启动该调用，即使之后收到延迟到达的请求。

**B1. 新进程停止旧进程留下的命令。** worker 在创建自己的 ledger 之前读取旧文件，停止其中记录的每个进程组，并确认它们已消失。它沿用现有的身份检查，因此不会误杀复用了进程号的其他进程。它不处理记录中 worker 自身的进程组，因为该组属于宿主。cgroup 模式下的扩展进程有单独的 owner 记录，适用同一规则。如果 ledger 无法读取，或某个进程组无法确认已消失，worker 会保留旧记录，并且不提供证明。

停止命令与正常关闭一致，正常关闭时 worker 本来就会终止它们。无论哪种方式，输出都会丢失。

**B2. worker 封住该调用。** Broker 只在对账一条已经是 `UNKNOWN` 的记录时发送一个新请求。如果当前进程不认识该调用且 B1 成功，worker 会为该调用 ID 保存一条拒绝记录，并回答 `lost`。之后带有该 ID 的 execute 会被拒绝。status 保持现有含义，因为派发后也会立即轮询它，此时原请求可能还没有到达。

**B3. Broker 记录 `ABANDONED`。** 除 `LOST` 绑定外，状态转换再接受一种证据：来自同一绑定、同一代次的 `lost` 回答。现有的证据列保存其标识，因此不改数据库结构。随后该轮按现有路径结束，共享槽位释放。

旧版本 worker 不认识该请求，记录会像现在一样保持 `UNKNOWN`。

停放的一轮每 5 分钟检查一次，因此其他 Session 最多可能被挡住这么久。取消该轮会立即触发检查。

## 决定：在另一个容器中替换 worker

B1 只能在同一个进程命名空间内证明旧进程已消失。新容器看不到旧容器的进程，而看不到的进程组与已消失的进程组看起来一样。

因此 B 部分只在写入该 ledger 的命名空间内提供证明。只有在 worker 上没有工具正在执行时才替换容器，这样就没有需要处理的未知结果。如果在工具执行时替换，记录会像现在一样保持 `UNKNOWN`。ledger 必须标识自己的命名空间，避免新容器把看不到的进程组当作证明。重启容器也会得到新的命名空间。

另一种做法是要求旧容器停止之后才能启动新容器，并把它当作证明。不采用它，因为 worker 无法检查：如果违反该要求，残留的命令可能在另一个 Session 工作时写入文件。

## 交付

A 部分和 B 部分是两个独立的 PR。A 先做：它覆盖审批场景，也不新增 worker 请求。每个 PR 都会更新[重新绑定设计](managed-external-reattach.zh-CN.md)中列出的限制。

## 验证与验收

在 MySQL 上扩展现有的 External worker 重启集成测试：

- 文件写入等待审批：重启并批准后，文件恰好写入一次，该轮完成。
- Shell 命令等待审批：重启并批准后，命令恰好执行一次。
- MCP 调用等待审批：该调用以 `not_started` 结束，工具没有因它产生作用，同一轮可以再次调用该工具，并且能接收下一条消息。
- Shell 命令正在执行（B 部分）：命令被停止，记录为 `ABANDONED`，取消能结束该轮，其他 Session 可以写入。
- 缺少证明（B 部分）：ledger 无法读取、ledger 来自另一个命名空间，或某个进程组无法确认已消失时，记录保持 `UNKNOWN`。

单元测试覆盖：派发时 worker 停机；超时和连接被重置保持 `UNKNOWN`；其他 provider 的行为不变。B 部分还覆盖：被封住的调用 ID 之后会被拒绝；不会误杀复用了进程号的其他进程。

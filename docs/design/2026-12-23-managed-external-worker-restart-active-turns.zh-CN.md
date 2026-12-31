# 有活动轮次时的 External worker 重启

[English](2026-12-23-managed-external-worker-restart-active-turns.md) | [简体中文](2026-12-23-managed-external-worker-restart-active-turns.zh-CN.md)

状态：A 部分和 B 部分均已实现。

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

B 部分覆盖运行扩展包的 worker，因为只有它们的 ledger 能在重启后保留，位置在扩展包缓存目录中。其他外部 worker 把 ledger 放在每个进程新建的目录里，因此它们的调用会像现在一样保持 `UNKNOWN`。

**B1. 新进程停止旧进程留下的命令。** 每个进程写自己的 ledger 文件，因此不再覆盖旧文件。worker 启动时按以下顺序检查每个旧 ledger：

1. 旧 worker 进程必须已消失。如果它可能仍在运行（例如误启动了两个 worker），就不处理它的命令。
2. worker 停止其中记录的每个进程组，并确认它们已消失。它沿用现有的身份检查，因此不会误杀复用了进程号的其他进程。它不处理记录中 worker 自身的进程组，因为该组属于宿主。扩展进程有单独的 owner 记录，适用同一规则。
3. 不能有调用停留在“已启动但未记录”的状态。worker 在启动命令之前先把该 Shell 调用写入 ledger，启动之后再换成进程组记录。如果 worker 被终止后只留下调用名，命令可能仍在运行，而且无法判断是哪个进程。
4. worker 删除该 ledger。无法读取或未能证明的 ledger 会留在磁盘上，下次启动时再次检查。此时只要每个旧 worker 都已证明消失，扩展进程仍会被停止。

正常关闭的 worker 会结束自己的调用和命令，然后把 ledger 标记为已关闭，而不是删除它。已关闭的 ledger 本身就是证明。只有每个旧 ledger 都已证明、并且至少有一个旧 ledger 时，worker 才提供证明。没有旧 ledger 时，它无法区分首次启动和缓存目录丢失，因此不提供证明。

停止命令与正常关闭一致，正常关闭时 worker 本来就会终止它们。无论哪种方式，输出都会丢失。

**B2. worker 封住该调用。** Broker 只在对账一条已经是 `UNKNOWN` 的记录时发送一个新请求。如果当前进程不认识该调用且 B1 成功，worker 会为该调用 ID 保存一条拒绝记录，并回答 `lost`。之后带有该 ID 的 execute 会被拒绝。status 保持现有含义，因为派发后也会立即轮询它，此时原请求可能还没有到达。

**B3. Broker 记录 `ABANDONED`。** 除 `LOST` 绑定外，状态转换再接受一种证据：来自同一绑定、同一代次的 `lost` 回答。现有的证据列保存其标识，因此不改数据库结构。随后共享槽位释放。

旧版本 worker 不认识该请求，记录会像现在一样保持 `UNKNOWN`。

两种情况会触发检查：另一个 Session 的调用发现共享槽位被挡住，或受影响的这一轮被取消。

**B4. 取消能结束该轮。** 执行该调用的 Harness 因为结果未知而阻塞了它的 Session。此前，即使 Broker 已经放弃该调用，它仍会拒绝取消这样的一轮。取消之前的加载本来就会读取每个调用的状态。现在，当所有状态都已知时，取消可以结束该轮。停止结果仍会先向 Broker 核对。之后该 Session 可以继续使用，也可以关闭：凭借这项证明，关闭会接受[已放弃的调用](workspace-profile-lifecycle.zh-CN.md#已放弃的调用)。

仍有五个限制：

- 在带 Hook 的 Session 中，只有该轮没有未完成的 Hook 时，取消才能结束该轮，参见[带 Hook 的轮次的恢复](2026-12-24-hosted-hook-turn-recovery.zh-CN.md)。在此之前该轮保持 `CANCELLING`。其他 Session 不受影响。
- 如果命令把自己移到了新的会话（`setsid`），它就不在记录的进程组中，因此不会被停止，这与现在的正常关闭相同。
- 如果 worker 恰好在命令启动之后、写入记录之前的短暂时间内被终止，它的调用会像现在一样保持 `UNKNOWN`。同一绑定代次之后的重启也不再提供证明。
- 设置了 `QWEN_MANAGED_HOOK_CGROUP_ROOT` 的 worker 不提供证明。它可以运行后台命令，而这些命令位于 ledger 没有记录的 cgroup 单元中。
- 扩展包缓存目录必须与绑定保留同样长的时间。如果它丢失后 worker 又重启了两次，第二次启动只能证明它看得到的内容。

## 决定：在另一个容器中替换 worker

B1 只能在同一个进程命名空间内证明旧进程已消失。新容器看不到旧容器的进程，而看不到的进程组与已消失的进程组看起来一样。

因此 B 部分只在写入该 ledger 的命名空间内提供证明。只有在 worker 上没有工具正在执行时才替换容器，这样就没有需要处理的未知结果。如果在工具执行时被强制终止并替换，记录会像现在一样保持 `UNKNOWN`。ledger 会标识自己的命名空间，即宿主机的本次启动和 worker 的进程命名空间，避免新容器把看不到的进程组当作证明。重启容器也会得到新的命名空间。已关闭的 ledger 无论来自哪个命名空间都会被接受，因为旧 worker 在写入标记之前已经自己结束了所有工作。因此，正常停止的容器不会让之后的重启失去证明。被强制终止的容器则会：它的 ledger 在该绑定代次的剩余时间里都无法证明。旧版本的 ledger 没有命名空间，情况相同。

另一种做法是要求旧容器停止之后才能启动新容器，并把它当作证明。不采用它，因为 worker 无法检查：如果违反该要求，残留的命令可能在另一个 Session 工作时写入文件。

## 交付

A 部分和 B 部分是两个独立的 PR。A 先做：它覆盖审批场景，也不新增 worker 请求。每个 PR 都会更新[重新绑定设计](managed-external-reattach.zh-CN.md)中列出的限制。

## 验证与验收

在 MySQL 上扩展现有的 External worker 重启集成测试：

- 文件写入等待审批：重启并批准后，文件恰好写入一次，该轮完成。
- Shell 命令等待审批：重启并批准后，命令恰好执行一次。
- MCP 调用等待审批：该调用以 `not_started` 结束，工具没有因它产生作用，同一轮可以再次调用该工具，并且能接收下一条消息。
- Shell 命令正在执行（B 部分）：命令被停止，记录为 `ABANDONED`，无论是否带 Hook，取消都能结束该轮，该 Session 能执行下一轮，其他 Session 可以写入。随后该 Session 在另一个 Session 的命令运行期间完成关闭，记录保持 `ABANDONED`。
- 缺少证明（B 部分）：ledger 无法读取、ledger 来自另一个命名空间，或某个进程组无法确认已消失时，记录保持 `UNKNOWN`。

单元测试覆盖：派发时 worker 停机；超时和连接被重置保持 `UNKNOWN`；其他 provider 的行为不变。B 部分还覆盖：被封住的调用 ID 之后会被拒绝；不会误杀复用了进程号的其他进程。

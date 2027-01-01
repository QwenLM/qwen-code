# 外部 Worker 上的后台 Shell 和 Monitor

[English](2026-12-30-managed-external-background-work.md) | [简体中文](2026-12-30-managed-external-background-work.zh-CN.md)

状态：已接受并实现（#23420），在外部 Worker 上默认开启。日期：2026-12-30。代码事实基于 main（`eda2fe932b`）核对。Issue：#23129。

## 问题

在运行扩展包的外部 Worker 上，模型无法启动后台命令或 Monitor，只会得到这样的回答："Background commands and Monitors are unavailable on this Worker. Run the command in the foreground instead."。因此它无法启动开发服务器、文件监视或长时间构建，然后继续做别的事。

本设计覆盖使用 `hosted-workspace-shell/1` profile、`external-workspace` provisioner，并以 `developer-process-group` 模式运行扩展包的 Session。拒绝的原因有两个：这种 Worker 上没有机制监管比调用活得更久的进程；Worker 也无法连到 Harness 去交付输出。

用真实进程做的原型表明，大部分能力靠现有部件就能实现。只有一种情况没有解决：Worker 原地重启后，命令已经不在了，但任务一直是 `running`，Session 也无法关闭。

## 术语

- **运行（run）：** 一个后台 Shell 或一个 Monitor。
- **启动调用：** 启动该运行的工具调用。进程一启动，它就结束了。
- **进程行：** Broker 在 `ma_tool_execution` 中的 `<启动调用>:process` 行。进程存活期间它一直是 `PREPARED`，并占住 Runtime。
- **记录：** Session 日志中的 `child_run` 或 `monitor_run`。用户看到的任务来自这里。
- **暂存条目：** Broker 已保存、但 Harness 尚未应用的一段输出、一次 Monitor 观测或运行的结束信息。

## 现状

[由 Worker 持有的观测设计](2026-11-19-managed-runtime-owned-observation.zh-CN.md)（3b，#17953）已经实现，默认关闭。Worker 给运行产生的所有内容编号，并保存在发件箱中。Broker 通过已有的连接拉取这些条目，暂存到 `ma_runtime_stage`，再由 Harness 应用。因此外部 Worker 不需要连到 Harness。

[重启设计](2026-12-23-managed-external-worker-restart-active-turns.zh-CN.md)已经为前台调用实现。新的 Worker 进程会停止旧进程留下的命令，用 ledger 证明它们已消失，并永久拒绝旧调用。随后 Broker 把该调用保存为 `ABANDONED`。

还有以下缺口：

| #   | 缺口                                                                                                                                         | 位置                                                                                   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | 后台进程需要 cgroup。没有 cgroup 时，Worker 拒绝启动它们。                                                                                   | `managed-context-worker.ts:938`、`managed-runtime-tool-executor.ts:2230`               |
| 2   | Harness 和 Broker 按 profile 拒绝调用，而不是按 Worker 的实际能力。                                                                          | `hosted-workspace-tool-turn-detached.ts:20`、`RuntimeDispatchPayloadAdmission.java:93` |
| 3   | 常驻的 Harness 从不读取暂存条目。它只在加载 Session 时读取，而且有未结束的 Turn 时会跳过。                                                   | `session-open.ts:3825`                                                                 |
| 4   | Worker 对停止或状态请求一回答 `exited`，进程行就被结算。而拉取只看 `PREPARED` 的行，所以此时还没拉取的输出可能丢失，例如 Broker 恰好重启。   | `RuntimeExecutionRecovery.java:362`、`JdbcRuntimeStageStore.java:110`                  |
| 5   | 重启后的 Worker 对旧进程的运行回答 `missing`，Broker 只会等一会儿再问。通往 `ABANDONED` 的路径只接受 `UNKNOWN` 的行，而进程行是 `PREPARED`。 | `RuntimeObservationCoordinator.java:574`、`ToolExecutionRecord.java:408`               |
| 6   | 关闭要求每个运行都有退出证据。丢失的运行没有退出证据，因此即使该行是 `ABANDONED`，Session 也无法关闭。                                       | `WorkspaceProfileLifecycleVerifier.java:253`                                           |

## 目标与非目标

- 后台命令在启动它的 Turn 结束后继续运行，期间后续 Turn 正常工作。
- 命令运行期间，输出持续保存。用户可以看到它的状态，也可以取消它。
- 关闭 Session 会停止命令，并保存最后的输出。
- Monitor 向 Session 报告事件，与其他 Worker 上一致。
- Worker 重启后，或它的容器彻底消失后，每个运行都进入最终状态。它不会被再次启动，Session 可以关闭。例外情况见[限制](#限制)。
- 没有新能力的 Worker 继续用现在的提示拒绝。
- 非目标：让命令跨 Worker 重启继续运行。它的管道随旧进程一起结束。
- 非目标：在后台 Shell 结束时通知模型。其他 Worker 上也是如此。
- 非目标：挂起在外部 Worker 上有后台工作的 Session。该 Session 保持常驻，与现在没有 3b 时相同。
- 非目标：外部前台 Shell placement 和仅文件的 profile。它们保留现有限制。

## 设计

```
Worker 进程                          服务器（Broker）                  Harness
命令在自己的进程组中运行
  -> 输出、事件、结束
  -> 发件箱，编号 1,2,3...      <--  拉取 -> ma_runtime_stage   <--  读取并应用 -> 日志
ledger 记录该进程组                  进程行                           运行的记录
```

### 1. Worker 在独立的进程组中运行命令

在 cgroup 监管器旁边增加第二个监管器，操作相同：启动、停止、等待结束。登记表、输出捕获和 Monitor watcher 保持不变。

- **启动。** Worker 先启动一个小的 launcher，作为新进程组的组长。launcher 是一个 shell，它先在文件描述符 3 上等待一行输入。Worker 把该进程组写入 ledger，然后才让 launcher 用命令替换自己（`exec`），因此退出码和信号都是命令本身的。如果进程组无法写入，或者 Worker 先行消失，launcher 会退出，命令从未运行。该 profile 的扩展进程已经采用这种等待方式。它们的 launcher 不传递退出信号，因此不能原样使用。
- **结束。** 当第一个进程已退出，**并且**进程组为空时，运行才结束。留在组内的子进程会让运行继续存活，与 cgroup 相同。
- **停止。** Worker 向进程组发送 `SIGTERM`，最多等待 5 秒，再发送 `SIGKILL`，并确认进程组为空。它沿用 ledger 的身份检查，因此不会误杀复用了进程号的其他进程。

这些进程组与前台命令记录在同一个 ledger 中。因此重启后的 Worker 不需要任何新代码就能找到并停止它们。ledger 靠“至少与记录同样早启动”的进程来识别进程组。运行的第一个进程结束后，可能只剩下更晚启动的进程，因此只要进程组还存活，Worker 就每 5 秒更新一次该记录。

用 `setsid` 离开进程组的命令无法被找到，停止之后可能仍然存活。该 profile 已接受这一点，前台命令现在也是如此。

### 2. 输出始终由 Broker 拉取

在外部 Worker 上，运行始终处于 3b 的 held 模式：Worker 保留条目，直到 Broker 拉取并保存。Harness 不在这里为后台工作登记 publisher。publisher 监听的是 Harness 自己的回环地址，在另一台机器上没有意义。

如果 Broker 不在，每个运行的发件箱最多积累 8 MiB，同一个 Worker 上所有运行合计最多 64 MiB，之后命令会在管道上被暂停。不会有内容悄悄丢失。有两个例外，避免一个 Session 拖住另一个：

- 空的发件箱总能放入一个条目，因此只要自己的输出被拉取，运行就能继续。
- 被停止的运行只受自己的 8 MiB 限制，因此其他运行占满 Worker 时，它仍能保留最后几行输出。

Broker 每秒查找一次需要拉取的运行。对外部 Worker，它取出全部运行。以前，它只取全库所有运行中的前 256 个，而且顺序始终相同。排在后面的运行永远不会被拉取，因此无法结束，它的 Session 也无法关闭。其他 Worker 仍保留这个上限，因为在 Harness 持有期间，它们的运行不依赖拉取。

命令静默 250 毫秒后，Worker 会保存一小段输出。以前，从不停顿的命令要等到攒满 128 KiB 才会保存，这可能需要几分钟，期间一旦重启就全部丢失。现在 Worker 最多等待 5 秒。这对所有自行保留观测的 Worker 都生效。

### 3. 只有最后一个条目能结束运行

在外部 Worker 上，进程行只由该运行最后一个暂存条目结算，并且与保存该条目在同一个事务中完成。停止或状态请求得到 `exited` 回答时，不再结算该行，而是让 Broker 立即拉取，请求则在有限时间内等待该行结算。如果没有按时结算，这次停止视为未证明，可以重试，与现在相同。

这解决了缺口 4：进程行一旦结算，Worker 手上剩余的输出就都已保存。其他 Worker 保持现有行为。

### 4. 运行存活期间，Harness 持续读取暂存条目

只要 Session 在外部 Worker 上还有未结束的运行，它的 Harness 就向 Broker 请求暂存条目，按顺序应用并确认。它使用现有的请求和现有的条目应用代码。

- **时机。** 有输出时每秒一次，没有输出时最长 5 秒一次。取消由服务器发给 Broker，Harness 不会得到通知，因此由下一次常规读取应用它的结束。关闭会自己停止运行，并在 Broker 确认每个进程行都已结束之后再读取一次。[验收](#验收)中的测量会确认或修正这些数值。
- **开始。** 记录拿到启动回执后开始读取，没有这样的运行时停止。没有后台工作的 Session 不产生额外请求。
- **接管之后。** 下一个 Harness 先恢复未结束的 Turn，然后开始读取。现在它在这种情况下会跳过这些条目（缺口 3）。被杀掉的 Harness 在 60 秒的 boot lease 到期之前仍占有它的 Session，所以这段时间里的输出会晚一分钟左右出现。Broker 会继续拉取并保存这些输出。
- **Broker 不可用时。** 打开有存活运行的 Session 时，Harness 会问 Broker 它使用哪个 Worker。如果 Broker 无法回答，有未结束 Turn 的 Session 仍然可以打开，与现在一样。Harness 每 5 秒再问一次，得到回答后开始读取。没有未结束的 Turn 时，打开 Session 本来就需要 Broker，因此在故障期间会失败，这也与现在一样。
- **停止期间。** Harness 在等待时继续读取。如果 Session 的暂存字节数达到硬上限，Broker 就不再拉取它的运行，否则没有人会取走最后一个条目。

### 5. Worker 原地重启

1. **新进程清理。** 它停止旧进程的进程组，并证明它们已消失。这一步已经存在。
2. **Broker 请求放弃该运行。** 当拉取的回答是 `missing` 时，Broker 为该运行发送现有的 `fence` 请求。只有启动调用已经结束（`SETTLED` 或 `ABANDONED`）时才会这样做。在此之前，启动请求可能仍会到达。
3. **Worker 回答。** 有证明时，它永久拒绝该调用，并回答 `lost` 和一个证据 ID。没有证明时回答 `unknown`，此时什么都不变，Broker 稍后再问。
4. **Broker 保存结果。** 进程行带着该证据 ID 从 `PREPARED` 变为 `ABANDONED`。这是新的状态转换，只允许用于后台运行的进程行，并且只允许持有该绑定拉取占用的 Broker 执行。
5. **Harness 得知结果。** 列出暂存条目的回答增加一个字段 `givenUp`，列出该 Session 中进程行为 `ABANDONED`、且已证明不会再写入任何内容的运行。关闭使用的也是同一项检查。
6. **Harness 结束记录。** 它先应用同一回答中的暂存条目，然后把记录结束为 `failed`，原因沿用现有的值：Shell 为 `process_failed`，Monitor 为 `watch_failed`。直到最后一个已保存条目为止的输出仍可读取。

启动调用本身不受影响。它的结果早已保存，也不会重新启动任何东西。

Broker 重启后，在有请求需要之前并不知道如何连接 Worker。而运行不依赖请求，因此由持有拉取占用的 Broker 自己连接 Worker，失败时每 15 秒重试一次。

丢失的运行，其最后一个输出 manifest 保持打开状态。它的增量摘要随旧进程一起消失，其他进程无法接着计算。

### 6. 容器彻底消失

当 provider 确认这一点时，Broker 现在就会把该绑定所有未结束的行改为 `ABANDONED`，包括进程行（[终止设计](2026-12-27-managed-external-worker-termination.zh-CN.md)）。随后由上面的第 5、6 步结束记录。暂存条目属于 Session 而不属于容器，因此已经拉取的内容不会丢失。

以前只有在请求失败之后才会询问 provider。安静的后台运行不发送任何请求，所以没有人会发现容器已经消失。因此，Broker 无法从外部 Worker 拉取时也会询问，每个绑定最多每 10 秒一次。

没有确认时，运行保持 `running`，Workspace 保持阻塞，与现在相同。

### 7. 取消和关闭

- **取消一个运行。** 路径与其他 Worker 相同。Broker 发送停止请求，拉取最后一个条目（第 3 节），Harness 把记录结束为 `cancelled`。
- **关闭。** 关闭会停止所有运行，等待每个进程行变为 `SETTLED` 或 `ABANDONED`，用它的 lifecycle claim 读取暂存条目，结束记录，然后释放 Runtime。#23162 已经允许正在关闭的 Harness 读取暂存条目。但那项检查还要求 Session 有权在 Workspace 中执行，而正在归还资源的 Session 已经没有这个权利。读取自己的输出只需要 claim，所以现在只检查 claim。没有未结束的运行时，关闭会跳过这次读取；服务器没有这个路由时，视为没有条目。其他读取失败都会中止关闭，由服务器重试，因为继续关闭可能丢失最后的输出。
- **关闭的检查。** 现在它要求每个运行都有退出证据。新规则：进程行为 `ABANDONED` 且有证明的运行，不需要退出证据，也不需要最终 manifest。它的记录必须已按第 5 节结束。唯一的例外是没有启动回执的记录，它只说明启动请求已经发出（见[限制](#限制)）。现在的检查拒绝所有处于该状态的记录。这把[已放弃的调用](workspace-profile-lifecycle.zh-CN.md#已放弃的调用)的规则扩展到后台运行，该文档随代码一起修改。

### 8. Monitor

Monitor 使用同样的监管器、发件箱和拉取。3b 已经把它的规则移到 Worker：拆分行、把多行合并为一次观测、空闲上限和 `maxEvents`。观测以暂存条目的形式到达 Harness。Harness 把它和通知一起提交，这会在空闲的 Session 中启动一个 Turn。

延迟会增加拉取的时间和第 4 节的读取间隔。

丢失的 Monitor 以 `watch_failed` 结束，不发送通知，与现在失败的 watch 相同（见[限制](#限制)）。

### 9. Worker 声明自己的能力

Worker 在对认证（attestation）和安装 Session 上下文的回答中，用一个响应头声明自己的能力。它现在就用这种方式标明自己的 incarnation。响应体不变，因为旧版 Broker 会拒绝未知字段。

只有以下条件全部满足时，Worker 才声明支持：

- 它是外部 Worker，并以 `developer-process-group` 模式运行扩展包。
- `QWEN_MANAGED_RUNTIME_OBSERVATION` 没有设置，或者是 `1`。开启后台工作不需要任何设置。其他任何值都会关闭它，例如 `0`、`false` 或空值，所以写错不会误打开。
- 它的 ledger 能提供第 5 节的证明。这排除了设置 `QWEN_MANAGED_HOOK_CGROUP_ROOT` 的 Worker，它现在不提供证明。

Broker 把最新的声明与连接一起保存在内存中，不随绑定保存，因为同一位置可能启动另一个版本的 Worker。Broker 允许向声明了支持的 Worker 发送后台调用，并在给 Harness 的 acquire 回答中加入 `backgroundWork: true`。

3b 的两个开关对其他 Worker 的含义不变，并且仍然默认关闭：`QWEN_MANAGED_RUNTIME_OBSERVATION=1` 让 Worker 自行保留捕获的输出，`qwen.managed-agent.runtime-observation.enabled` 允许挂起有后台工作的 Session。外部 Worker 两个都不需要。

缺少该字段时，Harness 拒绝后台调用。已批准的调用恢复执行时，它会再检查一次。工具声明从不依赖 Worker，因为已保存的批准会与工具声明比较。

| Harness | 服务器 | Worker         | 后台调用                              |
| ------- | ------ | -------------- | ------------------------------------- |
| 旧      | 任意   | 任意           | 由 Harness 拒绝，提示与现在相同       |
| 新      | 旧     | 任意           | 由 Harness 拒绝，因为缺少该字段       |
| 新      | 新     | 旧，或设为 `0` | 由 Harness 拒绝，因为 Worker 没有声明 |
| 新      | 新     | 新             | 执行                                  |

如果在 acquire 和调用之间，同一位置启动了旧版 Worker，它会自己拒绝启动，调用以“未启动”结束。

### 10. 多个 Session 共享一个 Worker

- 停止请求指明一个运行，Worker 会检查它是否属于该 Session。关闭只停止自己 Session 的运行。
- `PREPARED` 的进程行不占用共享的派发槽位，因此正在运行的后台命令不会挡住其他 Session。现在已经如此。
- 每个 Session 的上限不变：8 个后台 Shell 和 4 个 Monitor。
- Worker 重启会结束它上面所有 Session 的运行。每个运行分别放弃。

### 11. Worker 是否仍在使用

会删除空闲容器的平台，必须能询问是否还有工作在运行。由服务器回答，因为它保存了所有 Session 的进程行，即使 Worker 无法连接也能回答。

`GET /internal/managed-ops/v1/runtime/work?provisionRequestId=…` 使用运维凭据，回答 `{capturedAt, provisionRequestId, runningToolCalls, backgroundRuns}`。平台已经保存了 `provisionRequestId`，这个 ID 恰好对应一个 Runtime generation。结果未知的工具调用按正在运行计算，因为它可能仍在运行。服务器不认识的 ID 得到 `404 runtime_not_found`，绝不会得到零。

回答只描述当时的状态，之后可能马上有命令启动。如果平台仍然删除容器，它会确认终止，这些运行随后按第 6 节结束。

这一项在生产使用之前必须完成，但不必先于其他部分。

### 用户看到的结果

| 情况                        | 任务                                                   | Session                      |
| --------------------------- | ------------------------------------------------------ | ---------------------------- |
| 命令正在运行                | `running`，输出持续增加                                | 可以接收下一条消息           |
| 命令结束                    | `completed`，带退出码（非 0 也一样）                   | 不通知模型                   |
| 用户取消                    | `cancelled`，保存最后的输出                            | 不受影响                     |
| 服务器或 Harness 重启       | 保持 `running`，之后补上缺少的输出                     | 继续工作                     |
| Worker 原地重启             | `failed`，输出到最后一个已保存条目                     | 下一条消息正常，可以关闭     |
| Worker 被要求退出           | 来得及拉取时为 `cancelled`，输出完整；否则与重启后相同 | 与重启后相同                 |
| 容器彻底消失且已确认        | `failed`，输出到最后一个已保存条目                     | 下一条消息在下一个容器中执行 |
| Worker 不在，且没有任何确认 | 保持 `running`                                         | 工具等待或失败，与现在相同   |

## 备选方案

- **要求容器提供 cgroup。** 这样能找到使用 `setsid` 的命令。不采用，因为许多平台不允许容器管理 cgroup，而且该 profile 的前台命令已经使用进程组。
- **由 Worker 推送给 Harness。** 不采用，因为这需要从 Worker 到每个 Harness 的网络通路和凭据。拉取使用的是已有的连接。
- **由新的 Worker 进程接管旧命令。** 不采用。管道和输出的增量摘要已随旧进程丢失，输出中会有一段谁也看不出来的缺失。
- **由 Broker 为丢失的运行保存一个人造的最后条目。** 这样 Harness 不需要新字段。不采用，因为 Broker 必须知道 Harness 是否已经应用过它：暂存条目在应用后会被删除，这个条目会被一再重新生成。进程行是持久的事实，可以反复读取。
- **为“丢失”增加新的任务状态或原因。** 暂不采用。取值集合是封闭的，旧版 Harness 或服务器会拒绝带有未知值的记录。对用户来说 `failed` 是正确的：命令没有完成。
- **超时后把运行标记为丢失。** 不采用。没有回答的 Worker 可能仍在运行该命令。
- **允许没有启动回执的记录使用 `failed`。** 这样，在启动调用期间丢失的运行也能有最终状态。暂不采用，因为必须先升级记录的所有读取方，而这个窗口很短。
- **由 Worker 回答自己是否在使用。** 这样在服务器不在时也能看到命令。不采用，因为这个问题在 Worker 无法连接时最重要，而那时只有服务器知道所有 Session 的运行。

## 限制

- **`setsid`。** 离开进程组的命令，在停止、关闭和重启之后都可能存活。
- **丢失时刻的输出。** Broker 还没有拉取的内容会丢失。Worker 正常停止时也是如此：它停止后台命令，然后不等最后一次拉取就退出。
- **输出的长度。** 一个输出流最多保存 16,384 段，之后的输出不再保存。从不停顿的命令大约 22 小时后达到上限，每秒打印一行的命令则是 4.5 小时。这个上限来自 3b，对所有自行保留观测的 Worker 都生效。命令本身继续运行。
- **重启后没有证明。** 运行保持 `running`，Session 无法关闭，与现在的前台调用相同。以下情况会出现：ledger 丢失或无法读取；旧容器被强制终止，并以同一身份启动了新容器；Worker 在前台命令启动之后、写入 ledger 之前被终止。只要有一条这样的记录，该 Worker 上所有运行都会失去证明。
- **启动调用期间重启。** 如果没有人知道命令是否已启动，记录就没有启动回执，而记录的规则此时不允许 `failed`。它会停留在启动之前的状态，这不是最终状态。在任何 Worker 上，如果新的 Harness 在启动调用期间接管，也会出现同样的情况。Session 仍可关闭，因为进程行带有证明，关闭的检查也接受这种情况（第 7 节）。
- **丢失的 Monitor 不发送通知。** 模型可能在等待一个不会再来的事件。用户能看到失败的任务。
- **Harness 已不在，且没有人使用该 Session。** 此时丢失的运行在任务视图中保持 `running`，直到下一条消息或关闭加载该 Session。
- **升级和回滚。** 旧版 Harness 只在加载时读取暂存条目，也不认识 `givenUp`。最后再升级 Worker，这样在旧版 Harness 仍可能接管 Session 期间，不会有运行启动。只能在后台运行全部结束后回滚 Harness。要停止接收新的运行，用 `QWEN_MANAGED_RUNTIME_OBSERVATION=0` 重启 Worker，这也会结束它上面已有的运行。3b 也有同样的规则。
- **内存。** 单个 Worker 的 64 MiB 是软上限。每个运行可以再多放一个条目，被停止的运行可以用满自己的 8 MiB。如果最后一批条目的确认丢失（例如服务器恰好在那时停止），这批条目会留在 Worker 中，直到它重启。每个运行最多 512 KiB。

## 交付

#23127 的缺陷已经修复（#23162、#23194）。设计和实现是同一个 pull request（#23420），当时后台工作默认关闭。第二个 pull request 增加了单个 Worker 上所有运行的上限，取消了外部 Worker 的拉取上限，并默认开启后台工作。各部分按依赖顺序排列：

1. **Worker：** 进程组监管器和等待中的 launcher、ledger 记录、不登记 publisher 的 held 模式、能力声明。
2. **服务器：** 按声明准入、只由最后一个条目结算、放弃运行、`givenUp`、关闭的检查，以及查询 Worker 是否仍在使用的请求。
3. **Harness：** 按声明拒绝、在运行存活期间和接管之后读取、结束丢失的运行、取消和关闭。
4. **故障测试**，覆盖下面的矩阵。

服务器和 Harness 可以按任意顺序升级，Worker 最后升级（见[限制](#限制)）。该 profile 的文档（[扩展执行](2026-11-22-external-workspace-extension-execution.zh-CN.md)、[生命周期](workspace-profile-lifecycle.zh-CN.md)、配置参考）在同一个 pull request 中修改。

## 验收

使用真实的服务器、Harness、外部 Worker、带 Hook 的扩展包和 MySQL 8.4。每种情况都分别对后台 Shell 和 Monitor 执行：

- 运行期间发送的消息能完成，同时已保存的输出持续增加。
- 取消能结束运行。已保存的输出包含命令结束前写出的每一行，每行一次且顺序正确。取消期间 Broker 重启时也成立。
- 运行期间关闭能完成，并保留最后的输出。
- 重启服务器，以及在有和没有未结束 Turn 的情况下强制终止 Harness：运行继续，输出既不缺失也不重复保存。
- Worker 原地重启：命令已不存在，记录以 `failed` 结束，最后一次拉取之前的输出可读，没有东西被再次启动，下一条消息正常，Session 可以关闭。
- 删除容器并提供终止记录：结果相同，下一条消息在新容器中执行。
- 在后台命令启动过程中终止 Worker：命令要么已记入 ledger，要么从未运行。
- 重启但没有证明（ledger 无法读取、命名空间不同）：记录保持 `running`，不会被报告为已结束。
- 两个 Session 共用一个 Worker：取消或关闭其中一个，不影响另一个的运行。Worker 重启后，两者的运行都会结束。
- 旧版 Worker、旧版服务器，以及关闭了后台工作的 Worker：调用以现在的提示被拒绝，Turn 继续。之前保存的批准仍然有效。
- Monitor 在空闲的 Session 中启动 Turn，每次观测恰好一次。
- 其他 Runtime provider 和前台命令的行为不变。

使用两个 Broker 的测试覆盖：只有其中一个会放弃某个运行；最后一个条目已经保存的运行永远不会被放弃。

需要测量并报告：从输出一行到保存的时间、从取消到任务结束的时间、从 Worker 重启到任务结束的时间，以及带一个安静运行的 Session 每秒产生的数据库语句数。

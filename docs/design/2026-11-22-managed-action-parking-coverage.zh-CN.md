# Managed 审批停靠：扩大首个增量的覆盖面

[English](2026-11-22-managed-action-parking-coverage.md) | [简体中文](2026-11-22-managed-action-parking-coverage.zh-CN.md)

状态：截至 2026-12-12，阶段 0–5 的实现与必跑层级 Linux/MySQL 8.4 CI 验收均已在 `main` 的 `ea0d575675` 通过，[#18149](https://github.com/QwenLM/qwen-code/issues/18149) 已关闭。Hosted 放量测量与启用门槛仍在 [#20037](https://github.com/QwenLM/qwen-code/issues/20037) 中跟踪（§§6–8）。

本文写于 2026-11-22，接续[审批停靠设计](2026-11-21-managed-action-parking.zh-CN.md)（第四阶段，#18115 已合入）。它逐项处理首个增量排除的等待形态，回答其开放问题 4，以及除团队计划审批外的开放问题 3。[#18149](https://github.com/QwenLM/qwen-code/issues/18149) 跟踪了 §6 的各个切片（已于 2026-12-12 关闭）；[#20037](https://github.com/QwenLM/qwen-code/issues/20037) 跟踪剩余的 §7 放量门槛。除另行注明外，基线代码引用与开工前问题均对应 `5714ee4c53`。

## 1. 问题与现状

### 1.1 排除项与它们真正的闸门

首个增量只停靠冷恢复今天已接受的等待（父设计 §2）。排除逻辑分布在三处：停靠资格 `actionParkCandidate`（`packages/cli/src/serve/hosted-harness-session.ts:5123` 起）、continuation 生产者 `captureNativeBatch`（`packages/cli/src/serve/hosted-workspace-tool-turn.ts:4498`），以及冷恢复入口（接管臂 `hosted-harness-session.ts:8386`、审批恢复臂 `:8645-8652`、`resumeSavedNativeBatch` `hosted-workspace-tool-turn.ts:4327`）。

| 排除项                                                             | 代码闸门                                                                                                                   | 根因                                                                                                                                                                                                                        |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 纯图片 Prompt                                                      | `hostedOriginalPromptText`（`hosted-harness-session.ts:2882`）只拼接投影 user 记录里的文本 part                            | 闸门比实际需要更严：`executeHostedTurn` 对 `hosted-harness` 来源的输入通过 `readHostedInput`（`packages/cli/src/serve/hosted-input.ts:167`）从持久化 `managed-input` 资源读回完整输入（含附件），文本参数只是其他来源的回退 |
| 后台任务 + 审批                                                    | Store 在 seal 时拒绝：`A parked Turn cannot share a wake-pending or background seal.`（`JournalWriterLifecycle.java:422`） | 3b 证书与停靠证书的组合未定义（父设计开放问题 4）                                                                                                                                                                           |
| 子 Session                                                         | 资格中的 `lineage` 项（`:5131`）                                                                                           | 保守排除。子 Turn 本身就是协调器分派的 `ma_turn` 行，停靠 CAS 可直接适用；风险在于依赖它的 relay                                                                                                                            |
| wake 启动的 Turn（monitor、loop、automation、channel、子结果通知） | `isWakeOwnedInput`（`:2101`、`:5147`）                                                                                     | 这类 Turn 由 Harness 的 wake 泵运行，没有协调器持有的 `ma_turn` 行可停靠；冷加载时泵对"已尝试的 wake 输入"走 `settleCrashedWakeTurnAftermath`（`:1828`），按崩溃结算而不是恢复审批                                          |
| Hooks                                                              | 资格 `session.hooks`；生产者 `:4528`；`resumeSavedNativeBatch` `:4327`；接管 `:8386`                                       | continuation 不含 Hook 证据，恢复臂拒绝带 Hooks 的 Session。但 Hook 证据本身已持久化：每次 PreToolUse/PermissionRequest 都写 `hook_execution` 记录，并有按记录重放的读取方（`hosted-workspace-tool-turn.ts:3576-3740`）     |
| MCP                                                                | 资格 `session.mcp`；生产者 `:4528` 及工具白名单；恢复臂 `:8651`                                                            | 恢复时要求工具定义与冷加载后重新发现的声明深度相等；不保留目录时 MCP server 可能宣告不同定义，导致停靠后无法恢复                                                                                                            |
| extension command-step 审批                                        | 资格 `continuation.plan.commandStep !== undefined`（`:5160`）                                                              | 接管恢复臂已支持（`extensionsCommandStepTakeover`，`:8389-8394`，允许带 Hook catalog），资格只是没放开                                                                                                                      |
| `uncaptured` 批次                                                  | 生产者拒绝：Workspace Shell profile 的普通批次、白名单外的工具、Hooks/MCP、超过 64 KiB 的计划、无摘要的调用                | 最常见的来源是 Shell profile 下的 `run_shell_command` 审批：G3 为原生文件建立了 continuation，派发前的 Shell 只在 public children Session 上有（#15171，§4.8）；其他 Shell profile Session 需要自己的正面证据（G3 §4.3）    |
| v1/v2 审批                                                         | 恢复拒绝含 v1/v2 的批次（G3 §4.1）                                                                                         | 只存在于升级前写入的等待，会自然消失                                                                                                                                                                                        |

### 1.2 一条不变量决定了扩展顺序

冻结后的状态对 journal 而言等同于"进程在等待点被 SIGKILL"（父设计 §4.2）。因此**停靠覆盖面永远不能超过冷恢复覆盖面**。每个切片都必须先让冷恢复接受这种等待，再在同一切片放宽停靠资格。这也意味着每个切片顺带修好了同类等待的崩溃恢复：今天一个等审批的 monitor Turn 遇到 Harness 崩溃，会被按崩溃结算，而不是继续等待。

## 2. 目标与范围

目标：

- 把首个增量排除的等待形态逐项变为可停靠，或者明确说明不支持及理由。
- 每个形态复用 G3 审批 continuation 驱动器与父设计的证书、CAS、解除停靠机制，不另起一套停靠/恢复协议。
- 每个切片单独可评审、单独可回退，并且只放宽共享资格函数中属于它的那一项。

非目标：

- 停靠"父 Session 等待子结果"（`agent` 调用中的父 Turn）。这是一种新的等待类型，没有 Action，需要单独设计（见 §9）。
- 停靠期间交还 Turn 的 Runtime 成员资格（父设计开放问题 2）。
- 公开 Workspace Shell profile + MCP 的 Session：第一阶段从不挂起它们（需要 lifecycle authority）。
- 恢复 v1/v2 等待（§4.8）。
- 团队计划审批。父设计开放问题 3 列出了它，但本文没有分析它的恢复路径，因此它保持常驻，需要单独分析。

## 3. 总体方案

1. **P0：先合并资格函数。** 把冷恢复在恢复审批 continuation 之前要求的 Session 形态条件（无 Hooks、无 MCP、有工具 owner）抽成一个函数，供停靠资格和两个冷恢复入口（接管加载与常驻 redrive）共同调用。journal 状态条件，即 continuation 查找和原始 Prompt，本来就是共享的辅助函数。停靠比恢复更严的条件（lineage、wake 所有权、command-step、grant 能力位）保留为停靠专属条件，各自带一个原因；后续每个切片删掉其中一项，或者放宽共享条件。#18115 已把这次合并列为后续项。之后每个切片只改这个函数加上对应的生产者或恢复臂，不再出现两份"看起来等价"的条件。
   - **拒绝原因。** 停靠资格对每个被拒的等待中 Turn 返回带类型的原因，Harness 在 `suspensionStats` 中、与第一阶段其他计数并列统计这些原因，每个等待只计一次，记在最先让它保持常驻的原因下。现在 `actionParkCandidate` 拒绝时只返回 `undefined`，不说明原因。更糟的是，生产者没能捕获 continuation 的等待（Hooks、MCP、Shell profile、不支持的工具、超大计划）根本不会登记，资格判断连看都看不到。因此 P0 让每个持久化等待都登记：continuation 生产者返回拒绝原因而不是 `undefined`，永远不能停靠的等待带着这个原因登记，extension command-step 等待以 `command_step` 登记。这份计数用于 §6 的顺序调整，并回答开放问题 3。
   - **暴露方式。** #18173 把 `suspensionStats`（包括这些计数）放到实例的内部 metrics 接口上。
   - **没有 Workspace。** 没有 Workspace 的 Session 从不停靠，P0 用测试固定了原因。缓存未命中时，除非开启了 verified recovery，决定投递发给这类 Session 的是普通加载，而普通加载会拒绝未结算的 Turn。但 connector 不会给它发送 tool profile，而没有 tool profile 的 Session 不会得到审批策略（`hostedApprovalForTurn`）：它的工具调用从不请求审批，连 memory 写入也不会，提问也不被接受，所以永远不会有 Action 在等待，也就没有可登记停靠的等待。没有 Runtime 的 memory continuation 只出现在 Workspace Session 上，而它们的决定投递发出的是被动加载。如果将来审批扩展到没有 Workspace 的 Session，它的决定投递必须先改发被动加载。
2. **按切片扩展**（§4），每个切片包含三部分：冷恢复的生产者或恢复臂改动、共享资格函数里的一项放宽、对应的故障与真实进程测试。
3. **契约变化由能力位把关。** 改变 seal 证书形态的切片（S2、S4）由控制面在 writer grant 中多公告一个能力位，Harness 只在看到该位时发送新形态的证书。不新增配置项，能力位随 `qwen.managed-agent.action-parking.enabled` 一起公告。理由：冻结之后 seal 被拒是不可逆的 teardown 失败，虽然有界恢复能收敛，但不应依赖"不支持混跑"来兜底。

## 4. 切片设计

### 4.1 S1：纯图片 Prompt

- **方案。** 放宽停靠资格与两条恢复臂共用的检查 `hostedOriginalPromptText`。user 记录带文字的 Prompt 不变。没有文字时，通过 `readHostedInput` 读回原始输入：带附件的 `hosted-harness` 输入从空文字重新开始，与它的在线 Turn 一致，因为 `executeHostedTurn` 自己会读回附件。其他来源仍要求有文字，因为它们只能依靠文字回退。恢复臂里所有检查 Prompt 文字的地方都用这个函数，包括原来各带一份副本的保存模型请求检查与 memory、skill 结果检查，所以纯图片 Turn 在这些阶段崩溃后也会恢复。
- **已确认。** journal 恢复出的 user 记录带有 inline 图片，所以今天已允许停靠的"文字 + 图片"Prompt 不需要收紧。Harness 测试 "resumes a parked approval with the original image still in its history" 让一个"文字 + 图片"Prompt 停靠、冷加载后 Allow，恢复时交给 model 的历史里仍以 inline 数据保留着原图。该测试替换了 model 函数，因此不会构建请求。发请求时的驱逐不会改变这个结论：每次请求都会在同一轮里，把它从自身历史中驱逐的图片放进内存中的 `InMemoryImagePayloadStore`（`packages/core/src/services/image-payload-references.ts`），再重新附上最近的几张，所以冷加载后 store 为空不会丢图；该模块的 core 测试就是从全新的 store 开始的。因此恢复后的第一次请求对待恢复出的图片，和线上 Turn 在工具调用之后的请求完全一样，本切片的测试检查的是恢复出的历史（§7）。
- **已确认（#18164）。** 运行选项 `prompt: text`（`hosted-harness-session.ts:4486`）的消费方接受空字符串：纯图片 Prompt 的线上 Turn 本来就以空文字运行；恢复时这个选项只用来开启 Turn 的预算，从中解析不出任何指令。S1 的停靠测试和崩溃测试都以空文字恢复。
- **改动面。** 仅 Harness。

### 4.2 S2：后台任务 + 审批

- **方案。** seal 同时携带 3b 的 background hold 与 `parkedTurn`。Harness 只在 writer grant 公告新的 `backgroundActionParking` 能力位时才发送这种组合，控制面与 `actionParking` 一起公告该位；Store 接受这种组合时不读该位，因为旧控制面从不公告它，也就不会收到这种组合。Broker 暂存的后台终态不再结束停靠，而是让停靠立即到期：停靠证书留在 head 上，唤醒时间改为暂存时间。遇到暂存工作的两条服务端路径都这样处理。seal 的 staged-wake 路径过去会清空停靠字段（父设计 §4.9 第 3 点），现在按这个唤醒时间记录证书。暂存事务（`JdbcRuntimeStageStore.stageBatch`，现在只设置 wake-pending 与重试字段）把唤醒时间提前，并用父设计 §4.6 的 store 方法解除该 Session 的 `hosted_action_parked` 行停靠。这样协调器立即重新分派该 Turn，而不是让被 wake 加载重建出来的常驻 Turn 无人消费事件流，一直等到 `retry_after`。
- **交错顺序。** 暂存事务和停靠 CAS 都先锁 Session 行与 head 行，因此二者串行，只剩三种顺序。(1) 在 seal 之前暂存：seal 记录的证书已经到期，CAS 以 `retry_after` = 当前时间停靠该 Turn。(2) 在 seal 与 CAS 之间暂存：暂存把证书的唤醒时间改为当前时间，此时还找不到已停靠的行；CAS 以 `retry_after` = 当前时间停靠。(3) 在 CAS 之后暂存：暂存提前唤醒时间并解除该行停靠。每种顺序下，分派扫描都会在下一轮取到该 Turn，也都不会走计入预算的 `stream ended before terminal` 重试，所以后台终态不会消耗 Turn 的重试预算。每种顺序都是 S2 的验收用例（§7）。如果 wake 恢复加载在 CAS 之前取得 writer，它会像任何取得 writer 的操作一样清除证书（父设计 §8），这次 CAS 退回一次普通重试。
- **加载路径。** wake 恢复加载带接管标志（已确认）：扫描的 `recoverForWake` 只带被动标志，wake 栅栏的 `activateForWake` 带 drive 标志，两者都由 `QwenHostedHarnessConnectorTest` 固定；Harness 测试表明带其中任一标志的加载都会接管停靠的审批 Turn。因此 `takeoverFlags` 为真，会进入审批恢复臂重建等待者。协调器的驱动加载随后按 #17521 的附着规则与之收敛，并从已消费水位重放。后台通知作为 wake 输入挂起，直到 Turn 结算后才由泵投递。在此期间存在其他待处理输入，所以 Session 不会再次停靠。这是有界的：每个后台终态最多导致一次重载。
- **不变量。** 停靠 CAS 不读 background 字段。background hold 的证明仍由 3b 负责；`parkedTurn` 的证明仍是"唯一的活跃 Turn 处于可停靠等待"。两份证书互不推断。
- **改动面。** Store 的 seal 校验、seal 的 staged-wake 路径、暂存事务、grant 能力位；Harness 侧放宽资格中"无后台持有"这一项，并在 `parkedTurn` 旁发送 `backgroundHeld`。

### 4.3 S3：子 Session

- **为什么能复用 CAS。** 子 Session 的 Turn 是协调器分派的 `ma_turn` 行，`ChildResultRelay` 读取它时只对终态和几个特定错误码有动作，`RUNNING` 一律视为等待。停靠后的行仍是 `RUNNING`，`hosted_action_parked` 不命中任何分支。子 Session 不启用 live poll（`hostedApprovalForTurn` 在有 `lineage` 时关闭它，`:997`），因此证书不带 `approvalRevision`。
- **前置条件。** [无状态 Harness 设计](2026-11-16-managed-stateless-harness.zh-CN.md)的冷启动准入一节把 relay 尝试预算缺口列为第一阶段前置条件：session-message 投递、子结果投递与 automation fire 仍会把等待计入尝试预算，冷启动突发时可能把消息结算为 cancelled/unknown。测试确认 session-message 投递的缺口仍在：回执、对账或发送方步骤遇到 `hosted_session_closing` 或 `hosted_session_open_busy` 时都会扣一次尝试，而停靠中的子 Session 在每个重新加载它的步骤上都会遇到这两个错误码。本切片在这里按 command 分支已有的做法关闭缺口：relay 在心跳间隔后重试，不扣尝试次数。closing 等待仍由 Harness 设上限：无法完成的 teardown 会升级为 `hosted_session_teardown_blocked`，这个错误码照常扣预算；冷打开名额会自行释放。子结果投递与 automation fire 仍把这些等待计入预算，在该设计中仍记为欠账。子结果投递只在 stop 时调用子 Session 的 Harness，而 stop 已由 #17681 豁免；其他步骤都发往父 Session，而子 Session 自己不会再启动子 Session，所以永远不会是父 Session。
- **方案。** 资格函数放开 `lineage`，保留其他条件。待处理的 session message 是 wake 所有的输入，有它时不停靠；relay 的重载会把 Session 带回来。
- **收益说明。** 父 Turn 仍处于 `agent` 调用中并常驻，所以本切片只释放子 Session 的常驻进程。要实现整棵树的零常驻，还需要 §2 非目标中的"父等子"停靠。
- **已验证。** 本切片之前，子 Session 的审批在 Harness 于等待中死亡后就已能恢复，所以开放停靠不需要改恢复路径。冷恢复后，直接 public 子 Session 的单问题批次会重新获取原 Runtime，在等待期间交还挂载，收到决定后再次获取，与根 Session 一致（`questionChild`）。`MESSAGE_TURN_WAIT_MS` 只在子 Session 的 Turn 行进入终态后才生效；停靠后的行仍是 `RUNNING`，所以停靠时长超过这个上限、且有消息在等待时，relay 仍然只是等待。放开这一项后，子 Session 中由 wake 启动的 Turn 也按 S4 的条件停靠，而 wake 恢复扫描本来就会选中子 Session 的 head。

### 4.4 S4：wake 启动的 Turn

这一切片最大，分两步：先做 monitor、loop、automation 和子结果通知；channel 与 `pr_event` 另有回复计划和渠道结算，放到 S4b。

- **Harness 恢复臂。** 泵在处理"已尝试的 wake 输入"时，如果其检查点处于 `await_action`，并且共享资格函数认可 continuation，就走审批 continuation 驱动器恢复这次等待，不再调用 `settleCrashedWakeTurnAftermath`。这一步单独上线就有价值：修好等审批的 wake Turn 的崩溃恢复。已在 #18170 实现。它还修好了测试中发现的一个更严重的故障：收尾从不把检查点从 `await_action` 挪开，所以它排入的后续 continuation Turn 无法启动，泵随之失败。泵把 continuation 当作该 Turn 运行，并和正常运行后一样结算、消费输入。覆盖范围是 monitor、automation、loop 和 child 结果 Turn 的原生审批；期间被取消的来源以已中止的信号恢复。仍会走到收尾的路径（已经因别的原因 blocked 的 Session、恢复不覆盖的形态）由 #18172 单独修复：它让收尾以 cancelled 结束请求，并推进 `await_action` 检查点。
- **证书。** 这类 Turn 没有 `ma_turn` 行，只能由 wake 恢复扫描唤醒，而扫描的 `findPending` 和 `claim` 只选取处于待扫描状态、且 `wake_retry_at` 已到期的 head（`JdbcWakeRecoveryStore.java:91-132`）。因此 wake 所有的停靠沿用 3a 的到期时间标记，而不是给扫描新增分支：seal 记录 `wake.pending`，`dueAt` 设为停靠的唤醒时间，于是既有的扫描及其索引会在停靠到期时选中这个 head。Store 只把 `wake.pending` 理解为"在 `dueAt` 加载这个 head"，这正是停靠需要的；扫描回放 journal 时，同样会把那条已尝试的 wake 输入算作待处理。获取 writer 时会清除证书，但保留 `is_wake_pending`，并把 `wake_retry_at` 限制到兜底节奏（`JournalWriterLifecycle.java:274`），所以清除证书后又崩溃的 writer 会把 head 留给既有扫描。没有这个标记就做不到：停靠 seal 写入的是 `is_wake_pending = FALSE`，获取 writer 后 head 不再处于待扫描状态（已确认，由 `WakeSealStampTest` 固定）。`parkedTurn` 增加 `owner: 'wake'`，记在可空列 `ma_session_head.wake_seal_parked_owner` 中，由同一个 seal UPDATE 写入、获取 writer 时清除；按本模块的规则直接修改 V1 基线，不加迁移。Store 现有的"停靠 Turn 不能与 wake-pending seal 共存"规则改为"停靠恰在 owner 为 `wake` 时声明 wake"：协调器的停靠不能声明 wake，wake 所有的停靠则必须声明，否则没有任何东西会加载它。Harness 只在 writer grant 公告新的 `wakeActionParking` 能力位时才发送这种形态，控制面与 `actionParking` 一起公告该位；停靠资格在第一轮和闸门下的复查中都要求这个能力位。与 S2 一样，Store 不读该位：旧控制面从不公告它，也就不会收到这种形态。
- **唤醒来源。** 决定：`ACTION_RESPONSE` 投递在缓存未命中时会加载 Session（`doResolveAction`），这次加载必须是被动接管加载。对 Workspace Session 确实如此（已确认，见 §4.7）。没有 Workspace 的 Session 从不停靠，因为它没有审批策略（P0），所以决定投递发给它的普通加载永远不会遇到停靠。取消不需要额外步骤（已确认）：公开 API 与 Web Shell 的 Turn 取消都要求存在 `ma_turn` 行，所以 wake Turn 只能经由其来源自己的 Harness 操作（automation 运行的 `cancel_run`、child 运行的停止）或 Session 关闭来取消，而这些操作都会先做一次自己的加载，正是这次加载唤醒了停靠；普通加载会接上这类 Session，由 Harness 测试 "attaches a Session whose wake Turn died in its approval wait through a plain load" 固定。审批模式变更：策略变更是一个只解除 `ma_turn` 行停靠、不加载任何东西的 SQL 事务（`AgentSessionPolicies`），所以它要在同一事务中把 head 的 `wake_retry_at` 置为当前时间，由扫描在下一轮选中这个 head。该事务会先经过忙碌闸门，而闸门的豁免目前要求证书恰好对应一个活跃、一个已停靠的 `ma_turn` 行（`AgentActionParking.certificateMatches`）。wake 所有的证书改用"没有活跃的 `ma_turn` 行"来证明，并保留相同的 seal 修订、审批修订与"没有外来 requested Action"检查，以确保被停靠的等待是该 Session 唯一的活跃工作。到期：由标记的 `dueAt` 处理。
- **资格细节。** 停靠资格接受的恰好是恢复臂能恢复的。来源必须是上面四种之一，判断用的是泵的恢复与停靠资格共用的同一个谓词。计划必须是原生的：wake Turn 上的 extension command step 保持常驻，因为泵不会恢复它。"未结算输入"这一项的形态有变化：wake 输入归泵所有，所以 Session 未结算的 prompt 输入里从不包含 wake Turn 自己的输入，对 wake Turn 而言它必须为空；第二条 wake 输入仍会在闸门处被拒，因为闸门读取全部待处理输入。
- **以 Turn 行为依据的控制面读取。** 有两处读取把活跃的 `ma_turn` 行当作存在停靠 Turn 的标志，而 wake Turn 没有这一行。原生文件 Turn 在进入审批等待之前，就已把 Runtime 清理记为待偿。(1) 清理欠账扫描会跳过有活跃 Turn 行的 Session，否则就会对 wake 停靠的 Session 做仅清理加载，这会重新打开停靠，空闲一段时间后再次停靠，每轮扫描都如此。现在它也跳过当前 seal 带有停靠证书的 head，与已有的"seal 认证了后台持有就跳过"一致：恢复的 Turn 结算时会自己释放清理。(2) 恢复视图把这笔待偿清理算作未结算工作，又因为已 seal 的 Session 没有 Harness 证据，最终落到 `operator_required`。现在当前的 wake 所有停靠证书会像后台证书一样，认证停靠 Turn 自身的待偿义务，所以视图显示 `ready`，与带有延迟 wake 输入、由扫描在到期时加载的已 seal Session 一致。
- **与 3a 的关系。** 若同一 Session 还有延迟的未尝试 wake 输入，首个增量仍不停靠，因为"唯一待处理输入"这一条件不变。
- **S4b：channel 与 `pr_event` Turn。** 这两个来源加入泵的恢复与停靠资格共用的谓词，因此停靠和恢复方式与上面四种来源完全相同。证书、seal 规则、grant 能力位和那两处控制面读取都不看来源，wake 恢复扫描也早已统计这两个来源，所以控制面不变。不同的只有 Turn 之后的事。channel Turn 死在审批等待里时，原先交给 channel 漏斗处理，而漏斗不能再写一条用户记录：它让 Action 保持可决（`held`），Action 定局后推进等待，把 Turn 以 cancelled 结算且不回复，所以 Allow 从不会执行工具。现在泵先恢复这次等待，恢复后完成的 Turn 走普通的结算路径规划回复；结算与规划之间的崩溃仍由打开路径的对账覆盖。`pr_event` Turn 只在会话内部，不规划任何回复；它崩溃后原先走通用的崩溃善后。泵无法恢复的等待仍由 channel 漏斗结算。session-message Turn 的消费归消息中继所有，仍不纳入。
- **改动面。** Harness 泵与停靠资格、Store 的 seal 校验、审批模式变更事务及其忙碌闸门证明、grant 能力位、清理欠账扫描与恢复视图。

### 4.5 S5：Hooks

- **已有基础。** `hook_execution` 记录按 `${promptId}:${callId}` 持久化每次 PreToolUse/PermissionRequest 的输入与结果，`orderedHookInput` 能据此重算有效输入，而不重新运行 Hook。被等待的调用在请求人工决定之前，已经跑完了 PreToolUse 和 PermissionRequest。
- **Runtime owner**（2026-11-24 补充；从这里到 §4.5 结尾，代码引用对应 `main` 的 `f2c689c812`）。Hooks Session 的原生批次不跑在 Turn 作用域的 Runtime session 上。工具 Turn 取的是 Hook owner 的 broker（`this.mcp?.broker ?? this.hooks?.broker ?? …`，`hosted-workspace-tool-turn.ts:2524-2532`）。因此保存的计划里，`runtime.runtimeSessionId` 是 Hook owner 的 id；线上路径通过 `hooks.acquire()` 获取 Runtime（`:3403`），也不登记 Turn 清理欠账，因为 Runtime 由 Hook owner 持有。停靠 teardown 在 owners 步骤关闭 Hook owner（`hooks.close({ terminal: false })`，`hosted-harness-session.ts:5486`），这一步在 lease 步骤之前。关闭之后还剩下什么，取决于 owner 的种类：
  - **配置作用域 owner**（`extensions-components-<digest(sessionKey, configRevision)>`）。Hook 目录由生效的 extension 包提供。非终态关闭只交还 mount，同一 id 下的行仍可重新获取（R13-1），下一次加载会算出同一个 id。停靠期间配置修订号不会变化（S7，已确认）。所以 `resumeSavedNativeBatch` 的 owner 检查（`broker.runtimeSessionId === plan.runtime.runtimeSessionId`，`:4337`）能通过。随后它按计划中的 binding 与 generation 重新获取，不登记 Turn 清理欠账（`:4360`）。在带 Hook 目录的 Session 上，S7 的 command-step 恢复走的也是这条路径。
  - **activation 作用域 owner**（`hooks-activation-<digest(activationId, epoch)>`）。Hook 目录由 Session 定义固定。关闭会释放该 owner 的 Runtime session（`broker.release({ drain: true })`）。在 lifecycle v1 下，下一次加载会从自己的 activation 算出新 id，并在首次获取时释放更早的 owner，因此 owner 检查会拒绝。这样的等待在停靠之后无法恢复，崩溃之后同样无法恢复。lifecycle v2 会复用已记录的 id，但一个已释放的行能否按记录的 binding pin 重新获取，目前还不清楚。
- **决策。** S5 只在配置作用域的 Hook owner 上接受原生 Hooks 等待。
  - 这一条件放进共享形态函数，因此生产者、停靠资格以及三个恢复入口（接管加载、常驻 redrive、wake 泵）的判断一致。
  - 其他 Hook owner 一律以新的带类型原因 `hooks_activation_owner` 拒绝，捕获时和形态函数中都是如此，并由 P0 计数。
  - 要让 activation 作用域 owner 挺过停靠，需要两处改动：owners teardown 步骤在 Action 停靠期间跳过对它的释放，恢复出的批次接管一个更早的 owner。两者都会改变 `releaseEarlierOwners` 依赖的不变量（#13856）。这项推迟到 P0 计数表明 `hooks_activation_owner` 在真实负载中占比可观时再做。
  - 同时带 MCP 的 Hooks Session 在 S6 之前仍以 `mcp` 拒绝，因为它的 Hook owner 与 MCP 共用 broker。
- **方案。**
  1. 生产者：对配置作用域 owner，放开 `(this.hooks || this.mcp)` 中的 Hooks 部分。continuation 为每个调用记录等待前已完成的 Hook 发生 ID 及其结果摘要。
  2. 恢复：`resumeSavedNativeBatch` 接受配置作用域 owner 的 Hooks Session，并按上文方式重新获取。已完成的发生通过既有的 saved-output 路径读回。有记录但没有结果的发生视为不确定，恢复拒绝（G3 §4.2 第 5 步）。批准之后的 PostToolUse 是新的发生，执行前已证明未开始，正常运行。
  3. 接管：`takeover`（`!lifecycle && !session.hooks && takeoverFlags`，`hosted-harness-session.ts:8553`）不再一律排除 `session.hooks`，改由共享资格函数判断。Hooks Session 的每次非 lifecycle 加载都会跑一轮 `answerResumedTurnCalls`（`:8584-8608`）。存在可恢复的原生 continuation 时，这一轮必须跳过：它会把被中断的调用回答为"从未运行"，和 command-step 的 R9-1 一样会永久破坏 continuation。跳过条件要和 `commandStepPark` 一样，用在接管臂之前算出的谓词，这样裸加载也无法破坏 continuation。
  4. 资格：被等待调用的 PreToolUse 与 PermissionRequest 都已完成，或者可以证明没有配置。第一阶段的"无进行中的 Hook 操作"条件不变。
  5. 重放：continuation 本来就保存了每个调用经过 Hooks 之后的实际输入（`request.call`）。PreToolUse 与 PermissionRequest 的发生都已完成的恢复调用，跳过 `decideHookInputs`，直接使用这份输入。现在只要 `this.hooks` 存在，`decideHookInputs` 就会对每个请求运行，恢复出的请求也不例外（`hosted-workspace-tool-turn.ts:5890`）。再判断一次会拿 Hook 修改过的输入去比对原始 Hook 计划，从而抛出 `HostedHookInputConflictError`（`:4053`）。
- **已确认：启动 Hook 不会重新触发。** model driver 只在 `resumeFromToolResults` 与 `resumeModel` 都未设置时触发 SessionStart 和 UserPromptSubmit（`hosted-harness-model.ts:842`），而恢复原生批次会设置 `resumeFromToolResults`。model 测试 "resumes tool results without refiring startup Hooks or reapplying their rewrite" 固定了这一点。即使 SessionStart 还没有已完成的发生，恢复时这两个 Hook 也都不会触发，G3"不重新应用启动 Hook"的要求成立。
- **已确认，且与预期相反：恢复后的轮次看到的是已接受的 Prompt，而不是 Hook 改写后的版本。**
  - Harness 在 driver 运行之前，就把已接受的 Prompt parts 提交为该 Turn 的 user 记录（`hosted-harness-session.ts:4335-4355`）。
  - driver 只把 UserPromptSubmit 的 `updatedPrompt` 和启动 Hook 的附加上下文用在线上请求里。对第一条 Prompt，这两者都不会提交；只有排队消息会带着改写结果提交（`hosted-harness-model.ts:1166`）。
  - 同一个 model 测试表明，线上请求带有改写，而恢复后的历史里只有已接受的文本。下面的 Harness 测试表明，恢复后历史中的 user 记录就是已接受的 Prompt。
  - 崩溃恢复的 Turn 也是这样，所以停靠与崩溃仍然等价。但只要这些 Hook 改过 Prompt，恢复后的轮次就与线上轮次不同。S5 接受这一点（决策 7）。
- **已在配置作用域 owner 上确认：mount 交还与恢复后的 owner。** Harness 测试 "hands back a config-scoped Hook owner mount at park and resumes its Hooks on the same owner" 在带 PreToolUse 与 PostToolUse Hook 的 Session 上停靠一个 extension command step。
  - 停靠时，owner 关闭只交还该 owner 的 mount 一次，不释放该 id 下的任何行。
  - 批准之后，恢复出的批次在同一个 owner 上按计划中的 binding 与 generation 重新获取。
  - 等待前已完成的两个 PreToolUse 发生（`skill` 调用的，以及其 command step 的）只读回、不重跑。被批准步骤的 PostToolUse 在该 owner 上恰好运行一次。
- **仍需在 S5 自己的测试中验证。**
  - 上面停靠的计划是 command step，批次里没有已派发的原生文件工作。S5 仍需证明，第一阶段的"未结算 Runtime 工作"条件能排除所有会让 mount 交还被 R14-2 拒绝的原生批次。
  - 恢复后的运行没有为外层 `skill` 调用触发 PostToolUse。目前还没有和未停靠的运行做过对比。
- **改动面。** 仅 Harness，但触及 G3 生产者与恢复臂，需要 G3 的 A3/A6 故障门禁覆盖 Hooks 变体。
- **覆盖面（实现时发现，2026-11-24）。** S5 单独几乎停靠不到任何真实的等待。配置作用域的 Hook owner 只来自 extension 集合，而 extension 只在 Shell 和 MCP profile 上运行。Shell profile 的普通原生批次以 `shell_profile` 拒绝，public children Session 除外（§4.8）。每个 MCP profile Session 都带 MCP server，在 S6 之前都以 `mcp` 拒绝；Files profile Session 的 Hook 总是运行在 activation 作用域的 owner 上。所以 S5 与 S6b 一起交付（决策 9）。

### 4.6 S6：MCP

- **依赖。** 第二阶段的 `qwen.managed-agent.runtime-broker.mcp-parking.enabled`。只有连接与目录在挂起期间被保留、新 writer 按持久化 owner 身份重新获取时，冷加载看到的 MCP 工具定义才能保证与 continuation 中保存的定义深度相等。不满足时不停靠：停靠后才发现恢复失败，比保持常驻更糟。
- **方案。** 生产者把 MCP 工具纳入白名单；continuation 记录 MCP 配置的持久化修订与目录 pin。资格要求 MCP 停靠已启用、当前 grant 能续接同一 owner，并且批次中排在前面的 MCP 调用都已提交结果。如果仍有进行中的调用，第一阶段的"Runtime 工作未结算"条件已会拒绝。被等待的 MCP 调用尚未派发，批准后恰好派发一次。
- **continuation 与目录。** continuation 解析器的工具白名单（`hosted-approval-continuation.ts:55-63`），以及写死 `mcp: false` 的恢复请求（`hosted-workspace-tool-turn.ts:4433-4448`），都要支持 MCP 调用及其 MCP 请求身份。`ParkedMcpReclamationJob` 必须跳过 Session 持有审批停靠证书的 owner：`JdbcParkedMcpOwners.sealedFor` 目前只检查 `state = 'SEALED'`，因此 S6 要新增停靠证书谓词和回收测试，保证 continuation 固定的目录仍是 Session 会续接的那个；owner 一旦被回收，每次 pin 检查都会变成拒绝。
- **不变量。** MCP 调用没有原生文件那样的 prepare/receipt 协议，所以绝不重放已派发的调用；任何调用的派发状态不确定时都拒绝。
- **改动面。** Harness 生产者与恢复臂、Broker MCP owner 续接，以及 `JdbcParkedMcpOwners.sealedFor` / `ParkedMcpReclamationJob`；新增测试证明持有审批停靠证书的 owner 不会被回收。
- **S6b 细节**（2026-11-24 修订；本节以下的代码位置均指 #18236 的 `fd457e9d7c`）。回收守卫作为 S6a（#18234）先行合入。S6b 是 Harness 一侧的工作，与 S5 一起交付（决策 9）。
  - **开工前检查（已确认）。** MCP 工具在 model 中的名字是对服务器、服务器修订、目录修订和连接代次做摘要得到的（`hosted-mcp-session.ts:1496`），所以只有冷加载拿回完全相同的目录，停靠的 MCP 调用才能恢复。一个 Harness 测试在 Broker 声明支持 MCP parking 时，让 MCP Session 经历一次停靠式挂起：持久的 `mcp-*` owner 及其连接都被保留，重新加载时以 revalidate 重新发现、不做新的配置，下一个 Turn 看到的工具声明完全相同。一个 worker 测试表明，ping 有应答时，revalidate 的 discover 返回的整个目录都不变。
  - **pin 的边界。** 读 worker 的代码（`managed-mcp-runtime.ts:879-890`、`:1055-1070`、`:1103-1114`）可知：停靠期间服务器发出 `tools/list_changed`，会提高目录修订；连接已死，会以新的代次重建。两种情况下工具名都会变，现有的定义检查会拒绝恢复。这属于安全的失败方式，但停靠的 Turn 会结束，而不是继续。
  - **owner 条件。** 共享形态条件只在 MCP Session 的 owner 是持久的 `mcp-*` owner 或配置作用域 owner 时才接受它。有设置但没有配置行的 MCP Session 会取最近一次 Hook 执行的 owner（`hosted-mcp-session.ts:163-195`），这可能是 activation 作用域的 `hooks-activation-*` id；这种 owner 在捕获时和形态条件中都以 `mcp_activation_owner` 拒绝。带 MCP 的 Hooks Session 在 MCP broker 上运行 Hook，所以 Hook owner 条件同样接受恰好是已被接受的 MCP owner 的 Hook owner。
  - **无需新字段的目录 pin。** 每个 MCP 调用保存的输入已经写明了它的服务器、服务器修订、配置修订、目录修订和连接代次（`toolInput`，`hosted-mcp-session.ts`）。恢复时，恢复出的调用保留其 MCP 身份，并用保存的 runtime 调用 ID 通过 `toolInput` 重新推导输入。推导结果除 grant 外必须与保存的输入相等，否则拒绝恢复。读代码可知，停靠期间配置无法改变：Turn 活跃时 MCP 管理路由会拒绝，而停靠的 Session 只能通过接管加载回来（待 S6b 的测试验证）。
  - **grant。** 保存的 grant 租期为 300 秒，任何真实的停靠之后都已过期。执行循环本来就会在每个 MCP 调用 prepare 之前为它签发新的 grant，与线上路径相同，所以这个调用以续签后的摘要 prepare 并派发一次。
  - **资格（停靠专属）。** 新增拒绝原因 `mcp_not_parkable`：只要挂起会排空而不是停靠 MCP owner，就拒绝停靠，即 Broker 没有声明支持 MCP parking，或者某个保留的配置不处于 active、已结算且已连接的状态。这个判断就是 `suspend()` 已经使用的那一个，只暴露一次并共用。让 MCP Session 上的 command step 保持常驻的停靠专属条件被删除。
  - **恢复臂。** 接管臂像对待 Hooks Session 那样对待 MCP Session 保存的原生批次：只有显式的接管加载能恢复它，裸加载保持惰性，各个回答流程都跳过它。

### 4.7 S7：extension command-step 审批

- **方案。** command-step 等待登记一个真正能冻结的 freeze。停靠资格按接管恢复臂对 command-step 计划要求的 Session 形态条件接受 `plan.commandStep`：extension 已启用，且 Session 有工具 owner。这些条件做成一个共享函数，由两边共同调用，与原生审批那个函数并列。Hooks 的放宽只限 command-step 计划，与 `extensionsCommandStepTakeover` 一致，不依赖 S5。MCP Session 上的 command step 在 S6 之前保持常驻，尽管恢复会接受它。停靠资格不需要配置修订号条件，见下文。
- **已确认。** 对 Workspace Session，决定投递时的加载带有接管标志，并会接管停靠的 Turn。connector 测试 `resolvesActionsThroughAuthorizedColdAndCachedWorkspaceAttachments` 断言决定投递发出的冷加载带被动恢复标志；Harness 测试 "resumes a parked approval through the passive load decision delivery sends" 表明只带这个标志的加载会经接管恢复臂恢复停靠的审批。
- **已确认。** 对停靠中的 command step 做裸加载，返回 409 `turn_unsettled`，journal 里什么都不写，R9-1 守卫成立。Turn 未结算期间 extension 配置无法修改：所有会修改 extension 配置的路由在 Turn 活跃时都会拒绝，而停靠的 Session 只能通过接管加载回来，接管会让 Turn 重新活跃。因此 `resumeSavedNativeBatch`（`hosted-workspace-tool-turn.ts:4328`）拒绝的修订不匹配在停靠期间不会出现；即使出现，它也会表现为可重试的 503，而不是带类型的拒绝。#18166 中的 Harness 测试 "parks a command-step approval that a bare load leaves unanswered and the decision-delivery load resumes" 固定了这两点。
- **改动面。** 仅 Harness。

### 4.8 S8：`uncaptured` 批次

- **派发前的 Shell（S8a，已实现）。** G3 要求派发前的 `run_shell_command` 具备正面的 continuation 和所有权证据。最初的开工前测试对照 `main` 的 `7862c3eef3` 核实。
  - **Broker 不需要新增语义（已确认）。** Tool v3 的 Shell reservation 以 `dispatch = false` 做 prepare（`RuntimeBrokerService.java:995`）。用同一个 key 和 reference 再次 prepare，返回原来的 reservation，不会派发。同一个 key 下 `publicationId` 或 payload 摘要变了，会以 `runtime_idempotency_conflict` 拒绝（`:1654`）。执行结算之后，同一个 key 返回它原来的记录。
  - **public children Session 已经覆盖（已确认）。** 从 #15171 起，`publicChildAgentsVersion = 1` 的 Session 会捕获派发前的 Shell。生产者对它跳过 `shell_profile` 拒绝（`hosted-workspace-tool-turn.ts:4532`），并记录每个 Shell 调用的 `publicationId`（`:4620`）。`resumeSavedNativeBatch` 校验这个身份，再通过 `prepareV3` 用保存的 `runtimeCallId`、摘要和 `publicationId` 重新 prepare（`:4435`、`:6081`）。停靠资格里没有 Shell 相关的条件，所以这类等待今天已经能停靠。测试停靠了一个这样的等待，冷加载后 Allow，观察到一次带保存身份的 `prepareV3` 和一次执行。
  - **G3 审查（决策 8）。** [S8a 设计](2026-11-24-managed-shell-action-parking.zh-CN.md)（#18279）核对了两条通道上已有的 public-children 路径。用例矩阵在停靠及 Harness 死亡后分别验证 Allow、Deny、过期和代为放行的模式切换。后台 Shell 在发布通道上复用一次预留执行。真实进程验收记录见 §7。
  - **版本 0 公开 Shell。** #18303 覆盖了没有 public children 的 `hosted-workspace-shell/1`、`/3` 和 `/4` profile 的两条通道。读取端从 Session 定义识别保存的计划，并校验 Shell 调用的 `publicationId`（发布通道为 UUID，旧 Shell 通道为 `null`）。team-lead 等待记为 `team_lead_profile`。带 MCP 的公开 Shell 和已派发的 Shell 仍排除。
- **超过 64 KiB 的计划。** 暂不支持。P0 的拒绝计数会显示它的出现率；只有出现率可观时，才考虑把计划改存为非 inline 资源。
- **仍然排除。** `todo` 批次、没有 Runtime 的批次、不支持的工具和未计算摘要的调用都保持拒绝。
- **v1/v2。** 不支持。它们只存在于升级前写入的等待，G3 已明确遗留重建需要单独验证，收益随时间归零。

## 5. 决策与理由

1. **先冷恢复、后停靠，同一切片交付。** 停靠是"可控的崩溃"，任何形态的可停靠性都不能领先于它的崩溃恢复能力。
2. **先做 P0 合并资格函数。** 后续每个切片都要放宽资格；如果两份条件并存，每放宽一项都会制造一次停靠与恢复口径不一致的机会。
3. **wake 所有的停靠由扫描唤醒，不新建 `ma_turn` 行。** 为 wake Turn 补建分派行会改变它们的所有权模型，影响 relay 与泵的全部不变量。复用 wake 恢复扫描只需要一列加一个查询条件。
4. **MCP 停靠绑定 MCP parking。** 不保留目录的 MCP 停靠无法证明恢复时定义不变。
5. **子 Session 切片不顺带做"父等子"。** 后者是另一种等待（没有 Action、没有审批 continuation），混在一起会扩大 G3 必须证明的范围。
6. **S5 只在配置作用域的 Hook owner 上停靠。** 停靠 teardown 会释放 activation 作用域 owner 的 Runtime session，而在 lifecycle v1 下，下一次加载算不出该 owner 的 id。保留这类 owner 会改变释放更早 owner 时依赖的不变量。所以 S5 先把它记为 `hooks_activation_owner`，等测量表明值得做时再处理。
7. **恢复后的 Hooks Turn 在已接受的 Prompt 上继续（S5）。** UserPromptSubmit 的改写和启动 Hook 的附加上下文只进入线上请求，所以恢复后的轮次看到的是已接受的 Prompt（§4.5，已确认）。S5 接受这一点，不为此新增拒绝原因。
   - 读 `f2c689c812` 的代码可知，凡是 Hooks Session 从日志重建历史的地方，今天都已经是这样。之后的 Turn 读到的是更早 Turn 的已接受 Prompt。今天 Hooks 的崩溃恢复在继续某个 Turn 的 model 轮次时，也是从已接受的 Prompt 开始（`hosted-harness-session.ts:9156-9182`）。
   - 个人记忆召回的上下文，在今天已上线的停靠中也是如此：它只进入线上请求，恢复时不会重新召回。
   - 拒绝这类 Turn 会让大多数注入上下文的 Hooks Session 保持常驻，却挡不住上述路径本来就会暴露的内容。
   - 像排队消息那样把改写后的第一条 Prompt 也提交，会改变之后每个 Turn 的历史。这属于后续工作，不在本设计范围内。
8. **public children 的 Shell 等待继续停靠，无需临时拒绝（S8a）。** S8a 开始时，这类等待已能停靠。[G3 扩展设计](2026-11-24-managed-shell-action-parking.zh-CN.md)已完成该路径的审查。
   - 停靠没有引入新的恢复路径。Harness 在等待中死亡时，走的本来就是同一条冷恢复，所以决策 1 仍然成立。
   - 停靠让每个闲置的 Shell 审批都走这条路径。S8a 用例仍是启用 `action-parking.enabled` 的门槛（§8）。必跑层级 CI 验收结果见 §7。
9. **S5 与 S6b 一起合入（#18236）。** S5 单独放开的等待很少（§4.5），而目标形态，即同时带 Hooks 和 MCP 的 MCP profile Session，无论如何都需要 S6。S6 还必须放宽 S5 的 owner 条件，因为在那里 Hook owner 就是 MCP owner。回收守卫 S6a 先单独合入。

## 6. 推荐顺序与测量

| #18149 阶段 | 切片                                                         | 已合入 PR              |
| ----------- | ------------------------------------------------------------ | ---------------------- |
| 0           | P0 共享资格函数、类型化拒绝原因和实例指标                    | #18157、#18173         |
| 1           | S1 纯图片 Prompt 和 S7 extension command step                | #18164、#18166         |
| 2           | S2 后台任务 + 审批、S4 wake Turn 和 S4b channel / `pr_event` | #18187、#18194、#18203 |
| 3           | S3 子 Session 和 session-message relay 等待处理              | #18224                 |
| 4           | S6a MCP 回收守卫，随后一并交付 S5 Hooks 和 S6b MCP           | #18234、#18236         |
| 5           | S8a 开工前检查、G3 扩展设计和 Shell 实现                     | #18231、#18279、#18303 |

[CLI/daemon 埋点分析](https://github.com/QwenLM/qwen-code/issues/18149#issuecomment-7121083917)为切片排序提供了依据。Hosted 放量仍需完成父设计的 [§7 测量](2026-11-21-managed-action-parking.zh-CN.md#7-测量启用门槛)，包括目标负载下的停靠率和延迟，现由 [#20037](https://github.com/QwenLM/qwen-code/issues/20037) 跟踪。

## 7. 验证计划

每个切片都继承父设计 §11 的全部用例，并增加：

- **口径一致。** 对同一 journal 状态，停靠资格与冷恢复臂给出相同回答。覆盖本切片放开的形态，以及仍被排除的相邻形态。
- **崩溃等价。** 先对本切片的形态做"等待中 SIGKILL → 另一代 Harness 接管 → 决定"，确认冷恢复正确，再做"停靠 → 冷加载 → 决定"。两者的 journal 结果应一致。
- **P0**：没有 Workspace 的 Session 不会打开任何 Action，连 memory 写入也不会，所以永远不会登记可停靠的等待。
- **S1**：纯图片 Prompt 停靠、冷加载后 Allow，以及它的 Harness 在等待中死掉、由新的 Harness 接管后 Allow，两种情况下工具都只执行一次，恢复后的第一次模型调用都从空文字开始，历史里带着原图。
- **S2**：停靠期间后台终态到达，解除停靠、Turn 恢复，通知在 Turn 结算后投递；工具与通知各恰好一次。覆盖在 seal 之前、在 seal 与 CAS 之间、在 CAS 之后暂存这三种顺序。
- **S3**：child Session 的审批停靠时证书不带审批 revision，冷加载并批准后工具只执行一次；Harness 在等待中死亡后，新的 Harness 以同样方式完成它。停靠的 child Turn 超过 relay 的消息 Turn 等待时间后仍被当作等待；单问题的 child 批次在冷恢复后交还挂载（`questionChild`）；session-message 步骤遇到 closing 或冷打开名额已满的 Session 时不扣尝试次数。
- **S4**：由 monitor 通知、loop 触发、automation 运行和 child 结果启动的 Turn，各自停靠后分别走决定、模式变更、到期，以及来源支持时的取消，不经协调器都能完成；清除证书后又崩溃的 writer 会把 head 留给扫描；泵不再按崩溃结算 `await_action` 的 wake 输入。wake 停靠 Turn 的待偿清理既不会进入清理欠账扫描，也不会让恢复视图变成 `operator_required`。S4b：channel Turn 与 `pr_event` Turn 在停靠之后、以及其 Harness 在等待中死掉之后，都能经由决定完成；完成的 channel Turn 恰好规划一条回复。
- **S5**：已完成的 PreToolUse/PermissionRequest 在恢复后不重新运行（用发生计数断言）；只有记录、没有结果的发生导致拒绝；SessionStart/UserPromptSubmit 不重新触发；另有单独用例覆盖 PreToolUse 的 `updatedInput`、PermissionRequest 的 `decision.updatedInput`，以及 Hooks 在第一个审批之前已为兄弟调用运行过的批次。extension 包提供的 Hook 目录（配置作用域 owner）能停靠并恢复。Session 定义提供的 Hook 目录（activation 作用域 owner）在捕获时、停靠资格判断时以及三个恢复入口处都以 `hooks_activation_owner` 拒绝。启动 Hook 改过 Prompt 的 Turn 能停靠，并在已接受的 Prompt 上恢复。对原生批次，停靠时的 mount 交还成功，批准之后的 PostToolUse 在恢复出的 Runtime session 上恰好运行一次。
- **S6**：在 MCP parking 开启和关闭两种配置下，开启时可停靠，关闭时不停靠；恢复后工具定义相等，已派发的 MCP 调用不重放；持有审批停靠证书的 owner 经过回收作业的空闲窗口扫描后仍保留原目录。退回到 activation 作用域 Hook owner 的 owner，在捕获时、停靠资格判断时以及每个恢复入口处都以 `mcp_activation_owner` 拒绝。同一个 owner 上的 Hooks 加 MCP Session 能停靠，并且在停靠之后和 Harness 在等待中死亡之后都能经由决定完成。裸加载不会回答停靠中的 MCP 批次。
- **S8a**（已经能停靠的 public children Shell；决策 8）：Shell 审批分别经由 Allow、Deny、到期，以及代用户放行的审批模式变更完成，每种都要覆盖停靠之后和 Harness 在等待中死亡之后两种情况。Allow 和模式变更用保存的 reservation 重新 prepare，并恰好执行一次；Deny 和到期执行零次。后台 Shell（`is_background`）的审批要么能停靠并恢复、不启动第二个进程，要么在捕获时和停靠资格判断时都以带类型的原因拒绝。
- **真实进程与 MySQL 8.4**：每个切片至少一个"停靠 → 换代 Harness → 决定"用例进入必跑 CI 层级；H2 结果不能替代。

截至 2026-12-12，全部切片的必跑层级 Linux/MySQL 8.4 真实进程验收已补齐：[#18276](https://github.com/QwenLM/qwen-code/pull/18276) 与 [#18353](https://github.com/QwenLM/qwen-code/pull/18353) 覆盖 public-children Shell、两条通道的版本 0 Shell 以及 Hooks + MCP；[#18410](https://github.com/QwenLM/qwen-code/pull/18410) 覆盖已停靠 Shell Action 的健康池接管；[#18419](https://github.com/QwenLM/qwen-code/pull/18419) 与 [#18453](https://github.com/QwenLM/qwen-code/pull/18453) 在 `hosted-harness-mysql` 中补充并稳定了 S1、S7、S2、S3、S4 和 S4b 用例。全部逐切片用例已在 `main`（`fa1267553c`，2026-12-10）的 [`SDK Java` 运行 48632455044](https://github.com/QwenLM/qwen-code/actions/runs/48632455044) 全部通过。本地 macOS MySQL 8.4 受控基线已记录于 [#18149](https://github.com/QwenLM/qwen-code/issues/18149#issuecomment-7438443880)；剩余父设计 §7 启用测量、三段延迟拆解埋点以及无监听 pull 模式下的 `suspensionStats` 暴露由 [#20037](https://github.com/QwenLM/qwen-code/issues/20037) 跟踪。

## 8. 验收标准

- 每个切片上线后，不符合该切片条件的等待行为完全不变，既有测试结果不变。
- 新放开的形态在一个空闲周期后干净停靠；在决定、取消、模式变更（如适用）、到期四种情况下，各自通过一次冷恢复完成原 Turn，Action、Prompt、批次身份不变，Allow 恰好执行一次，Deny 零次。
- 同一形态在等待中崩溃时，也通过冷恢复继续，而不是被结算为失败。
- §7 列出的真实进程、MySQL 与故障用例在 CI 中通过，父设计 §7 的测量完成后才在部署中打开 `action-parking.enabled`。

## 9. 开放问题

这些问题都不阻塞开发。问题 1–3 都先按下面的默认做法实现，测量后再回头调整，之后的调整都不需要改协议或数据库结构。问题 4 不在本设计范围内。

1. **停靠中的 wake 启动 Turn，改审批模式的延迟（S4）。** 这条路径把 `wake_retry_at` 置为当前时间之后，延迟上限是 wake 恢复扫描的间隔（默认 2s）；取消会自带一次加载。
   - 默认：只靠扫描。普通的停靠 Turn 本来就靠分派扫描（1s）重新分派，父设计也把"提交后立即触发一次加载"当作降低延迟的优化，而不是正确性要求（父设计 §4.6）。
   - 如果测得的延迟不可接受：在提交后直接触发一次加载，只是多一次调用。
2. **组合停靠的最短停靠时长（S2）。** 后台终态频繁的 Session 可能因为反复停靠、重载而得不偿失。
   - 默认：不设。这只关系到调优，不关系到正确性，而且功能默认关闭。
   - 如果测量显示反复停靠、重载：在 Harness 资格判断里加一个常量。证书和控制面都不受影响。
3. **超过 64 KiB 的计划和派发前的 Shell 在真实负载中的占比。** 只影响 S8 值不值得做、什么时候做；P0 到 S6 不受影响。在 `suspensionStats` 暴露给运维之后，由 P0 的拒绝计数回答（见 P0）。
4. **"父 Session 等待子结果"的停靠**（§2 的非目标）。没有 Action，需要独立的等待证明与唤醒来源（子 Turn 终态）。它是子 Session 树实现零常驻的必要条件，需要单独提案。

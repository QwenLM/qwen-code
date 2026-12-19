---
title: '跨会话轮内投递'
date: '2026-10-05'
status: 'implemented'
---

# 跨会话轮内投递

[English](2026-10-05-cross-session-mid-turn-delivery.md) | [简体中文](2026-10-05-cross-session-mid-turn-delivery.zh-CN.md)

## 问题

基础的跨会话消息机制只在接收会话进入 Idle 状态时才投递已接受的 peer 消息。
因此，一个长时间的 agentic 任务——连续的工具轮、始终不回到 Idle——会把所有
传入的转向指令（包括 "stop and re-check the lease" 这类）压到整个任务结束。
线路上早已带有 `priority`（"now" / "next"）字段，但接收方忽略它；协议文档
把它描述为预留给未来中断路径的字段。

放松轮内投递有特定危险：peer 不携带本会话用户的任何权限，因此一个无人值守的
机制会让另一个会话——或者被提示注入的工具输出诱导模型运行的脚本——在用户
没有注视的时候转向正在运行的轮次。

## 目标

- 允许标了 `"now"` 的发送方在工具轮边界转向接收方的运行中轮次，且仅在接收方
  的操作员已选择开启时生效。
- 以结构性方式保留用户的知情地位：投递落在工具轮之间（绝不在请求进行中）、
  绝不越过接收方自己已排队的输入、绝不打断 Goal 轮。
- 限制 peer 可强加的成本：每个时间窗内被转向的消息数量设上限，且不静默限流
  ——每个窗口用户会看到一行暂停提示。
- 不丢失任何内容：现在未投递的信封会在轮次边界投递；提交失败的批次会完整地
  回到队列。

## 非目标

- 打断进行中的模型请求（不在流中途取消）。
- 发送方控制的紧迫性：`"now"` 只是请求；由接收方的设置、队列状态与 Goal
  归属权决定是否投递。但在回合中边界排队的 peer 之间，它确实决定先后顺序
  ——边界抽取会跳过一个 `next` 去取更靠后的 `now`——而 idle 抽取保持到达顺序。
- 区分"转向已获准"与"被延后"的回执：`delivered` 仍然只表示"已排队给模型"，
  线路不得向发送方泄露接收方策略。

## 方案设计

新增两个设置，对 workspace 均只可收紧：`agents.crossSessionMidTurn`
（boolean，默认 `false`）与 `agents.crossSessionMidTurnBudget`
（integer ≥ 0，默认 `3`，经 `peerMidTurnBudgetOf` 读取：有限数向下取整，
负数钳制为 `0`，其余非有限数回退到默认值；`0` 表示关闭——因此手写的
`-1` 是 fail-closed，而不是 fail-open）。

在 `use-llm-stream.ts` 的每个工具轮边界，先完成 steer 与 teammate 的 drain，
随后边界不传批次大小地调用 peer drain，至多取走一个信封——每边界一个信封
是 drain 自己的规则，不是调用方选定的数字。该信封经过与 idle drain
相同的收件人复核（`drainQueuedFrame`，过期 pin 会以 `misaddressed` 回执结清），
并加入工具结果的提交内容，因此 `function_response` 块仍位于用户内容之前。
四道闸门会将其排除——drain 为 null（功能关闭或无收件箱）、Goal 轮占用会话、
continuation 已分离、continuation 已取消——每种排除都让信封留在队列中，
绝不丢弃。

排序由一条屏障规则管辖——排队在等待中信封之后的用户文本绝不越过它——但两条
路径各自按自己真正能够投递的范围施加。idle 路径上每个等待中的信封都会被投递，
因此 `popNextSubmission` 在第一个 peer 条目处停止。在边界上，`drainQueue` 只
在本边界此刻真正能取走的那个信封处停止：即本边界自己的 steer 抽取完成后
留在队首的第一个 `"now"`，窗口预算还有余额，且收件人 pin 是本边界能满足的。
那次抽取先执行，正是它的移除
把信封提升到队首，因此扫描会越过它取走的条目，并在它无法取走的条目处停止——
那样的条目是 pop 会撞上的墙，其后的任何条目都不归本边界投递。若按队列此刻的
样子、而非按 pop 将会看到的样子判定屏障，就会放行用户文本，使其在同一次提交
中越过信封。本边界无法投递的信封不构成屏障（过期 pin 的 `"now"` 正是具体
情形：pop 仍会消费它并以 `misaddressed` 回执结清，但它在本边界什么都送
不出），否则就会为了保住一条本边界永远不会投递的消息的位置，而把用户自己的
输入扣住整整一轮。peer 文本绝不
进入原始字符串的 steer 通道：那会丢失归属，并进入用户预处理路径。

投递像 idle 路径一样写入日志——`recordNotification` 存投影文本，外加重试债，
使接受后才失败的轮次不会随着 Retry 路径弹出的孤条而丢失信封。结算经由一个
carrier 恰好执行一次；其 restore 会把两个已 drain 的批次放回队列，且 peer
批次先于 steer 批次恢复——因为两者都是头插，最后执行的一方占据队头。恢复的
条目保留 `peer: true`（而在 resume 时，`display.peer` 标记由记录中的原始
parts 重新推导——parts 存有信封，而已存 displayText 字段只有投影）。

限流逻辑在 `PeerMidTurnBudget` 中：五分钟的滚动窗口、每个实际投递的信封
`tryConsume` 一次、结算证明未送达时 `refund`、以及只读的 `hasAllowance`
预探——窗口用尽后在 pop 之前就短路返回，而不是每个边界都跑一遍
pop → stale-pin → restore 的往返。每窗口一次的暂停提示在短路路径上依然保留，
但仅当确实有信封在等待时。预算以会话 id 为作用域：`/clear` 会原地替换 id，
因此 id 变化时窗口与提示节流一并重置。

## 设计决策与理由

- **默认关闭，同意权属于接收方。** 轮内转向把投递点从有人注视的边界移到了
  无人值守的边界；是否开启应当由接收会话的操作员说了算，而不是发送方。
  文档化的同意范围覆盖任何被接受的 `"now"` 帧：与本会话同审查类的其他会话
  （即 mode-parity 默认免审核投递的那一类）、受信 controller、用子令牌启动
  的本会话自有进程，以及声明本会话自身审查类的同用户进程——这一声明没有任何
  认证背书。操作员设置的 `agents.crossSessionInbound`——`accept`、`hold`、
  `refuse`，或按 hold 处理的不可解析值——凌驾于这四类之上：`accept` 整体短路
  发送者类别判断，此时任何能触达本会话 socket 的同用户进程都会被投递——连同
  轮内转向资格——无论它声称什么类别，甚至不声称任何类别；`hold` 与 `refuse`
  则连自有进程与 controller 帧也一并暂存或拒绝。
- **每个边界一个信封。** 话多的 peer 可以拖慢一个轮次，但绝不能霸占它：
  无论预算多少，每个工具轮至多一条 peer 消息。
- **每五分钟窗口预算 3。** 刻意远低于 hold 上限（50 个信封）：被 hold 的
  消息只占用会话本就要付出的存储，而被转向进运行中轮次的信封消耗的是本会话
  真实的模型算力——即便处理得当。常量放在 `packages/settings/src/config/mid-turn-constants.ts`
  （以 `@qwen-code/settings/config/mid-turn-constants.js` 导入）这个零依赖叶子模块里，settings schema 因此可以使用该默认值，而无需从配置
  依赖图向 core 建立运行时边——CLI 有三个套件对该依赖图做了部分 mock，直接
  导入曾让它们在收集阶段全部失败。
- **不可解析的值 = 默认值，而不是"无限制"。** 上限存在的理由是 peer 消耗本
  会话的模型算力，因此任何解析失败都不可能是"没有上限"；`0` 是显式关闭，
  且每个界面都如此说明。负数是可解析的，会钳制为 `0`——这正是 fail-closed
  的方向；小数则向下取整。
- **每窗口至多一次提示，且仅在有东西等待时。** 静默限流正是当初的症状；而
  无条件提示会让一个"已限流但空闲"的会话打印出限流了个寂寞的行文。
- **结算失败时 refund。** 被恢复的批次稍后由 idle drain 投递，为本未到达
  模型的批次扣预算，会让反复取消在什么都没送出的情况下饿死预算。
- **两条路径回执相同。** 告诉发送方它的转向被延后，既泄露接收方策略，又会
  招来紧迫性洪水。

## 约束

- `packages/settings/src/config/settingsSchema.ts` 与 `settingsUtils.ts` 不得在
  运行时导入 `peerMessaging` 模块；轮内常量一律来自该叶子模块。两个方向都由
  `eslint.config.js` 强制：针对 `packages/settings/src/config/mid-turn-constants.ts`
  的 `@typescript-eslint/no-restricted-imports` override 禁止叶子的运行时导入
  （仅类型导入放行）；针对 `packages/cli/src/config/**` 与
  `packages/settings/src/config/**` 的 override 禁止 config 模块导入 peer 运行时
  （叶子已移出 `peerMessaging/`，因此无需例外）。
- `boundaryEnvelopeTexts` 必须保持推送顺序：合并 strip 移除的是精确的尾部
  后缀，另一批次恰为尾部时按批 strip 会静默失效。
- `drainQueue` 的 rest 计算基于对象身份——屏障会把本可 drain 的条目留在队列
  里，谓词式过滤会将其丢失。
- 生成的 `packages/vscode-ide-companion/schemas/settings.schema.json` 由 CI
  重新生成并比对；修改 schema 必须连同再生成一起提交。
- 两个设置的 workspace 覆盖均为只可收紧
  （`WORKSPACE_TIGHTEN_ONLY_SETTINGS`）。

## 风险

- **话多 peer 霸占轮次**——由每边界单信封加窗口预算共同封顶；提示让该上限
  对用户可见。
- **提示注入式转向**——一旦选择开启，peer（以及自有进程、controller）帧可以
  转向运行中的轮次；它们保留信封与权限声明文本，且 Goal 轮被排除。peer 帧
  保留入站审核门；mode-parity 下的自有进程帧与持已授予 token 的 controller
  帧不经逐条审核即被投递（见下一条与 `commands.md` §6）。
- **自有进程注入免审核，且现在可转向运行中的轮次**——有意为之（build hook
  场景）：门控不经任何发送者类别或 parity 检查就接受本会话自有进程与受
  controller 授权的程序——但仍低于操作员设置的 `hold` 或 `refuse`（不可解析
  的值按 hold 处理）；parity 只管辖普通的 peer 会话。已在设置说明、
  `settings.md` 与 `commands.md` §6 中文档化。

## 验证计划

单元测试套件如下，且每处修复都额外做了变异检查（回退修复则测试必红）：
`AppContainer.test.tsx` 中的 drain hook 与调用点门控；
`use-llm-stream.test.tsx` 中的边界结算、恢复顺序与排除闸门；
`useMessageQueue.test.ts` 中的屏障与轮内 drain；
`peer-messaging.test.ts` 中的预算窗口/退款与 `peerMidTurnBudgetOf`；
`resumeHistoryUtils.test.ts` 中的 resume peer 标记。三个做部分 mock 的套件
（`workspace-service/__tests__/facade`、`acp-integration/acpAgent.worktree`、
`startInteractiveUI`）必须能正常收集用例。

## 验收标准

- `agents.crossSessionMidTurn` 关闭（默认）时，信封等待 Idle。三处不受该
  设置控制的 idle 路径变化随之生效：成批屏障（`popNextSubmission` 对用户
  文本的成批提交会在第一个等待中的 peer 条目处停止，而特性之前的过滤器会
  跳过 peer 条目、让它之后的用户文本继续成批）；idle 路径的 peer 标记渲染
  （`display: { peer: true }`，用 `PeerMessage` 图标替代特性前的
  `InfoMessage`）及其 `/resume` 从记录 parts 的重新推导；以及基于身份的回执
  结算（被消费或误址的帧不再额外收集关闭时刻的纠正回执，`settleUnconsumed`
  按身份纠正整个集合，而不是位置尾段）。
- 开启后，一条被接受的 `"now"` 信封可以在工具轮边界到达模型：每边界至多一
  条、每五分钟至多 3 条——预算为 `0` 时轮内投递整体关闭（drain 为 null）
  ——排在接收方已排队的用户输入之后、绝不在 Goal 轮中。
- 任何路径都不丢失或重复投递信封：恰好一次结算，restore 时退款；恢复的条目
  带 `peer` 标记重新入队，`/resume` 后其通知仍渲染 peer 标记。
- `settings.schema.json` 在再生成下保持不变；全部套件通过。

## 未决问题

- 预算是否应按发送方而非按接收会话分配？暂时保持全局：公平地按发送方记账
  需要队列目前不携带的发送方身份。
- 区分"转向已获准"的回执属于未来的事，这里刻意不做；线路格式目前也不阻碍
  将来加入。

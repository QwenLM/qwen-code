# 会话崩溃恢复与统一恢复服务设计

[English](session-crash-recovery-interruption-detection.md) | [简体中文](session-crash-recovery-interruption-detection.zh-CN.md)

## 1. 设计目标

恢复服务（Recovery Service）是会话恢复的统一决策层。它读取恢复出的会话历史、
分类当前的恢复状态、构建继续执行所需的协议修复与续传载荷，并把同一结果暴露
给 TUI、daemon、SDK 和 headless 各入口。

现有能力包括：

- 仅追加（append-only）的 JSONL 会话存储。
- 会话加载与 API 历史重建。
- 孤儿 `tool_use` / `tool_result` 修复。
- 三态中断检测。
- headless、nonInteractive 控制与 ACP 的 Continue 入口。

今天的主要问题不是恢复能力完全缺失，而是：

- 恢复决策分散在多个入口。
- TUI / daemon / SDK 看到的不是同一份恢复状态。
- 修复在低层隐式发生，对用户和客户端不可见。
- 任何新的恢复状态都需要在多个入口重复接线。

统一恢复服务的目标是：

- 统一分类：每个入口使用同一份恢复计划（recovery plan）。
- 统一修复：每个入口复用同一套工具对修复与中断分类。
- 统一可见性：TUI / daemon / SDK 都能判断恢复是干净、中断还是降级。
- 统一的调试数据：修复、合成结果与丢弃项以结构化输出暴露给展示和日志。
- 统一测试：同一组崩溃 fixture 可以覆盖核心计划与各入口适配器。

## 2. 核心设计：恢复服务

新增一个 core 服务：

```text
packages/core/src/core/session-recovery.ts
```

它不渲染 UI、不执行工具。它唯一的职责是从会话 transcript 与当前 chat 历史
产出一个确定性的 `SessionRecoveryPlan`。

建议的类型：

```ts
export type SessionRecoveryKind =
  | 'clean'
  | 'interrupted_prompt'
  | 'interrupted_turn'
  | 'degraded_history';

export type RecoveryRepair =
  | { type: 'synthesized_tool_result'; callId: string; name: string }
  | { type: 'dropped_duplicate_tool_result'; callId: string; name: string }
  | { type: 'history_gap'; childUuid: string; missingParentUuid: string };

export interface SessionRecoveryPlan {
  planId: string;
  sessionId: string;
  kind: SessionRecoveryKind;
  originalApiHistory: Content[];
  apiHistory: Content[];
  repairs: RecoveryRepair[];
  canContinue: boolean;
  canAutoContinue: boolean;
  requiresUserConfirmation: boolean;
  visibleNotice?: string;
  continuation?: {
    mode: 'retry_user_parts' | 'tool_result_parts';
    parts: Part[];
    displayText: string;
  };
}
```

建议的入口：

```ts
export function buildSessionRecoveryPlan(input: {
  sessionId: string;
  conversation: ConversationRecord;
  historyGaps?: HistoryGap[];
  options?: {
    allowAutoContinue?: boolean;
  };
}): SessionRecoveryPlan;
```

核心流程：

1. 从 `ConversationRecord` 构建 `originalApiHistory`。
2. 若存在不可忽略的 `historyGaps`，将会话分类为 `degraded_history`。
3. 对 `originalApiHistory` 运行 `detectTurnInterruption`。这一步必须发生在
   修复之前，否则悬空的 `model[functionCall]` 会先被合成的 `functionResponse`
   闭合，导致无法把状态分类为 `interrupted_turn`。
4. 将 `originalApiHistory` 克隆为 provider-safe 历史，在克隆上运行现有的
   `repairOrphanedToolUseTurns`，结果存入 `plan.apiHistory`。
5. 依据分类构建续传载荷：
   - `interrupted_prompt`：以 Retry 语义重放尾部 user parts。
   - `interrupted_turn`：用合成的 error `functionResponse` parts 闭合悬空
     工具调用。
6. 为 UI / daemon / SDK 的展示与调试产出 `visibleNotice` 与 `repairs`。

命名兼容性：

- 继续使用现有公共协议字符串 `interrupted_turn`，不新增
  `interrupted_tool_turn`。nonInteractive 控制、ACP 和现有测试都依赖
  `interrupted_turn`，恢复服务不应引入迁移成本。

## 3. 恢复服务的角色与价值

### 3.1 健壮性

统一服务把当前隐式、分散的恢复行为变成显式的状态机。

现状：

- 恢复初始化会修复孤儿 `tool_use` 条目，但入口并不总能知道发生过修复。
- Headless / ACP 可以继续，但 TUI 不知道该告诉用户什么。
- 父链缺口已有部分可见处理：`SessionService.loadSession` 返回
  `historyGaps`，TUI / ACP 可以展示缺口提示。但尚无统一的恢复元数据或
  一致的安全模式策略。

引入恢复服务后：

- 每次恢复先产出一个显式状态：`clean`、`interrupted_prompt`、
  `interrupted_turn` 或 `degraded_history`。
- 任何入口都可以基于同一份计划决定继续、通知或降级。
- 历史缺口不再被静默当作干净历史。
- 以后新增恢复状态时，只需扩展计划构建；每个入口无需重实现逻辑。

健壮性收益在于：恢复从「各处按需修一点」变成「每次恢复只有一份统一分类
结果」。

### 3.2 安全性

恢复中最大的安全风险是自动重放有副作用的动作，例如 shell 命令、文件写入
或外部 API 调用。

恢复服务的安全原则：

- 默认不自动重放未知工具。
- 默认把悬空工具调用转成失败的 `functionResponse` parts，让模型决定是否
  重试。
- `interrupted_turn` 默认 `requiresUserConfirmation = true`，除非调用方
  显式选择加入。
- `degraded_history` 永不自动继续。
- 所有合成修复都进入 `repairs`，用于日志与调试。

优先级是：

- Provider 不收到非法历史。
- 用户不会因恢复逻辑而重复危险动作。
- TUI / SDK 能清楚展示哪些工具结果是作为恢复失败而合成的。

安全价值在于：恢复不盲目恢复执行，而是先修复协议形状，再按保守策略继续。

### 3.3 完整性

本设计不立即解决每一个崩溃场景，而是聚焦当前能力可以可靠分类的状态。

立即覆盖：

- 干净恢复。
- 尾部 user 提示：`interrupted_prompt`。
- 尾部工具结果提交：同样分类为 `interrupted_prompt`，以 Retry 重放。

  面向客户端的状态细化：上面的同步分类是有意保守的，无法区分两种形状——
  在一个最终工具调用上以 `end_turn` 落定的一轮（闭合工具对、没有尾随
  model 文本）和工具执行后崩溃的一轮，都结束于 `user` `functionResponse`
  尾部。面向客户端的路径（`Session.getRecoveryStatusForClient`）在报告
  分类出的中断尾部之前，先查询该会话自己的 prompt 终端账本。witness 在
  唯一的生产 `new Session(...)` 装配点为每个会话接线；变化的是账本 sink
  是否被安装——只有 serve 运行时会安装，而 daemon 的 Conversations
  （live-conversation）运行时有意不安装——所以在没有 sink 的运行时上
  witness 读不到证据，守卫不能清除任何东西。被清除的尾部报告为
  `kind: 'clean'`、`canContinue: false`，这会隐藏整个恢复横幅（文案和
  按钮），`interrupted_prompt` 与 `interrupted_turn` 一视同仁。两种情况
  会清除：
  - **继承（inherited）**：账本为空，且分类出的尾部是 fork 的肯定证据——
    恢复的 transcript 中最后一条可见记录带有 `forkSession` 给它复制的每条
    记录都打上的 `forkedFrom` 戳。在账本已接线的运行时上，prompt 准入是
    唯一写入 `in_flight` 记录的地方，所以空账本意味着本会话从未准入过
    prompt：无论尾部是什么形状（工具结果还是提示文本），它都是从 fork
    源会话（fork 自中途的 side task）复制来的，源会话中的那一轮仍在被
    回答。fork 证据是必需的，因为 serve sink 是账本唯一的写者：一个没有
    sink 的会话（经 daemon 加载的 TUI/headless）、首次 append 在创建文件
    前就失败的会话、以及早于账本的会话，同样不会有账本文件——对它们而言
    尾部是真实的中断，横幅保留。此情况没有尾部形状守卫。
  - **落定（settled）**：没有任何记录仍处于 `in_flight`，最新一条记录是
    `completed`/`end_turn` 终端，且尾部是纯闭合工具对——每个 part 都是
    其 id 存在于历史中的 `functionResponse`。悬空的 `in_flight` 准入会
    否决（尾部可能属于那个尚未回答的 prompt；更早 prompt 的终端不能为它
    作证），携带真实提示文本的尾部保留横幅。
    存在但不产出任何可用记录的文件读作「无证据」（append 被吞、仅残破尾
    行、乱码——包括首次 append 创建了文件随后失败留下的零字节文件）——分类
    保持保守，横幅保留。`interrupted_turn`（悬空 model
    `functionCall`）只在继承情况被清除——它自身没有尾部形状守卫——因为
    只要账本存在任何记录，一个落定终端旁边还悬着一个调用就是矛盾，而不是
    继承。已接受的残余：自驱轮（notification / cron / goal）不写
    `in_flight` 记录——账本只记录控制面的 prompt 准入——所以在一个闭合
    工具对上崩溃的自驱轮与落定情况不可区分（其最新记录是更早 prompt 的
    终端），也会被清除。

- 悬空工具调用：`interrupted_turn`，附带合成的错误工具结果。
- 非相邻工具结果：现有修复会把它提升到合法位置。本计划第一版不单独记录
  提升细节，除非日后修复 API 扩展为返回它们。
- 重复工具结果：丢弃重复项。
- 父链缺口：`degraded_history`。
- 尾部的系统注入 `<task-notification>` 条目：`none`。daemon 在其自动轮
  运行之前就把每条后台通知持久化，所以一轮从未跑过的通知会留下一个
  永远不会被回答的 `role: 'user'` 投影尾部。`effectiveHistoryEnd` 在
  分类之前裁剪这些条目（user 角色、且每个 part 都是裸信封），于是判定
  读到它们下面的条目——而被重提的 `interrupted_prompt.parts` 仍覆盖
  Retry 发送路径剥掉的整段尾部 user 运行，包括通知条目。只要调用方提供
  `trailingSystemNotifications`，裁剪就收窄到权威打标的运行。
- 一个真实 prompt 的全部文本恰好是裸信封——从 transcript 里粘贴出来的，
  或渠道 / SDK 客户端原样转发的：`interrupted_prompt`，横幅与 Retry 完好。
  该记录是 `provenance: 'real_user'`，但分类器只能看到 `Content`，所以
  仅凭形状规则会裁剪它、暴露上一轮 model 文本作为尾部：恢复报告
  `clean` 且 `canContinue = false`，孤儿 prompt 静默失去横幅和 Retry。
  这种形状的两半如今都在权威 provenance 通道上闭合——
  `docs/design/2026-08-19-prompt-terminal-ledger-design.md` 第 6 步的
  prompt 终端账本完成守卫改为失败关闭（fail closed），不再盖
  `completed`；恢复侧 `buildSessionHistoryFromConversation`
  （`packages/core/src/services/session-api-history.ts`）同时返回
  `trailingSystemNotifications`：尾部条目中源记录被打上
  `provenance: 'system'` + `subtype: 'notification'` 且是在任何一轮运行
  之前持久化的冷拷贝（`deliveredTurn !== true`）的条数，即使为 `0` 也
  报告。`deliveredTurn` 只有一个生产者——`LlmClient.sendMessageStream`
  （`packages/core/src/core/client.ts`）在其发送路径准入的通知轮 user
  条目上盖章——所以盖章只写在 TUI 与 headless 发送路径上，基于计数的排除
  只触及转发该计数的调用方：今天是基于记录的 `buildSessionRecoveryPlan`
  调用方（TUI 的 resume 与会话切换路径）。`session-recovery.ts` 转发该
  计数，`effectiveHistoryEnd` 把裁剪收窄到它，所以一个条目只有在形状
  匹配且落在权威运行之内时才被裁剪。只持有原始 `Content[]` 的调用方不传
  计数，保持与之前完全一致的仅形状回退。参见 #12042（shape B）。

尚未覆盖：

- 中途断开但尾部看起来像普通 model 文本的 model 文本流。
- 优雅中止与未知崩溃的细粒度区分。
- ACP/serve daemon 准入、运行、随后中途失败的通知轮。这类条目是单个
  信封，与冷通知记录形状相同，所以裁剪仍会移除它，该轮报告 `clean` 且
  无法重驱。daemon 从不进入 `LlmClient.sendMessageStream`：它通过
  `Session.#sendMessageStreamWithAutoCompression` →
  `LlmChat.sendMessageStream` 发送，不记录任何东西；其条目要么由
  `recordNotificationStrict` 在准入之前写入（无 stamp 参数），要么由
  `recordNotification` 在准入之后于发送时写入（未持久化的 registry 回调
  分支）——后者重载带 stamp，但两处都在发送提交之前写入，所以之后的
  中止或 null `responseStream` 会给一轮从未运行的轮盖章。闭合它需要在
  发送提交之后写一个标记，或 daemon 侧重驱（外加重试预算决策）；给冷
  记录盖章不可行，因为它写在 `assertCanStartTurn()` 之前——之后被拒绝
  或延后的轮会带上 stamp——而且追加的 JSONL 记录无法在发送时被修改。
  这是 daemon 的默认暴露面，不是狭窄边缘情况：本能让条目保持不被裁剪的
  提醒来源（plan mode、输出风格、活动 todo 链）都到不了 daemon 持久化的
  通知条目——两处 daemon 写入点都只持久化信封本身，之后构建的提醒只流入
  出站消息 parts——所以 daemon 残余是每个失败的通知轮，不只是无提醒子集。
  在 `LlmClient` 路径上提醒同样到不了记录（它们为 `UserQuery`/`Cron`
  发送构建，todo 提醒在记录写入之后才取）；让已盖章条目不被裁剪的是
  `deliveredTurn` stamp，而不是提醒。跟踪于 #12042（shape A，daemon
  残余）。
- 同一形状的 headless `continueInterrupted`/`continue_last_turn` 半边。
  Headless 在发送时盖章，但其恢复调用方（`nonInteractiveCli.ts`、
  `nonInteractive/session.ts`）从实时 `Content[]` 经
  `buildSessionRecoveryPlanFromApiHistory` 构建计划，不转发
  `trailingSystemNotifications` 计数，所以裁剪保持仅形状，已盖章的失败
  轮仍报告 `clean`（"No interrupted turn to continue."）。本 PR 落地的
  闭合只触及基于记录的 `buildSessionRecoveryPlan` 调用方（TUI 的 resume
  与会话切换路径）：stamp 使该条目从那些投影计数中排除，计划把它分类为
  `interrupted_prompt` 并带 `retry_user_parts` 续传——只是目前还没有消费
  方使用它（两个调用方只读 `kind`/`visibleNotice`）。
- `LlmClient` 发送路径准入但从未提交给模型的通知轮。stamp 写在该轮 user
  条目被记录的位置，位于 `LlmClient.sendMessageStream` 所有发送前拒绝门
  之上——`MaxSessionTurns`、`!boundedTurns`、会话 token 上限与 arena 控制
  信号都在写入之后返回，首个 token 之前的中止也是。这样的轮被打上 stamp、
  从 `trailingSystemNotifications` 中排除，并作为 `interrupted_prompt`
  恢复：一个最后一轮已干净结束的会话上的横幅。因此 `deliveredTurn` 的
  含义是「已准入并已发送」，而不是「模型接受了请求」。选择接受而非修复：
  记录无法移到门之下而失去它存在以恢复的 resumed 信息项，且追加的 JSONL
  记录无法事后修改。只有中止臂不需要任何设置——那些门默认关闭或不可达
  （`maxSessionTurns` 是 `-1`，arena 客户端未设置，`boundedTurns` 只有
  在轮递归耗尽时才到 0）——今天唯一可观察的症状是那一行横幅，因为没有
  任何基于记录计划的消费方读 `continuation`。该续传在上述上限臂上不是
  自限的：`LlmClient.sendMessageStream` 把 `sessionTurnCount++` 与
  `MaxSessionTurns` 拒绝一起包在
  `messageType !== SendMessageType.Retry && !isGoalRuntimeTurn` 里，而现有
  `retry_user_parts` 映射（headless `continueInterrupted`）恰好发送该类型，
  所以接通它会运行刚刚被上限拒绝的轮。上面其余三个门在该排除之外，仍会
  拒绝它。正确闭合需要发送提交之后写入的投递标记——一种新的持久化记录
  类型外加读取端变更。由 `packages/core/src/core/client.test.ts` 中的
  上限拒绝用例钉住。

这里的完整性不来自一次加入大量代码，而来自把当前能力整合进统一计划，使
今天可分类的状态被一致处理。

### 3.4 工程架构

恢复服务应放在 core，而不是 CLI、TUI、daemon 或任何单一入口。

理由：

- `SessionService`、`buildApiHistoryFromConversation`、GeminiChat 修复与
  `detectTurnInterruption` 都在 core 或 core 相邻层。
- TUI / headless / ACP / daemon / SDK 是适配器。
- 恢复分类是领域逻辑，不是 UI 渲染逻辑。

建议的分层：

```text
SessionService
  读取 JSONL，重建 ConversationRecord，返回 historyGaps

SessionRecoveryService
  从 ConversationRecord + historyGaps 构建 RecoveryPlan

GeminiClient / GeminiChat
  用 plan.apiHistory 初始化 chat
  需要时执行 plan.continuation

TUI / headless / ACP / daemon / SDK
  展示 plan.visibleNotice
  由用户或 API 请求触发 continuation
```

该分层的收益：

- Core 拥有事实与决策。
- UI 拥有展示。
- daemon / SDK 拥有协议输出。
- 测试可以直接驱动 core 计划，无需启动完整 TUI。

### 3.5 可见性与可调试性

恢复服务产出的计划应能转换成两类输出：

1. 用户可见提示：

```text
The previous session stopped after tool execution. Marked 2 unfinished tool
calls as failed so the history can be sent safely. You can continue the task;
the model will decide whether to retry based on the failure results.
```

2. 调试日志或可选系统记录：

```ts
type RecoveryDebugPayload = {
  planId: string;
  kind: SessionRecoveryKind;
  repairs: RecoveryRepair[];
  timestamp: string;
};
```

这些信息不进入 API 历史，仅用于诊断、导出与调试。把它持久化为系统记录
可以推迟，不是本设计的硬性要求。

价值：

- 用户知道恢复时发生了什么。
- SDK 客户端可以展示准确状态。
- bug 报告可以包含 `planId` 与 `repairs`。
- 同一中断尾部被多次自动继续的可能性降低。

## 4. 入口集成

### 4.1 TUI

在 `/resume` 或带 `--resume` 启动后：

1. `SessionService.loadSession(sessionId)`。
2. `buildSessionRecoveryPlan(...)`。
3. `config.startNewSession(sessionId, sessionData, recoveryPlan)`，或保留
   计划的等价机制。
4. 加载 UI 历史。
5. 若 `plan.kind !== 'clean'`，插入一条 INFO 项。
6. 提供 `/continue` 或「继续中断的轮」动作。

TUI 默认不自动继续 `interrupted_turn` / `degraded_history`。

### 4.2 Headless / nonInteractive 控制

`continueInterrupted` 或 `continue_last_turn` 不再直接调用分散的检测器，
而是：

1. 从当前 chat 历史或恢复的会话构建计划。
2. 若 `plan.canContinue = false`，返回 no-op。
3. 若允许继续，执行 `plan.continuation`。

### 4.3 ACP / daemon

在 `loadSession` / `resumeSession` 响应中加入恢复元数据：

```ts
{
  recovered: boolean;
  recoveryKind: SessionRecoveryKind;
  canContinue: boolean;
  requiresUserConfirmation: boolean;
  repairs: {
    type: string;
    count: number;
  }
  [];
}
```

`continueLastTurn` 也应基于计划接受 / 拒绝，并在执行前立即重新校验。

### 4.4 SDK

SDK 集成需要区分两类：

- daemon 支持的 SDK：消费 daemon `loadSession` / `resumeSession` 响应中的
  恢复元数据，展示恢复横幅，并允许用户或宿主应用触发继续。
- 进程支持的 SDK：通过 `ProcessTransport` 启动 CLI，使用 `--resume` /
  `--continue` 标志。它需要等价的恢复元数据，经 stream-json 系统消息或
  SDK 协议字段暴露。

两类 SDK 都不应直接理解低层 JSONL 或工具对修复。它们只应消费入口层暴露
的结构化恢复结果，并在降级状态下阻断自动继续。

## 5. 单元测试设计

恢复服务必须有独立的单元测试，不依赖 TUI 或真实 provider。

核心 fixture：

1. 干净历史：
   - model 文本尾部。
   - 完整工具调用 + 工具结果 + 最终 model。

2. `interrupted_prompt`：
   - 末条是 user 文本。
   - 末条是一组 user functionResponse parts。
   - 多条尾部 user 条目。

3. `interrupted_turn`：
   - 没有 functionResponse 的 model functionCall。
   - 多个 functionCall 只有部分完成。
   - 无 id 的 FunctionCall 被跳过。

4. 修复：
   - 非相邻 functionResponse 被提升，provider-safe 历史合法。
   - 重复 functionResponse 被丢弃。
   - 合成工具结果形状与现有修复保持一致。

5. `degraded_history`：
   - `historyGaps` 非空。
   - 确认 `canAutoContinue = false`。
   - 确认 `visibleNotice` 包含缺口信息。

6. 压缩检查点：
   - 最新压缩之后的尾部被正确检测。
   - 系统记录不进入 API 历史。

7. 后台通知：
   - 干净 model 尾部之后跟未回答的通知记录：`clean`、`canContinue =
false`。
   - 通知记录之后跟真实孤儿 prompt：`interrupted_prompt`，其续传 parts
     同时覆盖通知与 prompt。
   - 孤儿 prompt 之后跟未回答的通知：`interrupted_prompt`，同样携带两条
     目。
   - 悬空工具调用之后跟通知：`interrupted_turn`。
   - 已投递的通知轮条目（`[...systemReminders, ...envelope]` 作为单个
     user 条目）、无在途内容：`interrupted_prompt`。
   - 无提醒的已投递通知轮条目——单个裸信封，其记录带
     `deliveredTurn: true`，说明由 `LlmClient` 发送路径写入——无在途
     内容：`interrupted_prompt`，不被裁剪。来自冷记录的同一信封（无
     `deliveredTurn` 键：`recordNotificationStrict` 在轮运行前持久化的，
     以及每条 daemon 投递条目至今所是的样子）：被裁剪，`none`。
   - 文本只是包含信封的 user 条目，或信封前带标签：`interrupted_prompt`
     ——信封必须从文本开头才算结构性。
   - 全部文本是裸信封的 model 角色条目：`none`。模型已回答；信封形状本身
     不能证明 provenance。
   - 全部文本是裸信封但记录为 `provenance: 'real_user'` 的 USER 角色条目
     （从 transcript 粘贴的 prompt，或渠道 / SDK 客户端原样转发的）：保持
     `interrupted_prompt`。形状规则无法把它与系统注入的通知区分，所以
     投影对它的 `trailingSystemNotifications` 报告为 `0`，
     `effectiveHistoryEnd` 拒绝裁剪它——恢复把信封本身读作尾部，而不是
     报告 `clean`；账本侧失败关闭，不再盖 `completed`。参见 #12042。

入口适配器测试：

- TUI `/resume` 在收到非 clean 计划后插入 INFO 项。
- Headless `continueInterrupted` 使用计划续传且不重复用户消息。
- ACP `continueLastTurn` 对同一 fixture 返回相同恢复 kind。
- daemon `loadSession` 响应包含恢复元数据。

关键测试目标：同一历史 fixture 在 core / TUI / ACP / daemon 产生相同
恢复 kind。

## 6. 结论

统一恢复服务是当前阶段价值最高的改动，因为它主要整合现有能力，而不是
立即引入大量新机制。

直接价值：

- 让恢复状态在 TUI / daemon / SDK / headless 之间一致。
- 把现有孤儿 `tool_use` 修复从隐式的 400 预防步骤变成显式恢复计划。
- 把中断轮继续从本地 headless / ACP 能力变成可复用的 core 能力。
- 为未来恢复状态提供稳定扩展点。

它本身不解决所有崩溃问题，尤其是文本流中途崩溃。本文有意把这些扩展排除
在本轮范围之外，避免过度设计。当前目标是统一已经存在、可以可靠分类的
恢复能力。

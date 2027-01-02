# Managed Agent：跨 Workspace 任务委托与会话跟进设计

[English](2026-12-29-managed-cross-workspace-delegation.md) | [简体中文](2026-12-29-managed-cross-workspace-delegation.zh-CN.md)

状态：Slice 1 和 Slice 2 已实现，并由 Slice 3 的故障测试覆盖，默认关闭（日期：2026-12-31）。对应 Issue：[#22906](https://github.com/QwenLM/qwen-code/issues/22906)。
问题描述的基线：`main` @ `5cfafb5fa2e5`。

[来源轮次策略](2027-01-01-a1-delegation-policy.zh-CN.md)取代 §4.4–4.6、§4.10 原有的锁、授权与通知规则。创建时先锁来源再查回执；跟进按稳定顺序锁两个会话。两者都在事务内复核授权和来源轮次策略，通知须回溯到该轮次。

本文规定 Slice 1，即委托到一个新建的 Session，以及 Slice 2，即跟进已有 Session（§4.10）。文中 **A** 指发起委托的 Workspace 和 Session，**B** 指目标。

## 问题背景与现状

在 Managed Agent 部署中，每个注册的 Workspace 都有自己的目录、指令、Skills、扩展包、工具、Runtime 和访问策略。A 中的 Session 目前无法把工作交给 B，原因有四个：

1. **没有工具能指定目标。** Hosted `agent` 工具（`packages/serve/src/hosted-workspace-tool-turn.ts`）不接收 Workspace 或 Session。daemon 的 `create_sub_session` 工具只在 `qwen serve` 下存在。
2. **子 Session 复制父级的 Workspace。** `ChildSessionAdmissions.insertChildSession` 用 `SELECT ... FROM ma_session` 从父行插入子行，子 Session 拿到的是 A 的绑定、工具 profile 和审批模式，不会走解析 B 配置的标准创建路径。
3. **`parent_session_id` 不能跨 Workspace。** `WorkspaceAttachmentAuthorizer.inheritedExecutionActor` 会拒绝 Workspace 与父级不同的 Session。
4. **子任务的生命周期会毁掉目标。** `ChildResultRelay` 在结果被接受后关闭子 Session；取消任务和关闭父 Session 都会取消子 Session 最新的 Turn 并关闭它。而 B 必须在委托结束后继续存在。

[子代理设计](2026-10-04-managed-child-agents.zh-CN.md) 把跨 Workspace 子会话留给了后续切片。需要对齐的 daemon 行为见 [跨 Workspace 子会话设计](2026-11-16-cross-workspace-sub-sessions.zh-CN.md)。

## 目标与范围边界

### Slice 1 的目标

- A 中的 Session 按 Workspace ID 把一段 prompt 委托给 B。工作在 B 的一个新 Session 中执行，使用 B 的 Runtime、目录、指令、Skills 和工具。A 的绑定不变。
- `first-turn`（默认）等待并返回它启动的那个 Turn 的结果。`sent` 立即返回，结果稍后以通知形式送到 A 并唤醒 A。
- 工具结果和任务视图给出任务 ID、目标 Workspace ID、目标 Session ID 和目标 Turn ID。
- 每次派发都检查访问权限和审批兼容性。拒绝时绝不回退到 A，也绝不透露调用方看不到的 Workspace。
- 取消委托只停止它启动的那个 Turn。重试、崩溃和重连都不会启动第二个 Turn，也不会重复投递结果。
- `agent` 工具的行为不变。

### Slice 2 的目标

- A 中的 Session 按 ID 向 B 中已有的 Session 再发一段 prompt。该 Session 可以由委托创建，也可以由人创建。
- 这段 prompt 作为一个新 Turn 执行，并带有该 Session 的上下文。跟进绝不创建 Session。
- Slice 1 对它的那个 Turn 所做的保证，对这个 Turn 同样成立。

### 非目标

- 从一个本身由委托创建的 Session 再次委托。
- 以个人（`owner_only`）Session 作为发起方。
- 从循环、监视器或其他唤醒启动的 Turn 中委托。唯一的例外是由委托自身结果触发的唤醒。
- 跨 Workspace 的 worktree 或 snapshot 隔离、`@agent` 绑定（#17419）、关联 daemon（#20137、#21471）。
- 在 A 的 Action 列表里显示 B 的待处理 Action。
- 在 A 自己的 Workspace 内跟进、为模型列出 B 的 Session，以及通过跟进修改 B 的 Session（模式、模型、标题或 Skills）。

### 与 Issue 的对应关系

| #22906 的验收标准                              | Slice                                  |
| ---------------------------------------------- | -------------------------------------- |
| 1. 使用 B 的配置执行，A 不变                   | 1                                      |
| 2. 两种完成模式，以及关联 ID                   | 1                                      |
| 3. 按 Session ID 跟进并保留上下文              | 2                                      |
| 4. 访问和审批检查、不回退、Action 留在归属会话 | 新建在 1，跟进在 2                     |
| 5. 取消不影响 B 的其他工作，不产生重复 Turn    | 新建在 1，跟进在 2；两者的故障门禁在 3 |

Slice 2 完成后才能关闭该 Issue。

## 核心设计决策

1. **B 是一个普通 Session。** 它由标准 Workspace 创建路径创建，不带 `parent_session_id`。委托永远不会关闭它，它出现在 B 的 Session 列表里，有 B 权限的人都能继续使用它。它不是子 Session，所以上一节的子任务规则都不适用。
2. **一次委托就是一个 Turn。** A 的记录只指向一个确定的目标 Turn。中继只观察、取消和读取这个 Turn。
3. **派发是同步且幂等的。** Harness 调用一个内部端点，一步完成权限检查和创建 B。两种完成模式下，A 都能立即拿到目标 ID 或拒绝原因。没有预检调用，也没有队列。
4. **每次委托由一行账本裁定。** 这一行与 B 的 Session 和 Turn 在同一个事务里提交。拒绝或提前取消会用同一个唯一键写入同一行，只是不带目标。谁先提交谁生效，因此不会出现 A 显示委托已取消、而它仍在 B 中运行的情况。
5. **不需要数据库迁移。** 账本行是 `ma_operation` 中已有种类 `CHILD_SESSION_START` 的一行，`ma_session_record.task_kind` 也没有闭集 CHECK。其余都是现有列中的新取值。
6. **这次调用背后的两个人都要有 B 的权限。** 即 A 的 Session 所有者，以及当前 Turn 的提交人（§4.5）。
7. **收紧后的审批模式写在 B 的 Session 上。** 它在创建时设定，B 之后的每个 Turn、唤醒和子代理都自然遵守，不需要特殊处理。
8. **使用独立的中继。** `ChildResultRelay` 围绕关闭子 Session、合并 worktree、Session 消息和血缘查询构建，这些在这里都用不上。新中继只需要四个步骤，并复用读取 Turn 结果文本、向 A 提交操作的存储层辅助方法。

## 分层详细设计

### 4.1 A 侧的工具与审批

新的 Hosted 工具名为 `create_sub_session`，与 daemon 中的对应工具同名：

| 参数         | 规则                                                                            |
| ------------ | ------------------------------------------------------------------------------- |
| `workspace`  | 必填。目标 Workspace ID。填写 A 自己的 Workspace 会被拒绝，并提示使用 `agent`。 |
| `prompt`     | 必填。新 Session 的首个 prompt。                                                |
| `completion` | `first-turn`（默认）或 `sent`。                                                 |
| `name`       | 可选。新 Session 的标题。                                                       |

由控制面决定某个 Session 是否提供该工具，并在创建和加载 Session 的请求中告知 Harness。以下条件必须全部满足，派发时会再检查一次：

- 配置项 `qwen.managed-agent.harness.cross-workspace-delegation-enabled` 已打开（默认 `false`），且 Harness 声明了 `cross-workspace-delegation/1`；
- Session 处于 `ACTIVE`，绑定了 Workspace，使用公共 Shell profile，且不是 `owner_only`；
- Session 没有父 Session，也不是由委托创建的。

调用走 A 的普通权限流程：`default` 和 `auto-edit` 每次调用询问一次，`auto` 使用分类器，`yolo` 直接执行。deny 和 ask 规则照常生效，Plan 模式拒绝。审批提示显示目标和 prompt 内容，同时说明：结果会被所有能读 A 的 Session 的人看到，以及目标的访问权限在批准之后才检查。

委托计入 Session 现有的子任务启动限额：同时 4 个、整个生命周期 64 个、启动信封 32 KiB、结果 64 KiB。

### 4.2 记录契约

`managed-child_run` schema version 1 在 `shell`、`child_agent` 和 `workflow` 之外增加第四种记录体 `kind: "session_delegation"`。键为闭集，可空键存 `null`：

| 键                   | 规则                                                  | 变化                     |
| -------------------- | ----------------------------------------------------- | ------------------------ |
| `kind`               | `"session_delegation"`                                | 不变                     |
| `childRunId`         | 记录 ID，由 prompt ID 和调用 ID 派生，最长 128 个字符 | 不变                     |
| `ownerScopeId`       | A 的 Session ID                                       | 不变                     |
| `completion`         | `"tool"`（`first-turn`）或 `"sent"`                   | 不变                     |
| `targetWorkspaceId`  | B 的 Workspace ID                                     | 不变                     |
| `inputRef`           | 启动信封，由 A 持有                                   | 不变                     |
| `targetSessionId`    | B 存在之前为 `null`                                   | 只设置一次               |
| `targetTurnId`       | B 存在之前为 `null`；需要先有 `targetSessionId`       | 只设置一次               |
| `resultVersion`      | `1`                                                   | 不变                     |
| `resultRef`          | A 持有的结果副本                                      | 运行 settled 时设置      |
| `terminalReceiptRef` | A 持有的终态回执副本                                  | 运行 settled 时设置      |
| `stopReason`         | 闭集原因，见下文                                      | 进入终态时设置           |
| `stopRequested`      | 开始时为 `false`                                      | 只能从 `false` 到 `true` |
| `run`                | 共用的运行块；`delivery.target` 为 `"session"`        | 只能向前推进             |

`run.runtime` 和 `run.definition` 始终为 `null`，因为 A 在这项工作上两者都不持有。启动信封为 `{ schemaVersion, sourcePromptId, targetWorkspaceId, name, prompt }`。`childRunId` 和 `ownerScopeId` 沿用接受记录现有校验所用的名字。

| 事件                                  | `run.state` | `run.execution`      | `stopReason`                     |
| ------------------------------------- | ----------- | -------------------- | -------------------------------- |
| A 提交意图                            | `admitted`  | `intent`             |                                  |
| 开始派发                              | `admitted`  | `dispatch_started`   |                                  |
| B 已存在                              | `running`   | `running_attached`   |                                  |
| 结果已复制                            | `settled`   | `settled`            | `completed`                      |
| 被拒绝                                | `failed`    | `not_started_proven` | `target_refused`                 |
| 目标 Turn 未正常完成，或失去 B 的权限 | `failed`    | `settled`            | `target_failed`                  |
| 结果超过上限                          | `failed`    | `settled`            | `quota_exceeded`（`byte_limit`） |
| B 存在之前被取消                      | `cancelled` | `not_started_proven` | `stop_requested`                 |
| B 运行期间被取消                      | `cancelled` | `settled`            | `stop_requested`                 |

`managed-child_acceptance` 的 schema 不变。它对所引用运行的校验在两种语言中都接受新种类。

`isChildSessionRun` 对新种类返回 `false`，因此默认不适用任何子任务规则。新种类需要在以下位置显式登记：

| 位置                                                                                                  | 原因                  |
| ----------------------------------------------------------------------------------------------------- | --------------------- |
| `parseChildRun`、Java 的 `ManagedExtensionRecords`，以及共享 fixtures                                 | 校验记录体            |
| `MANAGED_SESSION_ENABLED_CHILD_RUN_KINDS`                                                             | 允许 A 的写入方提交它 |
| `CHILD_NOTIFICATION_SOURCES` 和 `JdbcWakeRecoveryStore.SOURCES`                                       | 投递通知并唤醒 A      |
| `MANAGED_TASK_KINDS`，以及 `ManagedExtensionProjection` 中的 `TASK_KINDS` 和 `CANCELLABLE_TASK_KINDS` | 投影出任务并允许取消  |
| OpenAPI 文档中的 `TaskKind`，以及 Web Shell 的两处种类列表                                            | 显示任务              |

### 4.3 派发

端点为 `POST /internal/managed-session-store/v1/sessions/{sessionId}/delegations:dispatch`。它和 `automations:create` 一样由 writer token 认证，所以已经失去 A 的 Harness 无法调用。请求体只带 writer 身份和 `childRunId`。目标、prompt 和来源 prompt 都由服务从 A 已提交的记录中读取，而不是取自请求。

1. A 批准之后，Harness 先提交意图，再提交 `dispatch_started`。
2. Harness 调用端点。
3. 服务查找账本行。如果已存在，就按该行回答，不再做其他事。
4. 服务检查 §4.1 的条件、是否已请求停止、操作人（§4.5）和审批模式（§4.6）。
5. 服务调用标准 Workspace 创建：以操作人为创建者，使用内置 `qwen-code` Agent（Workspace 没有自己的 Agent），目标 Workspace 取默认项目目录，传入 `name`、`prompt`、生效的审批模式，以及由 A 的 Session ID 和 `childRunId` 派生的幂等键。B 的默认 Skill pins、平台包、模型和指令按普通新 Session 的方式解析。
6. 创建事务还会检查另一个人的权限，并插入账本行。两者都在该事务的第一个 Workspace 锁之后执行，从而遵守 `insertWorkspaceSessionCommand` 中说明的 InnoDB 读视图规则。
7. 端点返回目标 Session ID 和 Turn ID，Harness 把它们提交到 A 的记录。`sent` 带着任务 ID 和目标 ID 返回给模型，`first-turn` 开始等待。

**项目目录（D9，2026-12-31）。** 仅在新建 Session 时，使用操作人通过权限检查后取得的 B 摘要中的 `defaultCwdRelative`。[本机导入](2026-10-21-managed-local-directory-import.zh-CN.md)或[选择已有目录](2026-10-16-managed-workspace-directory-selection.zh-CN.md)时，存储根可能是 `projects`，用户选中的项目却是 `projects/L`。此时从 `L` 启动，而不是 `.`。选择根时仍用 `.`。工作目录不是新的权限边界，工具不接受路径。普通 Session 创建省略目录或显式传 `.` 时仍使用 `.`。

创建摘要仍包含所选目录。即使旧委托创建在 `.`，第 3 步也会返回已提交的 Session ID 和 Turn ID；并发派发以先提交的账本行为准（§4.4）。重放和跟进（§4.10）都不改变既有 Session 的目录。

除此之外没有任何内容从 A 带到 B。特别是 A 的 Agent 定义、模型、权限规则、Session Skills 和 [Shell 环境变量](https://github.com/QwenLM/qwen-code/pull/22813) 都留在 A。

**拒绝。** 没有权限、审批模式不兼容、租户限流（`429`）以及创建路径上的其他永久性拒绝，都会让委托以 `target_refused` 结束，模型在工具结果中看到原因。不做排队。模型可以再次调用工具，那是一次新的委托。

**结果未知。** 遇到超时或临时错误时，Harness 重复同一调用。如果仍无结论，记录停在 `dispatch_started`，由中继完成剩余工作（§4.7）。此时 `sent` 返回任务 ID，并说明目标 ID 稍后会出现在任务上。

### 4.4 账本行

| 列                           | 取值                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------- |
| `operation_ref`（唯一）      | 由租户、A 的 Session ID 和 `childRunId` 派生                                      |
| `operation_kind`             | `CHILD_SESSION_START`                                                             |
| `session_id`、`operation_id` | A 的 Session ID、`childRunId`                                                     |
| `target_kind`、`target_id`   | `DELEGATED_SESSION` 和 B 的 Session ID；没有目标时为 `DELEGATION` 和 `childRunId` |
| `actor_id`                   | 操作人                                                                            |
| `state`                      | `watching`、`delivering`，之后为 `done`、`orphaned` 或 `unknown`                  |
| `completed_at`               | 与终态同时设置                                                                    |
| `result_json`                | 目标 Turn ID                                                                      |
| `failure_code`               | 拒绝原因，或提前取消                                                              |

所有写入方都遵守两条规则：

- **B 和它的账本行一起提交。** 该行是创建事务的最后一次插入。如果键已被占用，整个事务回滚，B 从未存在过。
- **在写入不带目标的账本行之前，谁都不能在 A 中记录"从未开始"。** 拒绝、提前取消和放弃都先插入这一行，并直接写成 `done`。如果键已被占用，调用方以已有的行为准：带目标说明 B 已存在，需要观察或取消；不带目标说明委托已经结束。

子 Session 创建为同一目的对 A 的记录加行锁，这里用上述规则代替。没有任何事务同时锁住两个 Session 的行，写入无目标行的事务也不碰其他内容，所以 A 到 B 与 B 到 A 不会互相死锁。

创建服务目前把任何唯一键冲突都当成自身回执的重放，需要改为把账本键被占用作为单独的结果返回。遇到这种结果，或并发调用导致的幂等冲突时，服务重新读取账本并据此回答。

终态取值和 `completed_at` 遵循该种类现有读取方的约定：只要 A 还有未结束的行，Session 资源回收、外部 Workspace 退役和 Session worktree 移除都会暂缓。A 的新 Turn 不会被挡住，因为 `hasOpenExecutionOperation` 只检查其他种类。`ChildResultRelay` 只关联 `child_agent` 和 `workflow` 记录，不会看到新行。

如果存在一行 `target_id` 等于某个 Session 的 ID 且 `target_kind = 'DELEGATED_SESSION'`，该 Session 就是由委托创建的。`idx_ma_operation_target` 支持这一查询。

### 4.5 操作人

Workspace 的 operator 可以向别人拥有的共享 Session 提交 Turn。只检查所有者，A 的 operator 就能借所有者的权限访问 B；只检查提交人，B 的结果就会写进一个无权访问 B 的所有者的 Session。因此两人都必须在 B 上拥有 `OPERATOR` 或 `OWNER`。

| A 的当前 Turn                | 除 Session 所有者外还要检查的人 |
| ---------------------------- | ------------------------------- |
| Session 的首个 Turn          | Session 创建者                  |
| 之后的 Turn                  | 该 Turn 命令回执上的操作者      |
| 以上任一，且运行中注入了消息 | 还包括每条注入消息的作者        |
| 由某次委托的结果唤醒         | 那次委托的操作人，取自其账本行  |
| 由其他来源唤醒               | 无法确定是谁，因此拒绝调用      |

这些人都由服务从 A 已提交的记录中得出，无法确定就拒绝。**操作人**是该 Turn 的提交人，并成为 B 的 Session 的创建者，与其本人手工创建完全一样。

目标不存在、属于其他租户、不是 active，或对两人中任何一人不开放，都返回同一个拒绝 `delegation_target_unavailable`，文案不说明是哪一种，也不像 daemon 那样列出调用方可用的 Workspace，因为所有能读 A 的人都会看到这些名称。模型从用户或 A 的指令中得到 Workspace ID。审批模式不兼容等其他拒绝，只有在两人都通过权限检查后才会报告。

`owner_only` Session 被排除在外，因为它的上下文必须留在同一所有者的私有 Session 中（`ManagedSessionMessageRoutes.requirePrivateRoute`），而 B 是普通 Session。

### 4.6 B 的审批模式

调用方模式取派发时 A 的生效模式，目标模式取 B 中新建 Session 的默认模式。结果沿用 daemon 的 `delegatedApprovalMode` 矩阵：

| A \ B           | `default` | `auto-edit` | `auto` | `yolo`      |
| --------------- | --------- | ----------- | ------ | ----------- |
| **`default`**   | `default` | `default`   | 拒绝   | `default`   |
| **`auto-edit`** | `default` | `auto-edit` | 拒绝   | `auto-edit` |
| **`auto`**      | `default` | 拒绝        | `auto` | `auto`      |
| **`yolo`**      | `default` | `auto-edit` | `auto` | `yolo`      |

Plan 模式与 daemon 不同：daemon 的函数可能返回 Plan；这里从 Plan 模式发起的委托会被拒绝，新 Session 也不会以 Plan 模式启动。

结果作为创建时请求的审批模式传入。创建路径本来就会按 B 的 profile 提供的模式校验它，并存为新 Session 的初始模式。有 B 权限的人之后可以修改该模式，与 B 中其他 Session 一样。

### 4.7 中继与结果投递

`SessionDelegationRelay` 扫描 A 的 `session_delegation` 记录及其账本行，并用与子任务中继相同的 claim 列认领已有的行：

| A 的记录                           | 账本行       | 动作                                                 |
| ---------------------------------- | ------------ | ---------------------------------------------------- |
| 未派发，超过 15 秒                 | 无           | 重新执行 §4.3 的派发。                               |
| 未派发，超过 10 分钟，或已请求停止 | 无           | 插入不带目标的行。                                   |
| 未到终态                           | 不带目标     | 把 A 的记录结算为拒绝或取消。                        |
| `dispatch_started`                 | `watching`   | 把目标 ID 提交到 A。                                 |
| `running`                          | `watching`   | 读取目标 Turn。如已请求停止，则取消该 Turn（§4.8）。 |
| 结果已提交                         | `delivering` | 提交接受记录，再把该行标为 `done`。                  |

账本行出现之前不需要认领，因为唯一键保证重复派发无害。两个时长为建议常量。

每次扫描取到期最久的 50 条带目标的行。每次查看都会推迟该行的下一次查看，因此长时间运行的委托不会让中继一直看不到较新的委托。

目标 Turn 完成后，中继再检查一次权限：A 的 Session 所有者和操作人都必须仍能读 B。这里有 `READER` 即可，因为这样的人本来就能在 B 中打开结果。只要有一人不能读，B 的任何文本都不会送到 A，委托以 `target_failed` 结束，提示只说明结果不可用。

这次检查紧接在复制之前进行，但不在提交接受记录的那个事务里。如果访问权限恰好在两者之间被收回，结果仍会送达，与早一刻送达没有区别。重试复制时会重新检查；一旦副本写入 A，之后只重试接受这一步，不再检查。

否则，中继把该 Turn 最新的 assistant 消息和一份回执复制到 A。`sent` 模式下，同一个 journal 事务提交接受记录和唤醒 A 的通知输入；`first-turn` 模式下，等待中的工具调用读取已接受的结果，不唤醒 A。每次委托只有一条接受记录，重复投递不会改变任何内容。结果到达时如果 A 正在关闭或已关闭，则标为 `orphaned`。

Turn 完成但没有文本时，投递一句说明这一情况的固定文案。Turn 失败、被 B 中其他人取消，或 Session 被删除，都让委托以 `target_failed` 结束。处于 `RECOVERY_BLOCKED` 的 Turn 尚未结束，中继会继续观察。

`first-turn` 的等待使用与 `agent` 工具相同的子任务等待计数，因此等待中的 Turn 不占 Turn 名额（[Turn 名额设计](2026-12-06-managed-harness-turn-slots.zh-CN.md) §4.5）。那里的论证假设链条只有一层；这里 A 可能等待 B，而 B 又在等待自己的子代理，但链条仍然有限，因为由委托创建的 Session 不能再委托。Harness 重启后，这一等待与前台子任务的等待以同样方式恢复，并受 A 的 Turn 截止时间约束。如果加载时需要重新启动已批准的调用，加载会在该调用开始等待时就返回：中继只能把结果投递给已加载的 Session。

External Workspace 同一时刻只有一个持有者，而 Session 在等待期间不会放开挂载。如果两个 Session 互相等待对方 External Workspace 里的工作，就永远不会结束。因此在这类 Workspace 上，只要 A 持有挂载，或同一轮工具调用需要挂载，`first-turn` 调用就会被拒绝，答复会建议改用 `sent`。除 agent、workflow 和其他委派之外，同一轮里的任何调用都算作需要挂载，这与等待 agent 或 workflow 时的规则一致。因此，有些本来可以等待的组合也会被拒绝，例如同时发送一条消息。

### 4.8 取消与关闭

| 触发                                   | 效果                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------- |
| 在 A 上取消任务                        | 在 A 中记录停止请求，中继取消目标 Turn。                                |
| `first-turn` 等待期间 A 的 Turn 被取消 | 与取消任务相同。                                                        |
| `sent` 返回之后 A 的 Turn 被取消       | 无影响，委托继续。这与会随之停止的后台子代理不同。                      |
| A 的 Session 关闭                      | 对每个未结束的委托执行与取消任务相同的操作，记录全部到终态后 A 才关闭。 |

如果 B 尚不存在，停止操作插入不带目标的行，不会有任何 Turn 启动。如果 B 已存在，只用普通的 Turn 取消操作取消记录中的目标 Turn。如果该 Turn 已经结束，B 中不发生任何变化，保留其真实结果。任何路径都不会关闭 B 的 Session，也不会触碰其中其他 Turn 或排队消息。

关闭级联目前只查找 `child_agent` 和 `workflow` 记录，因此需要为委托增加单独的分支。

### 4.9 任务视图

- `PublicTask` 增加 `target_workspace_id`、`target_session_id` 和 `target_turn_id`，`WebShellTask` 增加对应的驼峰字段，只在这一种类上出现。`child_session_id` 保持缺省，因为它的契约保证能读任务的人也都能读那个 Session。打开目标需要 B 的权限。
- `waiting` 状态在读取任务时计算：目标 Turn 有未处理的 Action 时，运行中的任务显示为 `waiting`。不写 A 的 journal，因此不会为它发出 `state_changed` 事件。这里读取的是未处理的 Action 本身，而不是 Turn 的停放标记，所以也覆盖没有启用停放的部署。
- Action 留在 B 的 Session 上，只有有 B 权限的人能看到并回答。
- Web Shell 显示新种类，并链接到目标 Session。

### 4.10 跟进已有 Session（Slice 2）

跟进也是一次委托，只是目标为 B 中已有 Session 的一个新 Turn。A 侧审批、记录、账本、操作人、中继、结果、取消、关闭和任务视图都与上文相同。本节只列出不同之处。

**工具。** `create_sub_session` 增加可选参数 `sessionId`。`workspace` 仍为必填，且必须是该 Session 所在的 Workspace。`name` 不能与 `sessionId` 同时使用。`first-turn` 等待这段 prompt 启动的那个 Turn。

模型首先要知道这个 ID。`sent` 调用的回答及其结果通知会给出目标 Session。`first-turn` 调用完成后，结果末尾会多一行，给出该 Session 及其 Workspace。没有启动任何内容的调用只说明这一点，因为对跟进来说，没有启动的是 Turn。

**记录与信封。** 记录不变。它规定 `targetSessionId` 和 `targetTurnId` 在目标存在时一起设置，且只设置一次，这条规则继续成立：跟进在其 Turn 获得准入后才写入这两个 ID。调用所指定的 Session 放在启动信封里，此时信封的键为 `schemaVersion`、`sourcePromptId`、`targetWorkspaceId` 和 `followUp: { targetSessionId, prompt }`，没有 `name` 和 `prompt`。新建 Session 的信封格式不变。不认识跟进的服务端找不到 `prompt`，会直接失败。如果只是在 `prompt` 旁边增加一个键，它就会新建一个 Session，而这绝不能发生。

**哪些 Session 可以跟进。** 先做 §4.5 的权限检查，规则不变：两人都需要 B 的 `OPERATOR` 或 `OWNER`。之后，该 Session 必须：

- 属于该租户和所填的 Workspace，并且是 `ACTIVE` 的公开 Session；
- 没有父 Session，因为子 Session 只接受委派给它的输入；
- 不是 `owner_only`，即使两人都是它的所有者，因为它的上下文不能让 A 的其他读者看到。

其他情况一律以 `delegation_session_unavailable` 拒绝，且文案相同，因此私有 Session 与不存在的 Session 看起来一样。新 Turn 的常规检查（例如模型、worktree 和该 Session 创建者的权限）同样适用，其拒绝的记录方式与新建 Session 相同。

**审批模式。** 该 Session 有自己的模式，跟进绝不修改它。把 A 的模式和该模式作为 §4.6 矩阵的两个输入，只有结果等于该 Session 的模式时才允许跟进。因此 `default` 的 Session 不能跟进 `yolo` 的 Session。B 处于 Plan 模式只会让 Turn 更受限，不构成拒绝理由。与 Slice 1 一样，有 B 权限的人可以在 Turn 运行期间修改模式。

**准入。** 派发端点通过 `insertTurnCommand` 准入该 Turn，提交人为操作人，幂等键由 A 的 Session ID 和 `childRunId` 派生。同一事务写入账本行，因此 §4.4 的两条规则继续成立：Turn 与它的行一起提交；如果提前取消先占用了该键，Turn 会一起回滚。该事务锁定 B 的 Session 行，不锁定 A 的 Session 的任何行。与其他所有 Turn 一样，权限在事务之前检查，事务内不再重复检查。

账本行使用 `target_kind = 'DELEGATED_TURN'`，`target_id` 为 Turn ID，Session ID 放在 `result_json` 中。需要单独的种类，是因为 `DELEGATED_SESSION` 表示该 Session 由委托创建，如果沿用它，由人创建的 Session 就会失去委托的权利。

**递归。** 被跟进的 Session 本身可能允许委托，所以"由委托创建的 Session 不能委托"这条规则不够。如果发起调用的 Turn 是某个账本行的目标，则拒绝该调用。按 Turn ID 的查询使用 `idx_ma_operation_target`。由该 Turn 之后唤醒的 Turn 本来就会被拒绝，因为无法确定操作人（§4.5）。因此，互相等待的委托链始终只有一层。

**忙碌的 Session。** `turn_active`、`user_message_queue_pending` 和 `session_context_busy` 不算拒绝。端点对它们的回答是"尚无结论"，且不写入任何行。这就是结果未知时的现有路径：记录停在 `dispatch_started`；`sent` 返回任务 ID 并说明启动尚未确认；`first-turn` 继续等待；中继会重复派发。

- 记录满 15 秒后由中继接手。重复派发没有害处；而最常见的忙碌 Session，正是刚把结果送到 A、还在收尾上一个 Turn 的那个。
- 扫描轮流处理没有目标的记录。每次扫描取接下来的 50 条，新一轮距上一轮开始至少 5 秒。大量等待中的跟进会拖慢一轮，但不会让其他委托轮不到。
- 10 分钟（现有上限）后中继放弃，委托以 `target_refused` 结束。
- prompt 绝不放进 B 的用户消息队列，否则会被注入到别人正在运行的 Turn 中。B 中的人发起的 Turn 和消息优先，等待中的跟进之间没有先后顺序。
- 等待期间停止委托或关闭 A，会结束委托且不启动 Turn，与 §4.8 相同。

如果两个 Session 的 Turn 都在等待对方的 Session，它们最多互相阻塞到该上限。遇到忙碌就立即拒绝会更简单，但每次调用都需要单独审批，而且紧跟在结果之后的跟进会随机失败。

## 备选方案

| 备选方案                          | 不采用的原因                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------- |
| 扩展 `agent` 工具和 `child_agent` | 每条子任务规则（复制绑定、出结果后关闭、只有一个 Turn）都要开例外。                 |
| 新建账本表，并按目标 Session 排队 | 新 Session 不会忙，而跟进可以在 A 中等待（§4.10）。未标记的迁移还会阻止服务端回滚。 |
| 由中继在后台创建 B                | `sent` 无法返回目标 ID，拒绝也只能稍后以通知形式到达。                              |
| 审批之前先调用预检                | 同样的检查要多一处实现，而且派发时预检结果可能已经过期。                            |
| 在 `ma_turn` 上用列记录委托深度   | 唤醒 Turn 没有 `ma_turn` 行。只要知道 Session 是否由委托创建就够了，且已有记录。    |
| 为单个 Turn 锁定审批模式          | 需要在 Turn 和 Harness 中都有一个不会被实时审批更新放宽的模式。改为拒绝跟进。       |
| 跟进忙碌的 Session 时立即拒绝     | 每次重试都需要重新审批，而且紧跟在结果之后的跟进会随机失败。                        |
| 为所指定的 Session 增加记录键     | 信封已经带有该信息，却要在两种语言中为记录增加新规则。                              |
| 把 B 的等待状态写入 A 的 journal  | 只为改一个标签就要在 Harness 上加载 A 的 Session。                                  |

## 约束与风险

- **批准之后仍可能被拒绝。** 权限在 A 批准之后才检查，所以有人可能批准了一次随后被拒绝的调用。
- **工具调用的耗时等于在 B 中创建一个 Session 的耗时**，包括扩展包解析。
- **结果会跨越权限边界。** 能读 A 的 Session 的人都能读到结果，能读 B 的 Session 的人都能读到 prompt。审批提示会说明结果的这一点。
- **B 中的 Session 会累积。** 没有机制自动关闭它们。§4.1 的启动限额约束了一个 Session 能创建的数量。
- **升级顺序。** 所有 Java 服务端和 Harness 都升级到新版本之后才能打开配置项。关闭配置项只停止新的委托，未结束的委托仍会完成。旧 Harness 无法解析新的记录种类，因此打不开含有该记录的 Session。回滚 Harness 会让这些 Session 无法使用，直到再次升级。
- **跟进功能的升级顺序。** 先升级所有 Java 服务端，再升级任何 Harness；回滚时顺序相反。Harness 升级后就会提供 `sessionId`。过旧的服务端会让这样的调用失败，且不创建任何内容。过旧的 Harness 无法读取跟进的信封，因此在升级之前无法投递其结果。
- **跟进会读到该 Session 的历史。** 它的回答可能复述该 Session 之前的任何内容，而能读 A 的人都能读到这个回答。两人本来就能在 B 中读到这些内容，私有 Session 则已排除。
- **等待中的跟进会产生查询开销。** 最初 15 秒之后，每个跟进每轮都会执行一遍派发检查，最长 10 分钟。对忙碌的 Session 尝试一次需要 38 条 SQL（在 MySQL 8.4 上测得），因此一个等待中的跟进会让每个服务端副本每秒最多发出约 8 条。一次扫描最多处理 50 条记录，一个 Session 最多有 4 个未结束的委托。
- **较晚的拒绝没有通知。** 等待之后才被拒绝的 `sent` 跟进不会发送通知，与其他被拒绝或失败的 `sent` 委托相同，只在任务上显示。
- **增加一次扫描。** 中继在每个扫描周期、每个服务端副本上增加一次走索引的查询，与子任务中继相同。
- **自动化受限。** 由循环或监视器等唤醒启动的 Turn 不能委托（§4.5），只有委托自身结果触发的唤醒可以。
- **类大小限制。** 若干持久层类已达到 `ClassSizeRatchetTest` 上限，新逻辑放在新类中。

## 分片实施计划

| Slice                    | 内容                                                          | 退出条件                                                       |
| ------------------------ | ------------------------------------------------------------- | -------------------------------------------------------------- |
| 0                        | 本文档                                                        | 维护者确认操作人规则（§4.5）、账本行（§4.4）和工具形态         |
| 1a. 契约                 | 两种语言的记录种类、§4.2 中除启用列表外的登记项，以及任务字段 | 共享 fixtures 在 TypeScript 和 Java 中通过；尚无代码创建新种类 |
| 1b. 控制面               | 派发端点、账本行、中继、取消，以及关闭级联分支                | 验证计划第 2 至 4 项在 H2 和 MySQL 上通过                      |
| 1c. Harness 与 Web Shell | 启用新种类、工具、审批、等待、通知和任务链接                  | 两种模式下从 A 到 B 的真实进程运行通过；配置项默认保持关闭     |
| 2. 跟进                  | §4.10                                                         | 验证计划第 8 至 10 项通过                                      |
| 3. 加固                  | 在每两次提交之间的每一步注入故障，以及一次完整的端到端运行    | 配置项可以默认打开                                             |

## 验证计划

1. **契约。** 共享 fixtures 覆盖合法记录体、每一种错误的键和每一个被禁止的步骤，并由两种语言分别重放。
2. **账本顺序（MySQL）。** 派发与提前取消并发、派发与派发并发，分别让每一方先提交：恰好只有一行，只有该行指明 B 时 B 才存在，且 A 的记录与之一致。同时进行的 A 到 B 与 B 到 A 派发能够完成且不死锁。对按目标查询做一次执行计划检查。
3. **权限。** 覆盖 §4.5 表格的每一行，并依次让每个人缺少权限。所有不可见的目标产生相同的拒绝。运行期间任何一人失去 B 的读权限时，B 的文本都不会送到 A。审批矩阵逐格测试，并覆盖 Plan 模式和 `owner_only` 发起方。
4. **现有读取方。** 存在未结束的行时，资源回收、外部 Workspace 退役和 worktree 移除暂缓；进入终态后继续。
5. **真实进程端到端。** A 和 B 有不同的指令、Skills 和文件。两种模式都返回正确的结果和 ID。B 中的 Action 让 A 的任务显示 `waiting`，并在 B 中回答。运行期间取消不影响 B 的 Workspace 中的另一个 Turn，且 B 的 Session 保持 `ACTIVE`。Turn 名额上限为 1 时，同一 Harness 上的 `first-turn` 委托能够完成。
6. **故障。** Slice 1 中丢弃端点的应答，并在运行期间重启 Java 和两个 Harness。Slice 3 中，对新建和已有的 Session，分别在每两次提交之间的每一步停止，并在此时杀死 Harness 或重启 Java。
7. **不变的路径。** 现有的 `agent`、workflow 和关闭测试套件在不修改断言的情况下通过。
8. **跟进的准入（H2 和 MySQL）。** §4.10 的每个条件依次不满足；所有不可用的 Session 产生相同的拒绝；任何情况都不创建 Session。审批矩阵逐格测试。派发与提前取消并发、派发与派发并发，都恰好留下一行，且只有该行指明 Turn 时 Turn 才存在。
9. **忙碌与递归。** 三个忙碌错误码都不留下行；Session 空闲后中继启动该 Turn，超过上限后放弃。即使更早的等待者多于一次扫描的数量，中继也会启动 Session 已空闲的那一个。等待期间停止不会启动任何内容。被跟进的 Turn 不能委托，而同一 Session 中由人启动的下一个 Turn 可以。中继最后一次尝试读不到目标 Turn 时保留该行。
10. **真实进程端到端跟进。** A 以两种模式分别跟进一个由它委托创建的 Session 和一个由人在 B 中创建的 Session。第二个 Turn 能依据第一个 Turn 的上下文回答。B 中的 Session 数量不变。
11. **项目目录。** 分别向根工作区和导入的 `projects/L` 派发，检查新 Session 的目录为 `.` 和 `L`。无权时不创建。重放新旧委托都不得多建 Turn，跟进旧 Session 后其目录仍为 `.`。

## 验收标准

配置项打开时以下各条全部成立，Slice 1 才算完成：

- 来自 A 的新建委托在 B 的默认项目目录中执行，使用 B 的指令、Skills 和工具，A 的绑定不变。
- `first-turn` 返回它启动的 Turn 的结果。`sent` 立即返回任务 ID 和目标 ID，其结果之后恰好唤醒 A 一次。
- 如果 A 的 Session 所有者或该 Turn 的提交人没有 B 的权限，调用得到的拒绝与目标 Workspace 不存在时相同，且不创建任何内容。
- 如果 Turn 结束时两人中有任何一人已不能读 B，A 得不到 B 的任何文本。
- B 的 Session 启动时的审批模式绝不比 A 的更宽。
- 经历任意一次崩溃、应答丢失或重试之后，只有一个目标 Turn 和一次结果投递。
- 任意时刻取消，结果要么是 B 中没有 Session，要么是 B 的目标 Turn 已被取消或早已结束，且 B 的 Session 保持打开。
- 配置项关闭时，没有 Session 提供该工具，现有行为不变。

以下各条也成立，Slice 2 才算完成：

- 按 Session ID 跟进会在该 Session 中作为一个 Turn 执行，并带有其上下文，无论该 Session 由委托创建还是由人创建。跟进绝不创建 Session，该 Session 的所有者、创建者、标题和审批模式都不变。
- 两种模式下，完成的调用都会把跟进所需的 ID 告诉模型。
- 不存在、已关闭、私有、属于子 Session 或位于其他 Workspace 的 Session 得到同一种拒绝，且不启动任何内容。
- 跟进绝不在审批模式比 A 所允许的更宽的 Session 中执行。
- 对忙碌 Session 的跟进在正在运行的工作之后启动，或在超过上限后以拒绝结束，绝不加入别人启动的 Turn。
- 取消跟进不影响该 Session 的任何其他 Turn 和消息。
- 由委托启动的 Turn 不能再委托。

## 延后的工作

以下扩展等有具体需求时再做：

- **从唤醒中委托。** 循环和监视器可以用设置者的身份委托，但要先在唤醒上记录设置者。
- **收紧单个 Turn。** Slice 2 改为拒绝（§4.10）。
- **把失败的 `sent` 委托告知 A。** daemon 会这样做。这里的失败没有可接受的结果，需要单独的通知记录。
- **展示 A 对 `sent` 结果的回复。** 已在公开事件流中实现，循环和后台代理也是如此：[展示 Hosted Harness 自己启动的 Turn 的回复](2027-01-01-managed-wake-turn-replies.zh-CN.md)。

# Managed Agent：跨 Workspace 任务委托与会话跟进设计

[English](2026-12-29-managed-cross-workspace-delegation.md) | [简体中文](2026-12-29-managed-cross-workspace-delegation.zh-CN.md)

状态：方案设计中（日期：2026-12-29）。对应 Issue：[#22906](https://github.com/QwenLM/qwen-code/issues/22906)。
基线：`main` @ `ed0192e84986`。本文档描述的设计尚未实现。

## 问题背景与现状

在 Managed Agent 部署中，每个独立注册的 Workspace 拥有各自的目录、指令（`ma_workspace.instructions_text` / `QWEN.md`）、Skills、扩展包、工具集、Runtime 绑定以及访问策略。当前，位于 Workspace A 中的 Managed Session 无法将任务委托给已授权且独立注册的 Workspace B，也无法按会话 ID 跟进 B 中已有 Session：

1. **Hosted 工具面不支持指定目标 Workspace 或 Session。** `packages/serve/src/hosted-workspace-tool-turn.ts` 中的 Hosted `agent` 工具仅接收同 Workspace 子代理参数（`description`、`prompt`、`run_in_background`、`isolation`、`subagent_type` 及 team 相关字段）。daemon 侧的 `create_sub_session` 工具（`packages/core/src/tools/create-sub-session.ts`）仅在 `qwen serve` ACP 模式下注册。
2. **子会话创建直接复制父级 Workspace 绑定。** `ChildSessionAdmissions.insertChildSession`（`packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/ChildSessionAdmissions.java`）通过 `SELECT ... FROM ma_session WHERE session_id = parent` 插入子行，原样复制 A 的 `workspace_id`、`workspace_generation`、`workspace_storage_id`、`cwd_relative`、`tool_profile`、`approval_mode`、`skillsRef` 与 `model_config`。该路径绕过了标准 Workspace 会话创建管线（`ManagedAgentService.createSession` / `AgentSessionAdmissions.insertWorkspaceSessionCommand`），因此无法解析 B 的绑定、`defaultSkillPins`、`platformPins` 以及 `ManagedInstructionStore` 指令。
3. **Runtime 挂载鉴权禁止跨 Workspace 的 `parent_session_id`。** `WorkspaceAttachmentAuthorizer.inheritedExecutionActor` 会沿 `parent_session_id` 向上回溯至根会话，并拒绝任何 `(workspace_id, workspace_generation, workspace_storage_id)` 与父会话不一致的 Session（抛出 `409 workspace_unavailable`）。`requireWorktreeAncestorsReady` 同样沿此父链校验。
4. **Public 子会话为一次性且不可变。** `ChildResultRelay.deliver` 在结果被父级接受后立即调用 `closeFinishedChild`（`admitChildClose`），将子会话置为 `CLOSED`。`AgentSessionPolicies.requirePublicChildImmutable` 拒绝任何针对 `public_child_agents_version == 1` 子会话的新 Turn（返回 `409 unsupported_feature`，由 `HostedPublicWorkspaceIT` 断言固化）。
5. **1:1 血缘与单 Turn 中继假设。** `ma_session` 仅维护单列 `parent_session_id`/`parent_child_run_id` 边，且 `ChildDispatchEvidence` / `ChildResultRelay` 假设每个子会话仅对应唯一首轮 Turn（`soleTurn`）。该模型既无法表达对同一 Session B 的多次跟进（N:1），也无法在不破坏其所有权与血缘的前提下跟进用户独立创建的 Session B。
6. **闭集记录结构与任务视图缺少 Turn 关联。** `managed-child_run`（`kind: "child_agent"`）是严格 17 键闭集，不含 `targetWorkspaceId` 或 `targetTurnId`，且要求开链时 `childSessionId` 必须为 `null`。`PublicTask` 与 `WebShellTask` 仅暴露 `child_session_id`（OpenAPI 契约将其限定为同 Workspace 的 `child_agent`/`workflow` 任务），未暴露 `target_workspace_id`、`target_session_id` 与 `target_turn_id`。
7. **取消与父级关闭级联会销毁目标 Session。** `ChildResultRelay.stopChild` 与 `SessionLifecycleCoordinator.cascadeChildScopes` 在取消或父会话关闭时都会取消子会话的 latest Turn 并发起 `CLOSE_SESSION`。若作用于 B 中的委托会话或独立会话，会破坏 B 中的无关工作。
8. **用户消息队列回合中注入与实时审批提权隐患。**
   - `JdbcManagedUserMessageStore.claimLocked` 会将 `ma_user_message` 中所有 `queued` 行直接拉入当前正在运行的 Turn 做回合中注入；若将跨 Workspace follow-up 放入 `ma_user_message`，会被合并进 B 正在运行的无关 Turn 并绕过降级审批模式。
   - `hostedTurnApproval` 与 `createHostedLiveApprovalReader`（`packages/serve/src/hosted-approval-selection.ts`）会拒绝 `revision == 0` 且 `mode !== initial.mode` 的 Turn，且运行期间轮询 `/approval:query` 可能将已降级的委托 Turn 重新拉高到 Session B 实时的 `yolo` 模式。

[子代理设计](2026-10-04-managed-child-agents.zh-CN.md) 明确将跨 Workspace 子会话列为后续切片；需要对齐的 daemon 侧语义记录在 [跨 Workspace 子会话设计](2026-11-16-cross-workspace-sub-sessions.zh-CN.md)（#17454、#17484、#17818）中。

## 目标与范围边界

### 目标

- 允许 Workspace A 中符合条件的 Managed Session 按稳定 `workspaceId` 将任务委托给已授权且独立注册的 Workspace B，在 B 的授权 Runtime、目录、指令、Skills、工具与策略下执行，同时保持 A 的 Workspace 绑定不变。
- 未指定目标时完整保留现有同 Workspace Hosted `agent` 行为，零回归。
- 支持两种完成模式：
  - `first-turn`（默认）：等待本次 prompt 在 B 启动的精确 Turn 完成，并将其结果返回给 A 中的原始工具调用。
  - `sent`：受理后立即返回持久任务引用，允许 A 继续执行，并在该 Turn 终态后通过持久化 acceptance + 通知输入 + wake 异步回传结果给 A。
- 支持按 `sessionId` 对委托创建的 Session 以及 B 中兼容的独立创建 Session 进行跟进（follow-up），保持 B 的上下文、所有权与血缘完整，绝不静默创建替代 Session。
- 在工具返回值、异步通知及 Public / Web Shell 任务视图中暴露持久关联 ID（`taskId`、`targetWorkspaceId`、`targetSessionId`、`targetTurnId`）。
- 在预检与每次物理派发时校验租户隔离、目标权限（`OPERATOR+`）、目标可用性、Workspace/Session 一致性及审批策略兼容性，失败即拒绝（fail-closed），绝不回退到 A 或泄露不可访问资源的存在性。
- 保持待处理 Action（pending Actions）严格绑定在归属 Session 上。
- 保证取消隔离（不影响 B 中无关工作）以及模糊 ACK 重试与执行中断连重连下的严格幂等（不启动重复 Turn、不重复投递结果）。

### 非目标

- 原生 `@agent` 协作绑定（#17419）以及跨 daemon / 关联 daemon 路由（#20137、#21471）；本设计作用于单一 Managed Agent 部署内。
- Web Shell `/send` 输入框命令与右侧只读审批抽屉（后续 UI 切片可直接基于本文档引入的契约构建）。
- 跨租户委托或绕过目标 Workspace 访问授权。
- 跨 Workspace 的 worktree 或 snapshot 隔离（`isolation: "worktree"` / `"snapshot"` 继续限定在同 Workspace 子代理）。
- 将 Workspace B 的待处理 Action 跨 Workspace 聚合进 Workspace A 的 `actions/query?includeChildren=true` 响应中。

## 核心设计决策

1. **将单次委托任务（Delegation Run）与目标 Session 生命周期彻底解耦（N:1）。**
   一次委托是 Session A 中的一条持久任务，与 Session B 中的单个 `targetTurnId` 呈 1:1 绑定，与 `targetSessionId` 呈 N:1 绑定。在 B 中新建 Session 时，以 Session A 的实际操作主体（`COALESCE(owner_actor_key, creator_actor_key)`）复用标准 Workspace 创建管线（`AgentSessionAdmissions.insertWorkspaceSessionCommand`），生成一个正常的 `ACTIVE` Session：完成后**永不自动关闭**，且**不设置** `parent_session_id` 或 `public_child_agents_version = 1`。现有同 Workspace `child_agent` 与 `workflow` 语义完全不受影响。
2. **新增独立 Hosted 工具 `create_sub_session`，而非重载现有 `agent`。**
   `create_sub_session` 在参数形态与默认值（默认 `completion: "first-turn"`）上与 `qwen serve` 对齐，保持现有 Hosted `agent` 代码与行为 100% 不变，并由独立 Harness 能力 token `cross-workspace-delegation/1` 门控。当 `create_sub_session` 同时省略 `workspace` 与 `sessionId` 时，在 A 所在 Workspace 创建独立且可跟进的 Session（与 `qwen serve` 一致），不干扰 `agent`。
3. **在 `managed-child_run` 域内新增 `kind: "session_delegation"`，不修改 `child_agent` 结构。**
   沿用 H4c 新增 `kind: "workflow"` 的先例，`managed-child_run` v1 为 `kind: "session_delegation"` 分发第三种闭集记录体，并投影为 `TaskKind = "session_delegation"`。由于 `ChildResultRelayQueries` 仅扫描 `task_kind IN ('child_agent', 'workflow')`，旧版 `ChildResultRelay` 与 `SessionLifecycleCoordinator` 关闭级联不会误触委托任务；同时 `session_delegation` 直接复用 `managed-child_acceptance` 三事实确认管线（`terminal → accepted → consumed`）、`TaskCancelCoordinator` 及 `commitAwaitAgent` 前台等待恢复机制。
4. **使用独立的 `ma_session_delegation` 账本/队列表，不复用 `ma_user_message`。**
   `ma_user_message` 面向回合中用户追问注入（`claimLocked` 会将排队行拉入正在运行的 Turn）且在 Web Shell 中对用户可编辑。独立的 `ma_session_delegation` 表同时承担 Relay 账本与按目标 Session 排序的 FIFO 等待队列职责，将委托 prompt 与回合中注入及用户队列控件完全隔离。
5. **仅在真实 `ma_turn` 落盘后再暴露 `targetTurnId`。**
   排队期间绝不预分配推测性的 `turnId`。当 B 为新建或当前空闲时，`targetTurnId` 立即落盘并在 attach 时暴露；当 B 忙碌时，委托进入 `queued`（任务状态 `pending`），立即可见 `taskId`、`targetWorkspaceId` 与 `targetSessionId`；待 B 空闲、二次鉴权重验通过并插入真实 `ma_turn` 后，Relay 提交 `attach_turn` 暴露真实 `targetTurnId` 并将任务推进为 `running`。这彻底杜绝了 404 竞态与幽灵 Turn ID。
6. **统一精准取消语义 —— 绝不关闭 Session B，绝不触碰 B 中无关 Turn。**
   无论由显式取消任务（`cancelTask`）、`first-turn` 等待期间取消父 Turn，还是父 Session 关闭级联触发，停止委托均执行同一幂等动作 `stopDelegation`：
   - 若处于 `creating` / `queued`（尚未生成 `targetTurnId`）：将委托行移出队列，确保不在 B 中启动新 Turn；
   - 若 `targetTurnId` 处于 `ACCEPTED` 或 `RUNNING`：仅对该精确 `targetTurnId` 发起带幂等键的取消；
   - 若 `targetTurnId` 已终态：对 B 无操作；
   - **绝不**对 B 发起 `CLOSE_SESSION`，也绝不触碰 B 中其他 Turn 或用户排队输入。
     对于 `sent` 委托，取消发起它的父 Turn 不会取消已受理的委托（仅显式 `cancelTask` 或父 Session 关闭会停止它；到达正在关闭/已关闭父级的晚到结果标记为 `orphaned`，绝不复活 A）。
7. **待处理 Action 严格保留在归属 Session B —— 不跨 Workspace 聚合进 A 的 `includeChildren`。**
   B 的待处理 Action 仅通过 B 自身的 `actions/query(sessionId=B)` 与 `actions/respond(sessionId=B)` 在 B 的权限体系下查询与响应。当 B 的 `targetTurnId` 因待处理 Action 停泊（`HARNESS_ACTION_PARKED`）时，Relay 将 A 侧委托任务状态投影为 `waiting` 并附带 `targetWorkspaceId`、`targetSessionId`、`targetTurnId`，宿主可据此引导有权限的用户前往 B 审批，避免跨 Workspace 权限侧漏及混入 B 中无关 Turn 的审批卡片。
8. **跟进场景下采用按 Turn 冻结的降级审批锁（不修改 Session B 自身策略）。**
   不同于 `qwen serve` 收紧跨 Workspace follow-up 时会修改目标会话的实时模式，Managed Agent 将兼容有效模式仅冻结在委托生成的 `ma_turn` 行上（`approval_mode`、`is_plan_enabled`、`is_delegated_approval_locked = 1`），并在该 Turn 的 `managed-admission` 载荷中携带 `delegationApprovalPinned: true`。Hosted Harness 在 `approval_revision == 0` 时合法接受该收紧锁，并在该 Turn 执行期间禁止实时审批轮询向上提权，使 Session B 自身的 `selected_approval_mode` 对后续用户 Turn 保持原样。
9. **Turn 级 `delegation_depth` 防止 A ↔ B 循环递归，且不污染独立 Session 血缘。**
   不对独立创建的 Session B 修改 `ma_session.child_depth`，而是每次委托 Turn 记录 `ma_turn.delegation_depth = callerTurnDepth + 1`（默认上限 `1`，与 `qwen serve` 对齐），从而拦截两个独立顶层会话 A → B → A 的无限 ping-pong 循环，同时保持 B 的所有权与血缘零改动。
10. **采用不带 `compat_` 标记的正式迁移 `V17__managed_cross_workspace_delegation.sql`。**
    依据 [兼容迁移规范](2026-12-21-managed-schema-compatible-migrations.zh-CN.md)，`ma_turn.delegation_depth` 与 `ma_turn.is_delegated_approval_locked` 属于安全围栏列，旧版服务端若忽略它们将绕过递归深度限制或降级审批锁。因此 `V17` 不加 `compat_` 前缀（与 `V14` 一致），采用 server-first 升级并在发布说明中标明回滚需恢复升级前备份。

## 分层详细设计

### 4.1 记录契约（`managed-child_run` 与 `managed-child_acceptance`）

#### `managed-child_run`，`kind: "session_delegation"`（Schema Version 1）

在 `packages/core/src/managed-runtime/managed-child-run-record.ts` 与 `packages/managed-agent-server`（新增 `ManagedDelegationRecords`，由 `ManagedExtensionRecords.requireChildRun` 分发）中与 `kind: "shell"`、`kind: "child_agent"`、`kind: "workflow"` 并列注册。`isChildSessionRun(record)` 对 `"session_delegation"` 保持返回 `false`；新增显式分类谓词 `isSessionDelegationRun(record)`，确保所有既有 `child_agent`/`workflow` 逻辑完全隔离。

闭集字段（共 18 个键；可空字段显式存 `null`）：

| 字段                 | 类型与约束                                                                                                         | 可变性                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| `kind`               | `"session_delegation"`                                                                                             | 固定                   |
| `delegationId`       | 稳定 ID（链记录 ID，由 `promptId:callId` 确定性派生）                                                              | 固定                   |
| `ownerScopeId`       | 稳定 ID（父 Session A 的 ID）                                                                                      | 固定                   |
| `delegationDepth`    | 整数 `1..8`（`callerTurnDepth + 1`）                                                                               | 固定                   |
| `completion`         | `"tool"`（对应 `first-turn`）或 `"sent"`                                                                           | 固定                   |
| `targetWorkspaceId`  | 稳定 Workspace ID（`1..128` 字符，不含控制字符）                                                                   | 固定                   |
| `targetMode`         | `"create"` 或 `"follow_up"`                                                                                        | 固定                   |
| `requestedSessionId` | `targetMode == "create"` 时为 `null`；`"follow_up"` 时为目标 UUID                                                  | 固定                   |
| `inputRef`           | 持久引用（保存在父 Session A 资源库中的委托启动信封 JSON）                                                         | 固定                   |
| `targetSessionId`    | `null` 或 UUID；受理/绑定时一次性写入（`"follow_up"` 时必须等于 `requestedSessionId`）                             | Set-once               |
| `targetTurnId`       | `null` 或公开 Turn ID（`turn_...`）；真实 `ma_turn` 落盘后一次性写入                                               | Set-once               |
| `resultVersion`      | 整数，v1 固定为 `1`                                                                                                | 固定（`1`）            |
| `resultRef`          | `null` 或父 Session A 持有的终态结果内容持久引用                                                                   | 仅 `settled` 时写入    |
| `terminalReceiptRef` | `null` 或父 Session A 持有的终态回执 JSON 持久引用                                                                 | 仅 `settled` 时写入    |
| `stopReason`         | `null` 或下方闭集停止原因                                                                                          | 仅终态写入             |
| `stopRequested`      | 布尔值（初始 `false`；置 `true` 后不可清除）                                                                       | 单调（`false → true`） |
| `waitingForTarget`   | 布尔值（仅当因目标待处理 Action 进入 `run.state == "waiting"` 时为 `true`）                                        | 非终态可变             |
| `run`                | H0b `ExtensionRun` 块（`delivery.target == "session"`，`executionCallId` 非空，`effectId`/`deliveryId` 为 `null`） | 仅向前演进             |

校验与状态迁移不变量：

- **开链规则（`isChildRunStart`）**：`run` 满足扩展 run 起始条件（`admitted`、`execution: "intent"`、`delivery.state == "planned"`），`stopRequested == false`、`waitingForTarget == false`、`targetTurnId == null`、`resultRef == null`、`terminalReceiptRef == null`；`"create"` 时 `targetSessionId == null`，`"follow_up"` 时为 `null` 或等于 `requestedSessionId`。
- **执行线演进**：
  - `intent` → `dispatch_started`（Relay 认领/入队或启动派发，`dispatchId` 一次性写入；忙碌 follow-up 排队期间可已携带 `targetSessionId` 而 `targetTurnId == null`，任务保持 `pending`；由于 B 的 Runtime 归属 B 且可能在 B 的 Turn 执行时才挂载，委托记录的 `runtime` 可为空）→ `running_attached`（要求 `targetSessionId != null` 且 `targetTurnId != null`，将任务推进为 `running`）→ `settled`。
  - 在任何 `ma_turn` 启动前发生的失败或取消落入 `execution = "not_started_proven"` 且 `targetTurnId == null`。
- **停止原因（`DELEGATION_STOP_REASONS`）**：
  - `settled`：`"completed"`（要求 `resultRef` 与 `terminalReceiptRef` 同时非空且 `execution == "settled"`）。
  - `failed`：`"target_refused"`（派发前鉴权/可用性/审批拒绝，`execution == "not_started_proven"`）、`"target_failed"`（目标 Turn 未经停止请求即 `FAILED`/`CANCELLED`，`execution == "settled"`）、`"quota_exceeded"`（要求携带 H0b 配额原因，如 `depth_limit`、`count_limit`、`byte_limit`）。
  - `cancelled`：`"stop_requested"`（要求 `stopRequested == true`，`execution ∈ {"not_started_proven", "settled"}`）。
- **终态冻结**：一旦 `run.state ∈ {"settled", "failed", "cancelled"}`，`run` 之外所有字段冻结（含 `waitingForTarget = false`），仅允许 `run.delivery` 向前演进（`planned → accepting → accepted → consumed`，或无结果失败/取消时进入 `cancelled`）。
- **资源闭合**：`inputRef`、`resultRef` 与 `terminalReceiptRef` 必须归属父 Session A 的资源存储（跨 Session 引用一律由父 Session 持有副本）。

#### 委托启动信封（`inputRef` 载荷）

以不可变 JSON 资源存入 Session A 资源库（受 64 KiB 内联上限约束）：

```json
{
  "schemaVersion": 1,
  "kind": "session_delegation",
  "sourcePromptId": "<parent-prompt-uuid>",
  "targetWorkspaceId": "workspace-B",
  "targetMode": "create | follow_up",
  "requestedSessionId": "<uuid | null>",
  "name": "<optional-title-for-create | null>",
  "prompt": "<trimmed delegated prompt>",
  "callerApproval": {
    "mode": "default | auto-edit | auto | yolo",
    "revision": 3,
    "planMode": false,
    "approvalGrant": "manual | auto | yolo | same_workspace",
    "workspaceGeneration": 12
  }
}
```

#### `managed-child_acceptance` 兼容性

`managed-child_acceptance` **无需修改 Schema**。仅需在 `packages/core/src/managed-runtime/managed-session-authority.ts` 和 `packages/managed-agent-server`（在独立 helper 中实现以避免增加 `JdbcManagedExtensionRecordStore` 行数）将其跨记录引用校验从 `isChildSessionRun(child)` 放宽为 `isChildSessionRun(child) || isSessionDelegationRun(child)`，并统一提取链 ID（`childRunId` / `delegationId`）。

#### 任务投影（`ManagedExtensionProjection`）

- `childRunTaskKind`：`"session_delegation" → "session_delegation"`。
- `TASK_KINDS` 与 `CANCELLABLE_TASK_KINDS` 新增 `"session_delegation"`。
- 状态映射沿用共享 run 块规则：
  - `admitted`（creating/queued）→ `pending`
  - `running`（目标 `ma_turn` 活跃）→ `running`
  - `waiting`（`waitingForTarget == true`，目标 Turn 因待处理 Action 停泊）→ `waiting`
  - `settled` → `completed`
  - `failed` → `failed`
  - `cancelled` → `cancelled`
  - `recovery_blocked` → `recovery_blocked`

### 4.2 SQL Schema（`V17__managed_cross_workspace_delegation.sql`）与锁顺序

不修改任何已发布迁移（`V1`–`V16`）。`V17__managed_cross_workspace_delegation.sql`（不带 `compat_` 前缀，server-first 升级）新增以下结构：

1. **新表 `ma_session_delegation`**（同时承担 Relay 账本、按目标 Session 排序的 FIFO 等待队列与幂等锚点）：

```sql
CREATE TABLE ma_session_delegation (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    parent_session_id VARCHAR(64) NOT NULL COMMENT 'Originating Managed Session identity in Workspace A.',
    delegation_id VARCHAR(256) NOT NULL COMMENT 'Stable delegation chain identity in parent Session A.',
    creation_key VARCHAR(128) NOT NULL COMMENT 'Deterministic idempotency key derived from parent_session_id and delegation_id.',
    target_workspace_id VARCHAR(128) NOT NULL COMMENT 'Requested destination Workspace identity (inherits table utf8mb4_bin collation per V5).',
    target_mode VARCHAR(16) NOT NULL COMMENT 'create for a new Session in B or follow_up for an existing Session.',
    requested_session_id VARCHAR(64) COMMENT 'Caller-specified target Session identity for follow_up.',
    target_session_id VARCHAR(64) COMMENT 'Resolved or newly created Session identity in Workspace B.',
    target_turn_id VARCHAR(64) COMMENT 'Authoritative Turn identity created in Session B for this delegation.',
    target_prompt_id VARCHAR(64) COMMENT 'Prompt identity of the delegated Turn in Session B.',
    actor_id VARCHAR(36) NOT NULL COMMENT 'Effective acting principal resolved from parent Session A.',
    delegation_depth INT UNSIGNED NOT NULL COMMENT 'Delegation hop depth (>= 1) enforced against recursion.',
    expected_approval_mode VARCHAR(32) COMMENT 'Compatible approval mode frozen for the delegated Turn.',
    is_expected_plan_enabled TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Whether Plan mode is frozen on the delegated Turn.',
    state VARCHAR(32) NOT NULL COMMENT 'Relay state: creating, queued, binding, watching, delivering, done, orphaned, unknown.',
    is_target_waiting TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Whether the target Turn is currently parked on a pending Action.',
    request_digest CHAR(64) NOT NULL COMMENT 'Canonical digest of the delegation request for idempotency conflict checks.',
    claim_owner VARCHAR(128) COMMENT 'Relay worker currently holding the lease on this delegation.',
    claim_generation BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Monotonic lease claim generation.',
    claim_until BIGINT UNSIGNED COMMENT 'Lease expiry in Unix epoch milliseconds.',
    attempt_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Bounded failure retry counter.',
    available_at BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Earliest next scan time in Unix epoch milliseconds.',
    failure_code VARCHAR(128) COMMENT 'Machine-readable refusal or terminal failure code.',
    last_error VARCHAR(2048) COMMENT 'Sanitized diagnostic failure message.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last modification time in Unix epoch milliseconds.',
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_session_delegation_id PRIMARY KEY (id),
    CONSTRAINT uk_ma_session_delegation_business_key UNIQUE (tenant_id, parent_session_id, delegation_id),
    CONSTRAINT uk_ma_session_delegation_creation_key UNIQUE (tenant_id, creation_key),
    CONSTRAINT ck_ma_session_delegation_mode CHECK (
        (CASE target_mode WHEN 'create' THEN 6 WHEN 'follow_up' THEN 9 ELSE -1 END = CHAR_LENGTH(target_mode))
        AND ((target_mode = 'create' AND requested_session_id IS NULL)
             OR (target_mode = 'follow_up' AND requested_session_id IS NOT NULL))
    ),
    CONSTRAINT ck_ma_session_delegation_state CHECK (
        CASE state
            WHEN 'creating' THEN 8
            WHEN 'queued' THEN 6
            WHEN 'binding' THEN 7
            WHEN 'watching' THEN 8
            WHEN 'delivering' THEN 10
            WHEN 'done' THEN 4
            WHEN 'orphaned' THEN 8
            WHEN 'unknown' THEN 7
            ELSE -1
        END = CHAR_LENGTH(state)
    ),
    CONSTRAINT ck_ma_session_delegation_depth CHECK (delegation_depth >= 1 AND delegation_depth <= 8),
    CONSTRAINT ck_ma_session_delegation_booleans CHECK (
        (is_expected_plan_enabled >= 0 AND is_expected_plan_enabled <= 1)
        AND (is_target_waiting >= 0 AND is_target_waiting <= 1)
    ),
    CONSTRAINT ck_ma_session_delegation_approval CHECK (
        expected_approval_mode IS NULL
        OR (CASE expected_approval_mode
                WHEN 'default' THEN 7 WHEN 'auto' THEN 4 WHEN 'auto-edit' THEN 9 WHEN 'yolo' THEN 4
                ELSE -1 END = CHAR_LENGTH(expected_approval_mode))
    )
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin
  COMMENT='Durable cross-Workspace task delegation ledger and per-target-Session FIFO wait queue.';

CREATE INDEX idx_ma_session_delegation_scan
    ON ma_session_delegation (state, available_at, claim_until, gmt_create, id);

CREATE INDEX idx_ma_session_delegation_target_queue
    ON ma_session_delegation (tenant_id, target_session_id, state, gmt_create, id);
```

2. **`ma_turn` 增量列**：
   - `delegation_depth INT UNSIGNED NOT NULL DEFAULT 0`（`CHECK (delegation_depth >= 0 AND delegation_depth <= 8)`）：记录该 Turn 的委托跳数，在不修改 `ma_session.child_depth` 的前提下限制递归。
   - `is_delegated_approval_locked TINYINT UNSIGNED NOT NULL DEFAULT 0`（`CHECK (is_delegated_approval_locked >= 0 AND is_delegated_approval_locked <= 1)`）：标记该 Turn 的冻结 `approval_mode` 由委托收紧并锁定，禁止实时审批轮询提权，且允许 `approval_revision == 0` 下的合法收紧。
   - `source_session_id VARCHAR(64)` 与 `source_delegation_id VARCHAR(256)`：可空来源审计列，将委托 Turn 关联回源委托（仅用于审计与展示，绝不用于鉴权）。

3. **`ma_session` 增量来源列**：
   - `origin_session_id VARCHAR(64)` 与 `origin_workspace_id VARCHAR(128)`：仅在委托新建 Session B 时写入的可空审计/展示列（按 V5 继承 `ma_session` 的 `utf8mb4_bin` 排序规则）。这些列**绝不被** `WorkspaceAttachmentAuthorizer.inheritedExecutionActor`、`requireWorktreeAncestorsReady`、`requirePublicChildImmutable` 或 `SessionLifecycleCoordinator.cascadeChildScopes` 读取。

#### 锁顺序审计（零跨 Session 死锁）

委托管线中的每个 SQL 事务最多只锁**单个 Session 的行**，严格遵守仓库的 [锁清点清单](2026-11-12-managed-agent-lock-inventory.zh-CN.md)（`guards → Session root → head / turn / record`）：

| 步骤                                                | 持有锁                                                                                                      | 是否跨 Session 加锁？                                            |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| **Tx1（Harness A 提交意图）**                       | Session A journal head + `ma_session_record`（A）                                                           | 否（仅 A）                                                       |
| **Tx2（Relay 认领账本行）**                         | `ma_session_delegation` 行（A, delegationId）                                                               | 否（仅账本）                                                     |
| **Tx3a（在 B 新建 Session）**                       | Workspace B 行 → `ma_request_receipt` / `ma_session`（B）→ `ma_turn`（B）                                   | 否（仅 B；A 在 Tx3a 之前无锁读取）                               |
| **Tx3b（向 B 派发 follow-up Turn）**                | `ma_session`（B）`FOR UPDATE` → 检查活跃 Turn / 队列 → 插入 `ma_turn`（B）+ 更新 `ma_session_delegation` 行 | 否（B + 账本行；同时涉及时一律先锁 `ma_session` (B) 再锁账本行） |
| **Tx4（Relay 回写 attach / result / accept 到 A）** | 通过 `runChildOperation` 写 Session A journal（仅锁 A）                                                     | 否（仅 A；B 的终态输出在 Tx4 之前无锁读取）                      |
| **Tx5（精准取消 B 的 `targetTurnId`）**             | `ma_session`（B）`FOR UPDATE` → `ma_turn`（B, `targetTurnId`）                                              | 否（仅 B）                                                       |

由于没有任何 SQL 事务会同时锁定 Session A 与 Session B，即使并发发生 A → B 与 B → A 委托，也绝不会产生 InnoDB AB-BA 死锁。

### 4.3 授权、租户隔离、审批兼容性与防信息泄露

全部目标校验收敛在独立策略组件 `WorkspaceDelegationPolicy` 中（使 `ManagedAgentService` 与 `AgentSessionPolicies` 不突破类体积棘轮），并在**预检（preflight）**和**每次物理派发（创建及 follow-up 出队）**时均严格执行。

#### 操作主体与租户绑定

- `tenantId = parentSession.tenantId()`（绝不接受工具参数传入租户）。
- `actorId = COALESCE(parentSession.ownerActorKey(), parentSession.creatorActorKey())`（为空或缺失直接 fail-closed）。
- 仅在以下条件全部满足时允许跨 Workspace 委托：
  - 部署开关 `qwen.managed-agent.harness.cross-workspace-delegation-enabled`（在验证完成前默认 `false`，之后为 `true`）已开启；
  - 父 Session A 处于 `ACTIVE`、绑定 Workspace、未删除、未处于 Plan 模式（`is_plan_enabled == false`），且其 `tool_profile` 支持委托（非 `CONFINED_SHELL`、`EXTERNAL_FILES`、`READ`）；
  - 当前 Turn 的 `delegation_depth < maxDelegationDepth`（默认 `1`，可配 `1..8`）。

#### 目标校验与单抛点防存在性泄露

所有未授权、跨租户、不存在或 Workspace/Session 不匹配的目标检查，统一收口到单一拒绝辅助方法 `targetUnavailable()`（内部错误码 `delegation_target_unavailable`，面向模型的脱敏提示 `"The requested Workspace or Session target is unavailable or not authorized."`），防止无权调用者探测外部 Workspace 或 Session 是否存在：

1. **Workspace B 校验**：
   - 当 `create_sub_session` 省略 `workspace` 时，显式解析为 `parentSession.workspace().getWorkspaceId()`（同 Workspace 委托）；一旦显式传入 `workspace`，则在 `ma_workspace` 中按 `(tenantId, targetWorkspaceId)` 且 `workspace_kind = 'ROOT'` 精确查找，绝不回退至默认 Workspace 或 Workspace A。
   - 校验 `state == 'ACTIVE'`、`WorkspaceMigrationAdmission.requireOpenForAdmission`，且 `actorId` 在 B 上拥有 `WorkspaceAccess.OPERATOR` 或 `OWNER` 角色。
   - 按存储类型校验可执行性：`LOCAL` 需通过本地别名与已配置存储校验；`SSH_LOCAL` 需通过 `requireSshNodeAccess` 及 SSH 兼容 profile 校验；`EXTERNAL` 需通过 `ExternalPrivateWorkspaceGuard` 与 `externalExecutionAllowed`；`CSI` 常驻 files-only Workspace 仅在其自身 profile 可执行时运行（绝不提权至 Shell）。
   - 当 `targetMode == "create"` 时，校验解析出的 B `workspaceGeneration` 与确认时捕获的代次一致（若期间 B 被重新注册，以 `workspace_generation_changed` fail-closed 要求重新审批）。
2. **Follow-up 目标 Session B 校验（`targetMode == "follow_up"`）**：
   - 防自发校验：若 `requestedSessionId` 忽略大小写后等于 `parentSessionId`，明确以 `self_delegation_forbidden` 拒绝。
   - 严格在 `tenantId` 内按 `requestedSessionId` 查询 `ma_session`。
   - 校验 `ManagedWorkspaceRegistry.requireSessionVisibility(target, actorId)`（强制执行 `owner_only` 所有权边界）。
   - **Workspace/Session 一致性校验**：必须满足 `target.workspace() != null && targetWorkspaceId.equals(target.workspace().getWorkspaceId())`；失配一律走 `targetUnavailable()`（不回退、不泄露）。
   - **状态与不可变校验（禁止静默重建）**：
     - 若 `target.status()` 为 `DELETED` 或不可读 → `targetUnavailable()`。
     - 若 `target.status()` 为 `CLOSED`、`CLOSING`、`ARCHIVED`，或存在未决生命周期/配置操作 → 以 `target_session_not_active` 拒绝（绝不静默创建替代 Session）。
     - 若 `target.publicChildAgentsVersion() == 1 && target.parentSessionId() != null` → 以 `target_session_incompatible` 拒绝（保护旧版一次性 public child 的不可变语义）。
     - 校验 `target.workspace().getWorkspaceGeneration()` 与 B 当前代次一致，且 worktree（若有）处于 `READY`。

#### 审批模式兼容性矩阵

在预检与每次物理派发时，基于 A 与 B 的实时有效模式求值：

- 发起方模式 `callerMode = COALESCE(A.selected_approval_mode, A.approval_mode)`；若 `A.is_plan_enabled == true`，直接以 `plan_mode_delegation_forbidden` 拒绝跨 Workspace 委托。
- 目标方模式：
  - `targetMode == "create"`：`targetBaseMode = resolvedAgentPinForB.approvalMode()`（B 的注册默认策略），`targetPlan = false`。
  - `targetMode == "follow_up"`：`targetBaseMode = COALESCE(B.selected_approval_mode, B.approval_mode)`，`targetPlan = B.isPlanEnabled()`。
- 兼容性函数 `delegatedApprovalMode(callerMode, targetBaseMode)`（与 `packages/serve/src/create-sub-session.ts` 精确一致）：

| 发起方 A \ 目标方 B | `default` | `auto-edit` | `auto`   | `yolo`        |
| ------------------- | --------- | ----------- | -------- | ------------- |
| **`default`**       | `default` | `default`\* | **拒绝** | `default`\*   |
| **`auto-edit`**     | `default` | `auto-edit` | **拒绝** | `auto-edit`\* |
| **`auto`**          | `default` | **拒绝**    | `auto`   | `auto`\*      |
| **`yolo`**          | `default` | `auto-edit` | `auto`   | `yolo`        |

- **拒绝**项以 `approval_mode_incompatible` fail-closed。
- 带 `*` 单元格将委托执行收紧至低于 B 的基准模式，绝不提权：
  - **新建场景**：Session B 以 `approval_mode = effectiveMode` 准入。
  - **跟进场景**：**不修改** Session B 的 `ma_session` 审批列；仅在委托 `ma_turn` 行冻结 `approval_mode = effectiveMode`、`is_plan_enabled = targetPlan` 与 `is_delegated_approval_locked = 1`。
- **权限规则与模式漂移复验**：
  - 预检与派发时均对 A 的 `permission_rules_json` 中匹配 `create_sub_session` 或 `targetWorkspaceId` 的 `deny` 规则求值。
  - 若 A 的 `approvalGrant` 为 `"yolo"` 或 `"auto"`，派发时重新确认 A 仍处于 `"yolo"`（对 `"auto"` 授权则需仍处于 `"auto"` 或 `"yolo"`）且未开启 Plan 模式；若 A 在派发前已切至更严模式（如 `default`），以 `approval_mode_changed` 拒绝并要求重新确认。

### 4.4 控制面执行、目标排队与 Relay 状态机

所有新增控制面代码拆入独立且符合类体积棘轮的类：

- `WorkspaceDelegationPolicy`（授权、防泄露、审批兼容性矩阵）
- `SessionDelegationService`（preflight 逻辑、B 中幂等建会话、B 中幂等直投/入队 follow-up、精准取消 Turn）
- `JdbcSessionDelegationStore`（账本与 FIFO 队列 SQL）
- `SessionDelegationRelay`（定时扫描器与单边事务状态机）

#### Relay 状态机（`SessionDelegationRelay`）

在独立有界线程池上运行（结构对标 `ChildResultRelay`），扫描 `ma_session_record`（`domain = 'child_run' AND task_kind = 'session_delegation'`）并关联 `ma_session_delegation`：

1. **`creating`（用于 `targetMode == "create"`）**：
   - 检查 A 侧状态（若已 `stopRequested` 或 A 不再 `ACTIVE`，直接结算 `cancelled`/`orphaned`，不在 B 建会话）。
   - 执行 `WorkspaceDelegationPolicy` 校验 A 与 Workspace B。
   - 调用 `SessionDelegationService.createDelegatedSession(...)`，复用 `ManagedAgentService` 的标准 Workspace 会话创建流程（解析 B 的 `ResolvedBinding`、B 的 `defaultSkillPins` 与 `platformPins`、B 的 `AgentPin`，以及打开时挂载 B 的 `ManagedInstructionStore` 指令）：
     - `actorId = actorOf(A)`
     - `idempotencyKey = creationKey`（通过 `SESSION_CREATE_ACTOR` 收据保证丢 ACK 与重启下的恰好一次创建）
     - `requestedApprovalMode = effectiveMode`
     - 首个 Turn 输入为委托 prompt，写入 `delegation_depth = parentDepth + 1`、`source_session_id = A`、`source_delegation_id = delegationId`
     - `origin_session_id = A`、`origin_workspace_id = A.workspaceId`
     - `parent_session_id = NULL`、`public_child_agents_version = 0`（使 B 成为 Workspace B 中独立、可跟进的 `ACTIVE` Session）。
   - 将 `(target_session_id, target_turn_id, target_prompt_id)` 写入 `ma_session_delegation`，推进至 `binding` 并派发 B 的 Turn。
   - 若命中确定性策略拒绝（`delegation_target_unavailable`、`approval_mode_incompatible`、`workspace_generation_changed` 等），向 A 提交 `fail(stopReason="target_refused", started=false)` 并将账本归类为 `done`。

2. **`queued`（用于 `targetMode == "follow_up"`）**：
   - 初始准入执行 `WorkspaceDelegationPolicy` 并以 `queued` 状态插入 `ma_session_delegation`（`target_session_id = requestedSessionId`）。
   - 立即向 A 提交 `dispatch_started`（携带已解析的 `targetSessionId` 且 `targetTurnId = null`，保持 `run.state = "admitted"` / 任务状态 `pending`），使宿主与模型在排队期间即可看到 `taskId`、`targetWorkspaceId` 与 `targetSessionId`。
   - 出队判定（每次扫描或 `targetSessionId` Turn 结算唤醒时）：
     - 确认当前行位于 `idx_ma_session_delegation_target_queue` 中 `(tenantId, targetSessionId, state = 'queued')` 的队首。
     - 在 Tx3b 中以 `FOR UPDATE SKIP LOCKED` 锁定 `ma_session`（B）：
       - 若 B 存在活跃 Turn（`ACCEPTED`/`RUNNING`/`CANCELLING`）或待处理 `ma_user_message`（`queued`/`claimed`），按心跳间隔（`HEARTBEAT_MS = 2s..5s`）延后，**不消耗**失败重试预算。
       - 若 B 存在未决生命周期/配置操作或处于 `RECOVERY_BLOCKED`，按策略拒绝或延后。
       - **在锁定 B 的事务内重跑 `WorkspaceDelegationPolicy`**（重验 actor 对 B 的 `OPERATOR` 权限、B `ACTIVE`、Session B `ACTIVE` 且归属 B、以及实时审批兼容性）。
       - 若拒绝：将 `ma_session_delegation` 置终态失败并向 A 提交 `fail(stopReason="target_refused", started=false)`，绝不阻塞 B 队列后续项或用户输入。
       - 若通过：按幂等键 `creationKey` 插入 `ma_turn`（B），冻结 `approval_mode = effectiveMode`、`is_plan_enabled = targetPlan`、`is_delegated_approval_locked = (effectiveMode != targetBaseMode ? 1 : 0)`、`delegation_depth = parentDepth + 1`、`source_session_id = A`、`source_delegation_id = delegationId`。
       - 将 `(target_turn_id, target_prompt_id)` 写入 `ma_session_delegation`，推进至 `binding` 并派发 B 的 Turn。
   - **与 `UserMessageDispatcher` 的协同**：`AgentSessionCommands.insertTurnCommand` 在 B 空闲时继续受理用户输入；由于用户提交与委托出队均先锁 `ma_session (B)`，任意时刻最多仅有一个 Turn 进入 `ACCEPTED`。

3. **`binding`**：
   - 通过 `runChildOperation` 向 A 提交 `attach_turn(targetSessionId, targetTurnId)`（按 `delegationId` 幂等可重放），在 A 的 Task 视图中暴露真实 `targetTurnId` 并写入 Task `state_changed` 事件。
   - 推进至 `watching`。

4. **`watching`**：
   - **仅监控** `(tenantId, targetSessionId, targetTurnId)` 对应的 `ma_turn`（绝不读取 `latestTurn`）。
   - **待处理 Action 感知**：
     - 当 `targetTurn.errorCode == HARNESS_ACTION_PARKED`（等待 B 上的待处理 Action）且 `is_target_waiting == 0` 时：向 A 提交 `waiting_state(waiting=true)`（任务状态 `running → waiting`），并按 `HEARTBEAT_MS` 继续轮询且**不消耗**重试预算。
     - 解除停泊恢复 `RUNNING` 后，清除 `waiting_state(waiting=false)`（任务恢复 `running`）。
   - **Turn 终态处理**：
     - `COMPLETED`：仅读取 `targetTurnId` 的 assistant 输出文本；校验 `MAX_INLINE_RESOURCE_BYTES`（超限则提交 `fail(stopReason="quota_exceeded", reason="byte_limit", started=true)`）。构造终态回执 JSON `{ targetWorkspaceId, targetSessionId, targetTurnId, status, completedAt }`，向 A 提交 `commit_result` + `accept`（`sent` 模式同事务打包 `<task-notification>` 输入与 wake；`first-turn` 模式仅提交 acceptance 不触发 wake），推进至 `delivering`。
     - `FAILED` 或 `CANCELLED`：若 A 已记录 `stopRequested` 且取消对该 `targetTurnId` 生效，则结算 `cancelled(stopReason="stop_requested", started=true)`；否则结算 `failed(stopReason="target_failed", started=true)`，归类 `done`。**绝不关闭 Session B。**

5. **`delivering`**：
   - 向 A 发送 `mark_accepted`（将 `child_run` 投递线推进至 `accepted`），随后将 `ma_session_delegation` 归类为 `done`。**绝不调用 `closeFinishedChild`。**
   - 若父 Session A 在接受前已离开 `ACTIVE`（`CLOSING`/`CLOSED`/`DELETED`），归类为 `orphaned`，既不复活 A 也不关闭 B。

### 4.5 取消、父会话关闭与幂等性保障

#### 精准停止（`stopDelegation`）

只要 A 的 `child_run` 记录带有 `stopRequested == true`（来源于 `TaskCancelCoordinator`、`cancelSourcePrompt` 或 `SessionLifecycleCoordinator`），由 `SessionDelegationRelay` 统一执行：

1. **尚未生成 `targetTurnId`（`creating` 或 `queued`）**：
   - 原子锁定并将 `ma_session_delegation` 行移出 `creating`/`queued`（若并发出队已生成 Turn，则重载并进入步骤 2）。
   - 在 A 提交 `close_scope(started=false)` 并归类 `done`。Session B 完全不受触碰。
2. **已生成 `targetTurnId`（`binding` 或 `watching`）**：
   - 读取 `(tenantId, targetSessionId, targetTurnId)` 的 `ma_turn`。
   - 若为 `ACCEPTED` 或 `RUNNING`：调用 `SessionDelegationService.cancelDelegatedTurn(tenantId, parentSessionId, delegationId, targetSessionId, targetTurnId)`，使用确定性幂等键 `delegation-stop:<sha256(parentSessionId, delegationId, targetTurnId)>`，复用 `AgentSessionCommands.insertCancelCommand` 与 `HarnessCoordinator.cancel`，随后按心跳等待该 Turn 进入终态。
   - 若为 `CANCELLING`：按心跳等待，不重复下发。
   - 若已 `COMPLETED`：自然完成赢得竞态 —— 正常回传结果（若 A 正在关闭则标记 `orphaned`），不触碰 B。
   - 若已 `CANCELLED`（或 `turn.cancel.requested` 生效后 `FAILED`）：在 A 提交 `close_scope(started=true)` 并归类 `done`。
   - **铁律**：全过程绝不调用 `admitChildClose`，也绝不触碰 B 中的其他 Turn 或排队消息。

#### 父 Session 关闭级联（`SessionLifecycleCoordinator`）

`cascadeChildScopes` 按 `task_kind` 分流活跃子范围：

- `child_agent` / `workflow`：保持既有级联逻辑（取消子 Turn 并发起子会话 `CLOSE_SESSION`）。
- `session_delegation`：在 A 的 journal 记录 `stopRequested`，对仍排队/活跃的 `targetTurnId` 执行 `stopDelegation`（确保父关闭可迅速收敛而无需等待 30 分钟 Turn 超时），且**绝不对目标 Session B 发起 `CLOSE_SESSION`**。

#### 模糊 ACK、重试与断连重连

- **模型工具重放 / Harness A 重启**：`delegationId = childRunIdFor(promptId, callId)` 通过 `uk_managed_session_command` 去重 journal 提交。前台 `first-turn` 在轮询前持久化 `commitAwaitAgent`；Harness A 重启或重连后，`resumeAgentWaitRuns` 重新挂载到同一个 `delegationId` 读取已提交的 `child_acceptance`，绝不重发委托。
- **B 创建会话或提交 Turn 的模糊 ACK**：`creation_key`（`uk_ma_session_delegation_creation_key` + `SESSION_CREATE_ACTOR` / `SESSION_COMMAND` 收据）保证在 HTTP/DB 响应丢失后重试必命中原始 `(targetSessionId, targetTurnId)`，绝不创建第二个 Session 或重复 Turn。
- **结果回传 A 的模糊 ACK**：`child_acceptance` 以 `delegationId` 为键并校验 `contentDigest`；重放 `accept` 直接返回已提交版本，绝不写入第二条通知输入或触发第二次 wake Turn。

### 4.6 Hosted Harness 协议、工具面与审批流程

#### 能力协商

- 在 `packages/serve/src/hosted-harness-contract.ts` 新增能力 token `'cross-workspace-delegation/1'`，并在 Java 侧对应新增 `HarnessFeature.CROSS_WORKSPACE_DELEGATION`（`HarnessFeature.java`、`QwenHostedHarnessConnector`、`HarnessPoolConnector`、`HostedHarnessClient`）。
- 依赖 `approval-selection/1`、`public-child-agents/1` 与 lifecycle v2。
- 控制面在 Turn/Session 准入时传递 `crossWorkspaceDelegationEnabled: boolean`（以及当前 Turn 的 `delegationDepth` 与 `delegationApprovalPinned`）；缺少该 token 的旧版 Harness 不会收到带 `delegationApprovalPinned: true` 的委托 Turn，也不会向模型声明 `create_sub_session`。

#### 内部预检端点（`ManagedSessionStoreController`）

新增 writer 认证端点：
`POST /internal/managed-session-store/v1/sessions/{sessionId}/delegation:preflight`

- 请求：`{ workspaceId, writerId, writerGeneration, targetWorkspaceId, targetSessionId?, completion }`
- 通过 `authorizeOrdinaryReadOnly` 校验会话 writer，读取 A 的 `actorId` 与实时审批状态，执行 `WorkspaceDelegationPolicy.preflight(...)`，返回：
  - `{ authorized: true, targetWorkspaceId, workspaceGeneration, sameWorkspace, targetMode, targetSessionId?, effectiveApprovalMode, requiresUserApproval, callerApprovalMode, callerApprovalRevision }`
  - 或统一 fail-closed 错误（`404`/`409`，不泄露存在性的 `delegation_target_unavailable`，或 `approval_mode_incompatible`、`plan_mode_delegation_forbidden`、`self_delegation_forbidden`、`target_session_not_active`、`depth_limit`）。

#### Hosted 工具执行（`packages/serve/src/hosted-workspace-tool-turn.ts`）

1. **工具声明（`create_sub_session`）**：
   - 仅当 `crossWorkspaceDelegationEnabled && delegationDepth < maxDelegationDepth && !planning` 时声明。
   - 参数：`prompt`（必填，有长度上限）、`workspace?`（稳定 Workspace ID）、`sessionId?`（UUID）、`completion?: "first-turn" | "sent"`（默认 `"first-turn"`）、`name?`（禁止与 `sessionId` 共用）。
2. **执行前预检与 A 侧一次性 D6 Pending Action**：
   - 提交任何意图前先调用 `delegation:preflight`。
   - 预检拒绝时直接提交模型可修正的错误 `tool_result`，不落盘任何 `child_run` 记录。
   - 当 `!sameWorkspace && requiresUserApproval`（A 处于 `default` 或 `auto-edit`，或命中匹配 `create_sub_session`/`targetWorkspaceId` 的显式 `ask` 规则）时：
     - 通过 Session A 的标准 D6 Pending Action 机制停泊（`kind: "permission"`，展示 `targetWorkspaceId`、可选 `targetSessionId` 与 prompt 预览；`options` **仅提供一次性 `allow` 与 `deny`**，绝不提供永久 always-allow；绑定当前 `approvalRevision` 与 `workspaceGeneration`）。
     - 若被拒绝或过期，提交拒绝 `tool_result`，绝不开立 `child_run` 记录。
3. **提交意图与执行**：
   - 将委托启动信封发布至 A 的资源库，并通过 `HostedChildAgentSession` 提交 `child_run(kind: "session_delegation", completion: "tool" | "sent")`。
   - **挂载独立性**：当 `!sameWorkspace` 时，B 在 B 独立的 Runtime 挂载中执行，因此跨 Workspace `first-turn` **不受**同 Workspace `HOSTED_CHILD_MOUNT_REFUSALS` 冲突拦截（仍遵循 `commitAwaitAgent` 规范避免与阻塞型工具混批）。
   - **`sent` 模式**：立即返回结构化 `tool_result`，包含 `taskId`、`targetWorkspaceId` 及（follow-up 时已知的）`targetSessionId`；待 Relay 后续提交 `child_acceptance` + 通知输入 + wake 后，A 收到包含 `<task-id>`、`<workspace-id>`、`<session-id>`、`<turn-id>`、`<status>` 与 `<result>` 的 `<task-notification>`。
   - **`first-turn` 模式**：提交 `commitAwaitAgent`，轮询直至 `child_acceptance` 或终态失败/取消落盘，将本 Turn 结果连同 `taskId`、`targetWorkspaceId`、`targetSessionId`、`targetTurnId` 返回给原始工具调用，并在消费 Turn 结算后标记 `consumed`。
4. **目标 Harness B 审批锁强制执行（`hosted-approval-selection.ts`）**：
   - 为 `HostedApprovalSelection` 增加可选字段 `delegationApprovalPinned?: true`。
   - 在 `hostedTurnApproval` 中，仅当 `selection.delegationApprovalPinned === true` 且 `modeRank(selection.mode) <= modeRank(initial.mode)`（严格收紧）时，允许 `selection.revision === 0 && selection.mode !== initial.mode`。
   - 在 `createHostedLiveApprovalReader` 中，当 `delegationApprovalPinned === true` 时，即使 Session B 的实时 `selected_approval_mode` 更高（如 `yolo`），也绝不将该 Turn 的活动模式拉高至超过 `admission.mode`。

### 4.7 Public、Web Shell 与 ACP API 契约

所有 API 变更保持 OpenAPI（`managed-agent-public-api.openapi.json`）、`ApiModels.java`、`SurfaceRegistry`、`capability-parity` 夹具及生成的 Web Shell 类型完全同步：

1. **`TaskKind` 枚举**：新增 `"session_delegation"`。
2. **`PublicTask` / `WebShellTask` 增量可选字段**（通过 OpenAPI `allOf`/`if`/`then` 约束**仅在 `kind == "session_delegation"` 时允许**，`child_session_id` 继续仅限 `child_agent`/`workflow`）：
   - `target_workspace_id` / `targetWorkspaceId`（`string`）
   - `target_session_id` / `targetSessionId`（`string`，`format: uuid`）
   - `target_turn_id` / `targetTurnId`（`string`，真实 `ma_turn` 落盘后出现）
   - **任务读取时的按调用者可见性门控**：在 `ManagedTaskService` 中，仅当当前读取者对目标 Workspace 具备读权限（且对 `target_session_id` 通过 `requireSessionVisibility`）时，才填充 `target_workspace_id`、`target_session_id` 与 `target_turn_id`。能读 A 但无权读 B 的调用者仍可见任务的 `id`、`kind` 与 `state`，但不会获知未授权目标的标识。
3. **`SessionCapabilities`**：新增可选布尔字段 `cross_workspace_delegation`（Public）/ `crossWorkspaceDelegation`（Web Shell），默认 `false`，当该 Session 及当前部署/Harness 支持跨 Workspace 委托时为 `true`。
4. **ACP / REST / Web Shell 对齐**：
   - 委托新建的 Session B 为标准 `PUBLIC` Workspace Session，宿主拿到 `(targetSessionId, targetTurnId)` 后即可直接复用现有 REST、Web Shell 与 ACP 的 Session 查询、Turn 详情、Timeline、Transcript、事件回放及 Action 路由。
   - `ManagedActionService.listPublic` / `listWebShell` 的 `includeChildren=true` 保持仅聚合与 A 同 Workspace 的 `parent_session_id` 子会话；Workspace B 的待处理 Action 严格停留在 Session B 上。

## 约束与风险

- **类体积棘轮（`ClassSizeRatchetTest`）**：`JdbcManagedExtensionRecordStore`（2124/2125 行）、`JdbcChildResultRelayStore`（808/826）、`AgentSessionAdmissions`（570/576）、`AgentSessionPolicies`（763/763）与 `ManagedAgentStore`（887/889）均已接近或触顶。全部新增持久化与编排逻辑必须放入独立新类（`ManagedDelegationRecords`、`WorkspaceDelegationPolicy`、`SessionDelegationService`、`SessionDelegationRelay`、`JdbcSessionDelegationStore`），对已有锁定类的任何微小接入点都必须同步抽出等量或更大的辅助逻辑，确保棘轮上限绝不抬高。
- **不带 `compat_` 标记的 V17 迁移**：一旦应用，旧版服务端二进制会在启动时拒绝 V17 数据库；回滚需恢复升级前备份。必须遵循 server-first 升级顺序，待服务端完成部署后再启用宣告 `cross-workspace-delegation/1` 的 Harness。
- **目标队列饿死与用户优先级**：当忙碌的 Session B 同时存在排队委托（`ma_session_delegation`）与排队用户消息（`ma_user_message`）时，保持用户消息优先（或跨双队列按时间戳公平调度），且被拒绝的委托立即转终态，不阻塞 B 队列后续项。
- **B 停泊在待处理 Action 时的长耗时 `first-turn` 等待**：若 `first-turn` 委托在 B 上等待人工审批，可能触及 A 的 Harness Turn 截止时间（`qwen.managed-agent.harness.turn-deadline`）。A 侧任务会即时投影为 `waiting`，若 A 超时或被取消，`stopDelegation` 仅干净取消该 `targetTurnId`；针对长耗时或需人工交互的 B 任务，工具说明中明确推荐使用 `completion: "sent"`。
- **异构存储类型（`EXTERNAL` / `SSH_LOCAL` / `LOCAL`）跨 Workspace 委托**：由于 Session B 绑定自身独立的 Runtime Broker 槽位，支持不同存储类型 Workspace 之间的委托；若目标存储类型在当前部署被禁用，将在 B 准入校验阶段干净 fail-closed。

## 分片实施计划

按仓库 **server-first** 惯例拆为 4 个独立可验证的增量切片：

| 切片                                                 | 交付范围                                                                                                                                                                                                                                                                                                    | 退出门禁                                                                                                                                                                                                |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Slice 0（本文档）**                                | 双语设计文档（`docs/design/2026-12-29-managed-cross-workspace-delegation.{md,zh-CN.md}`）。                                                                                                                                                                                                                 | 维护者评审确认授权边界、工具形态与 V17 Schema。                                                                                                                                                         |
| **Slice 1 — 契约、记录体与 Schema（开关关闭）**      | TS（`packages/core`）与 Java（`ManagedDelegationRecords`）双语言 `kind: "session_delegation"` 及共享夹具；`child_acceptance` 引用放宽；`V17__managed_cross_workspace_delegation.sql`；`PublicTask`/`WebShellTask` OpenAPI 与 Web Shell 生成类型；`WorkspaceDelegationPolicy`。功能开关默认 `false`。        | TS + Java 夹具 100% 对齐；`ManagedAgentApiContractTest`、`SurfaceRegistryGateTest`、`ModuleArchitectureTest`、`ClassSizeRatchetTest`、双 Checkstyle、SpotBugs 与 V17 迁移测试全绿；既有路径零行为变化。 |
| **Slice 2 — 控制面与 Relay 引擎**                    | `delegation:preflight` 内部端点；`SessionDelegationService`（复用标准 Workspace 创建流程建 B + follow-up 空闲直投/FIFO 排队 + 精准取消）；`JdbcSessionDelegationStore`；`SessionDelegationRelay`（含 `waiting` 投影）；`SessionLifecycleCoordinator` 委托级联；`ma_turn` 审批锁与 `delegation_depth` 贯通。 | H2 单元测试 + **MySQL 8.4 集成测试**（高并发幂等、A→B 与 B→A 并发零死锁、出队前权限撤销拦截、防存在性泄露、精准取消不伤 B 无关 Turn、按 Turn 降级审批不污染 B Session 策略）。                          |
| **Slice 3 — Hosted Harness 与全链路 E2E / 故障门禁** | `cross-workspace-delegation/1` 能力协商；Hosted `create_sub_session` 工具、preflight、A 侧一次性 D6 审批、B 侧 `delegationApprovalPinned` 强校验、`first-turn` & `sent` 全链路流转；为合格部署默认开启开关。                                                                                                | `HostedPublicWorkspaceIT` 覆盖全部 5 条验收标准 + `HostedSessionRelayFaultGatesIT` 故障注入门禁（模糊 ACK 重试、执行中 Java/Harness 崩溃与重连）+ 既有同 Workspace `agent` 测试全绿。                   |

## 验证计划

1. **双语言契约一致性**：
   - 在 `packages/core/src/managed-runtime/contracts/` 维护共享 JSON 夹具，由 TypeScript（`vitest`）与 Java（`ManagedChildRunRecordContractTest`、`ManagedChildAcceptanceRecordContractTest`、`ManagedExtensionProjectionContractTest`）完全一致地回放，覆盖所有非法结构、非法状态迁移、固定字段篡改及 `child_acceptance` 跨记录校验。
2. **授权、审批与防泄露矩阵（Java 单元 + MySQL 8.4 IT）**：
   - 无权限主体（`NONE`/`READER`）、跨租户 Workspace/Session、不存在的 Workspace/Session、失配的 `(workspaceId, sessionId)`、`owner_only` 越权：全部产出完全一致的不泄露存在性拒绝响应，且绝不回退到 A。
   - 已关闭/已归档/已删除/旧版一次性 public child 目标的 follow-up：拒绝且不创建替代 Session。
   - 完整 `4 × 4` 审批兼容矩阵 + Plan 模式拒绝 + preflight 与出队之间的权限/模式漂移复验；验证降级 follow-up Turn 完成后 Session B 的 `selected_approval_mode` 保持不变。
   - MySQL 8.4 上并发执行 A → B 与 B → A：零死锁，且 `delegation_depth` 正确截断递归。
3. **实进程端到端验证（`HostedPublicWorkspaceIT`）**：
   - **AC1**：注册具有不同指令（`QWEN.md`）、Skills 与文件的 Workspace A 和 Workspace B；从 A 按 `workspaceId` 委托到 B，验证 B 在 B 授权的目录、指令、Skills、工具与策略下执行，同时 A 的绑定不变；验证无目标的原有 `agent` 行为完全保持（含完成后自动关闭及新 Turn 返回 409）。
   - **AC2**：端到端验证 `first-turn`（仅返回本次委托启动 Turn 的输出）与 `sent`（受理即返回持久任务引用，A 继续执行，终态异步回传通知）；验证暴露 `taskId`、`targetWorkspaceId`、`targetSessionId`、`targetTurnId` 且可直接打开 B 的 transcript。
   - **AC3**：按 `sessionId` 跟进（a）委托创建的 B Session（保留多轮上下文）与（b）独立创建的 B Session（保留其 `owner_actor_key`、`creator_actor_key`、`parent_session_id` 与 title）；验证缺失或已关闭的 `sessionId` 被拒绝且不静默创建替代 Session。
   - **AC4**：验证 B 侧工具审批 / `ask_user_question` 产生的 pending Action 严格绑定在 Session B（非 A），A 的 Task 显示 `waiting`，在 B 上完成响应后委托顺利收敛，且未授权/失配/不兼容派发均 fail-closed。
   - **AC5**：在 B 运行无关 Turn 期间取消一条排队中的委托，以及在 B 有后续无关工作时取消一条执行中的委托 Turn；验证 B 中无关工作完整完成且 B 保持 `ACTIVE`。
4. **故障注入门禁（`-Pfault-gates`，仅经由外部边界注入故障）**：
   - 在 `createDelegatedSession` 提交后以及 follow-up `ma_turn` 插入后丢弃 ACK / 重启 Java → 重试回放原始 ID，零重复 Turn。
   - 在 `first-turn` 与 `sent` 执行中途强杀/重启 Harness A 与 Harness B → 重连后自动续等/续监，结果恰好投递一次。
   - 在 `child_acceptance` 提交后丢弃 ACK → Relay 幂等重放，零重复通知或二次唤醒。

## 验收标准

本设计满足 [#22906](https://github.com/QwenLM/qwen-code/issues/22906) 的全部五项验收标准：

1. 注册带有不同指令、Skills 与文件的 Workspace A 与 B：从 A 按稳定 `workspaceId` 委托到 B 时，在 B 授权的 Runtime、目录、工具与策略下执行，A 的绑定保持不变；未指定目标时现有 `agent` 行为原样保留。
2. 完整支持 `first-turn` 与 `sent` 两种完成模式：`first-turn` 返回本次 prompt 启动 Turn 的结果；`sent` 受理即返回持久任务引用、允许 A 继续并异步投递终态结果；暴露 `taskId`、`targetWorkspaceId`、`targetSessionId` 与 `targetTurnId` 以便宿主关联进度并打开目标 transcript。
3. 支持按 `sessionId` 保持 B 上下文持续跟进，同时覆盖委托创建的 Session 与 B 中兼容的独立创建 Session，完整保留其所有权与血缘，且绝不静默创建替代 Session。
4. 每次派发均校验目标访问权限与审批策略兼容性；未授权、跨租户、不可用或 Workspace/Session 失配的目标均 fail-closed 拒绝，不回退到 A 且不泄露不可达资源；待处理 Action 始终绑定于归属 Session。
5. 取消委托不影响 B 中的无关工作（且绝不关闭 Session B）；模糊确认后的重试与执行期间的断连重连均不会启动重复 Turn，也不会重复投递结果。

## 未决问题与后续演进

Slices 1–3 已无阻塞性未决问题。本设计范围之外的后续演进方向：

- **Web Shell `/send` 与侧边栏只读审批抽屉**：独立 UI 后续切片可直接基于 `PublicTask`/`WebShellTask` 暴露的 `targetSessionId` 与 `waiting` 状态，提供人工跨 Workspace 发送与点击跳转审批面板。
- **跨 daemon / 关联 daemon 委托**：保持独立演进（#20137、#21471）。
- **原生 `@agent` Workspace 绑定**：保持独立演进（#17419），后续可叠建于本会话委托原语之上。

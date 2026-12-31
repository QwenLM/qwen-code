# 外部工具 Profile 上发布版 Agent 会话的审批模式切换

[English](2026-12-22-managed-external-definition-approval-selection.md) | [简体中文](2026-12-22-managed-external-definition-approval-selection.zh-CN.md)

## 状态与目标

针对 [#21857](https://github.com/QwenLM/qwen-code/issues/21857) 的设计与实现，将[已保存 AgentDefinition 审批切换](2026-10-17-managed-definition-approval-selection.zh-CN.md)与[回合中审批变更](2026-10-20-managed-live-approval.zh-CN.md)能力扩展至运行在外部工具 profile 上的发布版 `AgentDefinition` 会话。

允许具备权限的会话所有者，在已绑定发布版 `AgentDefinition` 且实际工具 profile 为 `hosted-workspace-external-files/1` 或 `hosted-workspace-external-shell/1` 的顶层 Workspace 会话中切换生效的审批模式。复用现有的 `POST /api/agent/web-shell/v1/session-approval/query` 与 `POST /api/agent/web-shell/v1/session-approval/change` 接口（以及复用同一服务方法的 ACP 配置项），同时保持发布版 `AgentDefinition` 绑定身份（`agentId`、`agentRevision`、`agentDefinitionDigest`）和创建时的初始审批策略不可变。

## 现状与根因

已登记的外部 Workspace 上已经支持创建绑定已保存 `AgentDefinition` 的顶层会话（#18416），内置 `qwen-code` 在外部 profile 上也已支持审批模式切换。但当发布版 `AgentDefinition` 与 `hosted-workspace-external-files/1` 或 `hosted-workspace-external-shell/1` 组合时，会在以下四个层次被阻断：

1. **契约准入**：`WorkspaceToolProfiles.supportsApprovalSelection(SessionRecord)` 将外部 profile 限制为无 `agentDefinitionDigest` 的内置 `qwen-code`，导致 `AgentSessionPolicies.changeSessionApproval` 返回 `409 unsupported_feature`，且 `ManagedAgentService.webShellSessions` 将 `approvalModeChange` 声明为 `false`。
2. **Turn 快照投影与读取**：`AgentTurnProjectionGuard.SESSION_GUARD` 与 `AgentSessionQueries.findTurnApprovalSelection` 对外部 profile 重复了仅限内置 Agent 的判断，导致绑定定义的外部会话在写入 `ma_turn` 时将审批字段投影为 `NULL`，并在查询时忽略快照。
3. **读路径子会话一致性**：`ManagedAgentService.webShellSessions` 未将外部审批候选会话纳入批量的 `findChildLineages` 查询，也未在 `approvalModeChange` 中排除外部子会话，而写路径的 `ExternalWorkspaceSessionPolicies.refusesApprovalSelection` 会拒绝子会话。
4. **Hosted Harness prompt 准入**：`packages/cli/src/serve/hosted-harness-session/turn.ts` 中的 `registerHostedPromptRoute` 在存在 `session.agentDefinition` 时，允许列表未包含 `hosted-workspace-external-files/1` 和 `hosted-workspace-external-shell/1`，导致携带 `approvalSelection` 的请求返回 `400 invalid_hosted_approval_selection`。

## 范围边界与设计决策

| 领域                 | 决策                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 合资格会话           | 绑定 Workspace、具备有效 Agent 身份（`WorkspaceToolProfiles.hasAgentIdentity`）、顶层（`parent_session_id IS NULL`、`public_child_agents_version = 0`）且实际工具 profile 为 `hosted-workspace-external-files/1` 或 `hosted-workspace-external-shell/1`，同时外部 Workspace 登记仍允许该 profile 的会话。                                                                                                                                                                                                                                                                                                                                       |
| 实际工具 profile     | 仅以会话持久化的 `tool_profile` 为准。外部 Workspace 上运行普通 `hosted-workspace-shell/*` profile 的会话继续沿用原有普通 Shell 审批行为。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Profile 专属模式限制 | 通过 `WorkspaceToolProfiles.selectableApprovalModes` 与 `sessionApprovalModes` 完整保留。最初 `hosted-workspace-external-shell/1` 仅允许 `default` 与 `auto-edit`（即使声明了 `auto-approval/1`，请求 `yolo` 或 `auto` 仍返回 `400 unsupported_approval_mode` 及 `availableApprovalModes: ["default", "auto-edit"]`）；后续的[外部 Shell 审批模式](2026-12-31-managed-external-shell-approval-modes.zh-CN.md)设计改为由 `external-shell-approval-selection/1` Harness 能力门控，缺少该能力时降级回 `default`/`auto-edit`。`hosted-workspace-external-files/1` 允许 `default`、`auto-edit`、`yolo`，在启用 `auto-approval/1` 时额外允许 `auto`。 |
| 不可变性             | 发布版 `AgentDefinition`（`agent_id`、`agent_revision`、`agent_definition_digest`）、`ma_session.approval_mode`（`initialApprovalMode`）、`session-options/query` 及创建期校验均保持不可变。创建选项对绑定定义仍仅暴露 `[compiledApprovalMode]`。                                                                                                                                                                                                                                                                                                                                                                                               |
| Plan 模式            | 在两种外部 profile 上继续保持不可用（`SessionPlanMode` 仅允许 `hosted-workspace-files/1` 与 `isPublicShell`；Harness `/prompt` 同样拒绝外部 profile 上的 `planMode: true`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Harness 能力协商     | 复用现有的 `approval-selection/1` 与 `agent-definition-approval-selection/1`（以及 `ManagedAgentService`、`AgentSessionPolicies`、`QwenHostedHarnessConnector`、`HarnessPoolConnector` 已强制校验的 `live-approval-selection/1`、`auto-approval/1`、`permission-rules/1`）。无需数据库迁移。部分已被后续设计取代：[外部 Shell 审批模式](2026-12-31-managed-external-shell-approval-modes.zh-CN.md) 新增 `external-shell-approval-selection/1` 能力标记，使外部前台 Shell 可在创建时选用 `yolo`、在已有会话中选用 `auto`/`yolo`，并在旧版 Harness 上降级回询问式模式。                                                                           |
| 纵深防御             | 在 `JournalLifecycleAuthorization.approvalSelection` 中增加 `WorkspaceToolProfiles.admitsExternalApprovalMode` 校验。最初还会在 Hosted Harness 的 prompt 准入与实时审批轮询路径上拒绝 `hosted-workspace-external-shell/1` 的非询问模式（`mode !== 'default' && mode !== 'auto-edit'`）；后续的[外部 Shell 审批模式](2026-12-31-managed-external-shell-approval-modes.zh-CN.md)设计用 `external-shell-approval-selection/1` 能力门控取代了该一刀切拒绝。                                                                                                                                                                                         |
| 保留现有约束         | 保留会话所有者校验（`owner_actor_key` 及创建者回退）、Workspace OPERATOR/OWNER 权限、子会话限制、外部登记有效性检查、幂等回执、乐观锁版本检查（`expectedRevision`）、运行中/空闲屏障、恢复屏障，以及修订号为 0 时协议层省略字段的行为。                                                                                                                                                                                                                                                                                                                                                                                                         |

## 详细设计

### 1. 控制面、契约与持久化（`packages/managed-agent-server`）

- **`WorkspaceToolProfiles.supportsApprovalSelection(SessionRecord)`**：移除 `isExternal(session.toolProfile())` 分支中的内置 Agent 限制，仅保留 `session.publicChildAgentsVersion() == 0`（`hasAgentIdentity` 已校验要么是无摘要的 `"qwen-code"`，要么是带非空摘要的已发布定义）。
- **`AgentTurnProjectionGuard.SESSION_GUARD`**：将外部 profile 附加条件从 `(agent_id = 'qwen-code' AND agent_definition_digest IS NULL AND parent_session_id IS NULL)` 调整为 `(parent_session_id IS NULL AND public_child_agents_version = 0)`，使 `AgentSessionCommands.insertTurn` 为合资格的绑定定义外部会话固化 `approval_mode`、`approval_revision`、`is_plan_enabled`（外部 profile 恒为 `FALSE`）与 `permission_rules_json`。
- **`AgentSessionQueries.findTurnApprovalSelection`**：顶部改用 `WorkspaceToolProfiles.hasAgentIdentity(...)`，外部 profile 分支校验 `parent_session_id == null && public_child_agents_version == 0`。变更前写入的 `NULL` 快照旧 Turn 在 `selected_revision == 0` 时继续返回 `null`，一旦会话产生正修订覆盖则以 `409 approval_snapshot_missing` 快速失败。
- **`JournalLifecycleAuthorization.approvalSelection`**：已允许顶层绑定定义外部会话（`parentSessionId == null && publicChildAgentsVersion == 0`）。补充 `!WorkspaceToolProfiles.admitsExternalApprovalMode(row.toolProfile(), mode)`，确保外部 Shell 会话在任何异常状态下都不会通过 Session Store 读出非询问模式（返回 `409 approval_selection_conflict`）。
- **`ManagedAgentService.webShellSessions`**：将外部审批候选会话 ID 并入现有的单次批量 `findChildLineages` 查询（保持 O(1) 列表查询预算），并在计算 `approvalModeChange` 时增加 `!(WorkspaceToolProfiles.isExternal(session.toolProfile()) && childLineages.containsKey(session.sessionId()))`，使读回与 `ExternalWorkspaceSessionPolicies.refusesApprovalSelection` 保持完全一致。
- **OpenAPI 与生成类型**：更新 `managed-agent-public-api.openapi.json` 中 `/api/agent/web-shell/v1/session-approval/change` 与 `WebShellSessionCapabilities.approvalModeChange` 的说明，重新生成 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`，并同步更新 `packages/managed-agent-server/README.md`。

### 2. Hosted Harness（`packages/cli`）

- **`packages/cli/src/serve/hosted-harness-session/turn.ts`**：
  - 在 `registerHostedPromptRoute` 的 `session.agentDefinition` 允许列表中加入 `HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE` 与 `HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE`。
  - 对 `HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE` 拒绝除 `'default'` 与 `'auto-edit'` 以外的任何 `approvalSelection.mode`（返回 `400 invalid_hosted_approval_selection`）。该拒绝已被[外部 Shell 审批模式](2026-12-31-managed-external-shell-approval-modes.zh-CN.md)设计取代：当 Harness 声明 `external-shell-approval-selection/1` 后允许 `yolo`/`auto`。
  - 在 `hostedApprovalForTurn` 的实时审批轮询回调中补充同样的外部 Shell 询问模式防线，确保异常响应不会放宽模式。该防线已被[外部 Shell 审批模式](2026-12-31-managed-external-shell-approval-modes.zh-CN.md)设计取代，改为由 `external-shell-approval-selection/1` 能力门控。
- **`session-open.ts` 定义序列化**：保持 `hostedApprovalDefinition(approval, !agentDefinition && ...)` 不变，确保已有和新建绑定定义会话的 `managed-definition` JSON 与摘要完全兼容，且重连时 `agentDefinition` 绑定保持不变。

## 约束、上线与风险

- **无 Schema 迁移**：复用现有的 `ma_session`（`selected_approval_mode`、`approval_revision`、`permission_rules_json`、`is_plan_enabled`）及 `ma_turn` 快照列。
- **协同升级要求**：由于复用 `agent-definition-approval-selection/1`，需先升级或协同升级 Hosted Harness 与控制面，并在开放外部绑定定义审批切换前隔离共享数据库的旧版 Java 写入进程。旧版 Harness 虽然声明了 `agent-definition-approval-selection/1`，但仍会对外部 profile 绑定定义的 `approvalSelection` 返回 `400 invalid_hosted_approval_selection`；旧版 Java 写入进程也不会为这类会话写入 Turn 快照。
- **存量 Turn 兼容**：升级前已存在的 `NULL` 快照外部定义 Turn 在修订号为 0 时仍保持原有省略字段执行；一旦发生过审批变更，查询旧快照将返回 `409 approval_snapshot_missing` 而不会静默套用可变策略。

## 验证计划与验收标准

1. **契约与单元测试（`WorkspaceToolProfilesTest`、`ExternalDefinitionApprovalChangeTest`、`ManagedApprovalChangeTest`、`QwenHostedHarnessExternalApprovalTest`）**：
   - 覆盖 `hosted-workspace-external-files/1` 与 `hosted-workspace-external-shell/1` 的发布版 `AgentDefinition`：查询仅返回允许的模式（具备 `external-shell-approval-selection/1` 时 `external-shell` 允许 `default`、`auto`、`auto-edit`、`yolo`，缺少该能力时仅允许 `default`/`auto-edit`）；同会话内完成 `default → auto-edit → default` 切换并验证后续 Turn 快照、重连/读回后的模式与版本，以及在发布新版本定义后 `agentId`、`agentRevision`、`agentDefinitionDigest` 与 `initialApprovalMode` 保持不变。
   - 拒绝矩阵：旧版本冲突（`409 approval_selection_conflict`）、同键幂等重试与内容冲突（`409 idempotency_conflict`）、不支持的模式（`external-shell` 上请求 `yolo`/`auto` 返回 `400 unsupported_approval_mode`）、`planMode: true`（`409 unsupported_feature`）、非所有者/READER/无读权限隔离、子会话在查询与变更两端均被拒绝、缺失 `approval-selection/1` 或 `agent-definition-approval-selection/1`、运行中/空闲切换限制、外部登记失效以及旧 `NULL` 快照行为。
   - 验证被拒绝的变更不改变当前策略和版本，且内置 `qwen-code` 与普通 `hosted-workspace-shell/1` 行为无回退。
2. **Hosted Harness 测试（`packages/cli`）**：
   - 覆盖两种外部 profile 绑定 `agentDefinition`：验证 `default → auto-edit → default` 的实际工具审批行为（`write_file` 在 `default` 询问、`auto-edit` 自动执行、切回 `default` 再次询问；`external-shell/1` 上的 `run_shell_command` 在 `auto-edit` 下仍询问）、冷加载/重连后保留 `agentDefinition` 与选中模式/版本、常驻与冷重载重复提交冲突（`409 hosted_prompt_conflict`）、实时审批轮询，以及仅在缺少 `external-shell-approval-selection/1` 时拒绝 `external-shell/1` 的 `yolo`/`auto`（两种 profile 始终拒绝 `planMode: true`）。
3. **契约、架构、静态检查与 MySQL 门禁**：
   - 运行 `ManagedAgentApiContractTest`、`SurfaceRegistryGateTest`、`ModuleArchitectureTest`、`ClassSizeRatchetTest`、`ManagedSessionListQueryBudgetTest`、`ManagedAgentSessionCapabilitiesTest`、`ExternalWorkspaceMaterializationTest`、`JournalLockContractTest`、`ExternalDefinitionApprovalChangeMySqlIT` 与 `ManagedApprovalChangeMySqlIT`（本地具备 MySQL 8.4 时执行，否则记录为待 CI 验证）、双 Checkstyle、SpotBugs、根级 `npm run build`、`npm run typecheck`、`npm run lint` 以及 WebShell API 类型重新生成校验。

## 未决问题

无。

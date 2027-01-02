# Managed Agent：在带 Hook 或 MCP 的 Hosted Session 中支持 Plan 模式

[English](2026-12-27-managed-plan-mode-hooks-mcp.md) | [简体中文](2026-12-27-managed-plan-mode-hooks-mcp.zh-CN.md)

## 状态与目标

本文档为 [#22653](https://github.com/QwenLM/qwen-code/issues/22653) 的设计与实现方案，将 [Managed Session Plan 模式](2026-10-18-managed-plan-attachments.zh-CN.md)（#14531）扩展到配置了 Hook、MCP server 或同时配置两者的符合条件的根 Hosted Workspace Session。

用户应能够在符合条件的根 Hosted Workspace Session 中进入、使用、重载并退出 Plan 模式，无论该 Session 是否配置了 Hook（`hook_catalog` 或扩展包）、MCP server（AgentDefinition 的 `mcp_servers`、Session 设置 `hosted-mcp-settings` 或扩展包）或两者同时存在，同时完整保留现有的 Plan 工具限制、Hook 执行语义以及显式人工审批要求。

## 现状与根因

符合条件的根 Workspace Session（`hosted-workspace-files/1` 以及公开 Shell profile `hosted-workspace-shell/1`、`/3`、`/4`）在未配置 Hook 和 MCP 时已支持审批模式选择与 Plan 模式。当前在五个层级上阻断了 Hook 或 MCP Session 使用 Plan 模式：

1. **控制面准入判定**：`SessionPlanMode.planModeSupportedSessions` 排除了带有 `ManagedMcpSettings`（其中也保存扩展包配置）、固定 `mcp_servers` 或 `hook_catalog` 的 Session。`AgentSessionPolicies.workspaceSessionOptions` 与 `AgentSessionAdmissions.insertWorkspaceSessionCommand` 同样重复了 `!pin.hooks() && !pin.mcp()` 检查。
2. **空闲策略与 MCP 管理门禁**：`AgentSessionPolicies.requirePolicyChange` 在非 live 变更（包括 Plan 开关）时会检查 `hasRetainedRuntimeSession`，只要 `ma_runtime_session` 存在任意非 `RELEASED` 记录即拒绝变更——而 Hook 或 MCP owner（`mcp-*`、`extensions-components-*` 或 `hooks-activation-*`）一旦获取过 Runtime，该记录在空闲期间始终保留。`IdleSuspendedApprovalAdmission.matches` 对停靠态 MCP/扩展 owner（`mcp-*`、`extensions-components-*`）也应用了同样的拒绝。此外，`AgentSessionPolicies.requireMcpManagementIdle` 在 `is_plan_enabled` 为真时禁止管理 MCP 与扩展。
3. **Hosted Harness prompt 准入**：`registerHostedPromptRoute`（`packages/serve/src/hosted-harness-session/turn.ts`）只要 `session.mcp || session.hooks` 为真就会以 `400 invalid_hosted_approval_selection` 拒绝携带 `approvalSelection.planMode` 的请求。
4. **Hook 与 `exit_plan_mode` 及 Plan 状态的交互**：`HostedWorkspaceToolTurn.decideHookInputs` 会跳过 `exit_plan_mode` 的 `PermissionRequest` Hook，因为 `exit_plan_mode` 位于 `PREAPPROVED_TOOLS`（用于团队成员提交计划）；`completeHookResults` 也仅将团队成员的 `plan_submit` 命令视为已派发的 `exit_plan_mode`，而未覆盖公开 Plan 退出。此外，工具 Hook 在 Plan 激活期间收到的仍是底层执行审批模式而非 `plan`，且 `recordedToolHookFields` 在退出 Plan 后的回放校验中不识别 `plan`（及 `auto`）。
5. **激活作用域 Hook owner 下 `exit_plan_mode` 的 continuation**：Java 侧 `ActionPlanExit.applyIfEligible` 与 Harness 侧 `hostedPublicPlanActive` 都要求 `options.continuationRef` 来证明单次调用的公开 `exit_plan_mode` 审批，才会清除 Plan 状态。对于仅在定义中固定 `hook_catalog`、无 MCP 且无扩展包的 Session，`HostedHookSession` 使用激活作用域 owner（`hooks-activation-*`），该 owner 会被 `captureNativeBatch` 与 `readHostedApprovalContinuation` 以 `hooks_activation_owner` 拒绝，导致在线 `exit_plan_mode` 审批无法完成。

## 范围边界与决策

| 领域                         | 决策                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 符合条件的 Session           | 满足 `WorkspaceToolProfiles.supportsApprovalSelection(session)` 且工具 profile 为 `hosted-workspace-files/1`、`hosted-workspace-shell/1`、`hosted-workspace-shell/3` 或 `hosted-workspace-shell/4` 的根（`parent_session_id IS NULL` / `childDepth === 0`）Workspace Session，覆盖全部四种配置：基线、仅 Hook、仅 MCP（定义、Session 设置或扩展包）以及 Hook 与 MCP 同时配置。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 保留的 profile 不兼容项      | `hosted-workspace-mcp/1`（不支持审批选择的旧版 MCP profile）、`hosted-workspace-external-files/1`、`hosted-workspace-external-shell/1`、`hosted-workspace-files/3`、`hosted-workspace-files/4`、`hosted-workspace-confined-shell/1`、`hosted-workspace-read/1`、team-lead profile、private-root 受限 Shell 以及子 Session（`childDepth > 0`）在服务端、客户端与 Harness 三端继续一致保持不支持 Plan 模式。需要同时使用 Plan 与 MCP 的用户应使用 `hosted-workspace-shell/1`（或 `/3`、`/4`）。                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 保留的恢复限制               | 在等待 `exit_plan_mode` 审批期间进行 Action 停靠与崩溃冷恢复需要可持久化的 owner（`mcp-*`、`extensions-components-*` 或 Turn 作用域基线）。定义中固定 `hook_catalog` 且无扩展包的 Session（无论是无 MCP，还是仅使用共享激活作用域 `hooks-activation-*` broker 的 Session 设置 MCP `hosted-mcp-settings`）使用激活作用域 owner：在线 `exit_plan_mode` 审批与处于 Plan 时的空闲 Session 重载均可正常工作，但等待中的 `exit_plan_mode` 仍不可停靠（无 MCP 时为 `hooks_activation_owner`，带 Session 设置 MCP 时为 `mcp_activation_owner`）且 Harness 崩溃后不可冷恢复（可取消且保持 Plan 激活），与普通审批及 `ask_user_question`（#22492）一致。                                                                                                                                                                                                                                                                        |
| MCP 与写操作的 Plan 工具策略 | 保持现有 Hosted Plan 只读限制：Plan 激活期间（`this.planning`）仅允许 `read_file`、`glob`、静态 `skill` 加载、`ask_user_question`、`context_search`/`context_get`（启用 memory 时）以及 `exit_plan_mode`。所有写文件、编辑、Shell 命令、后台/子代理/团队/工作流工具以及 MCP 工具调用（`mcp_*`）均在工具声明中隐藏，并在 `prepareRequests` 阶段先于 Hook、审批规则、`yolo` 与 `mcp-trust` 以 `HOSTED_PUBLIC_PLAN_REFUSAL` 拒绝；扩展命令仍通过 `skill` 声明以保留其 `read_file` 预处理步骤，而其中的 `!{...}` shell 预处理步骤会在 `commandPermission` 中先于 Hook、审批规则、`yolo` 与 `mcp-trust` 被拒绝。`ManagedMcpCatalog` 不携带经过验证的只读分类（MCP 工具 `annotations` 由第三方服务端自报，并在 `mcp-discover` 阶段剥离），因此第三方 MCP 工具调用在 Hosted Plan 策略下不作为只读放行；MCP 目录发现（`mcp-discover`）与非工具元数据读取继续可用，批准 `exit_plan_mode` 后所有已配置的 MCP 工具立即恢复可用。 |
| Plan 模式下的 Hook 语义      | 适用的 Hook（`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PermissionRequest`、`PostToolUse`、`PostToolUseFailure`、`PostToolBatch`、`Stop`、`MessageDisplay`）继续运行。携带 `permission_mode` 的工具 Hook（`PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`PostToolBatch`）在 Plan 激活期间收到 `permission_mode: 'plan'`，退出 Plan 后恢复收到执行审批模式（`PermissionRequest` 保持现有 `permissionRequestFields` 结构以兼容变更前的回放摘要）。`PreToolUse` 与 `PermissionRequest` 的拒绝均严格生效。对于公开 `exit_plan_mode`，`PermissionRequest` 在所有执行审批模式下均会运行（除非被权限规则拒绝）；其 `deny` 会拒绝退出并保持 Plan 激活，而 `allow`（含 `updatedInput`）既不能批准 `exit_plan_mode`，也不会篡改展示给用户或顺序执行组中下一个 Hook 的计划内容。`PostToolUse` 仅在用户显式批准 `exit_plan_mode` 后运行一次，被拒绝、过期或取消时不运行。                                            |
| 退出 Plan 与状态恢复         | `exit_plan_mode` 始终要求显式人工审批（`requiresHumanDecision: true`，不进行 live 轮询自动批准）。拒绝、超时或取消均保持 Plan 激活（`ma_session.is_plan_enabled = TRUE`、`this.planning = true`）。批准后清除 `is_plan_enabled`、递增 `approval_revision`，恢复之前的执行审批模式（`default`、`auto-edit`、`auto` 或 `yolo`），且保持 Hook 与 MCP 配置不变。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Harness 能力与发布策略       | 复用现有的 `plan-mode/1`（以及既有的 `approval-selection/1` 与 `agent-definition-approval-selection/1`），无需 schema 迁移或 SDK 协议变更。升级时先部署新版 Hosted Harness 或与新版控制面同步部署；旧版 Harness 收到带 Hook/MCP 的 Plan Turn 时会以 `400 invalid_hosted_approval_selection` fail-closed 拒绝，不会静默回退到更宽松的模式。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

## 详细设计

### 1. 控制面与持久化（`packages/managed-agent-server`）

- **`SessionPlanMode`**：移除 `planModeSupportedSessions` 中对 `ManagedMcpSettings`、固定 `mcp_servers` 与 `hook_catalog` 的排除逻辑。根 Session 的 Plan 资格仅取决于租户匹配、`isPlanModeEligibleProfile`（`FILES` 或 `isPublicShell`）、`WorkspaceToolProfiles.supportsApprovalSelection` 以及非子会话血缘，从而消除 `listWebShellSessions` 期间额外的定义与 MCP 设置批量 SQL 查询，同时保持 O(1) 查询预算。移除不再使用的包级私有辅助方法 `ManagedMcpSettings.sessionsWithSettings` 与 `JdbcManagedAgentDefinitionStore.pinnedContents`。
- **`AgentSessionPolicies`**：
  - `workspaceSessionOptions`：移除 `!pin.hooks() && !pin.mcp()`，使符合条件的 Hook 与 MCP 定义在创建选项中广播 `planModeSupported: true`。
  - `requireMcpManagementIdle`：移除过时的 `if (planEnabled)` 拒绝逻辑，允许用户在 Plan 模式空闲时管理 MCP server 与扩展包，同时保留单次 `FOR UPDATE` Session 行锁以及所有空闲屏障（活跃 Turn、未结算子运行、待处理 Action、未完成操作）。
  - `requirePolicyChange` 与 `IdleSuspendedApprovalAdmission`：将空闲的 `READY` 态 Hook/MCP owner 记录（`mcp-%`、`extensions-components-%`，以及活跃 Session 上的 `hooks-activation-%`）与未释放的普通 Turn Runtime、用户终端和进行中的 `ACQUIRING`/`RELEASING` 记录区分开来。`CWD_CHANGE`（`AgentExecutionOperations`）继续使用原 `hasRetainedRuntimeSession`，因为 worker 的 `cwd` 不可变。
- **`AgentSessionAdmissions`**：移除创建期 `planMode` 检查中的 `pin.hooks() || pin.mcp()`，同时保留 private-root、外部 profile 与 `externalPackageChildren` 守卫。
- **`ManagedHostedRecoveryRecords`**：仅对单次 `exit_plan_mode` 调用的 continuation 放行 `hooks-activation-<64hex>` owner（并执行与持久 owner 相同的 `prepareReference` / `prepareKey` 关联校验），对激活作用域 Hook owner 上的所有非 `exit_plan_mode` 调用继续拒绝。
- **OpenAPI、WebShell 生成类型与 README**：更新 `managed-agent-public-api.openapi.json`（`mcp_servers` 描述），重新生成 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`，并更新 `packages/managed-agent-server/README.md`。WebShell UI 与 ACP（`ManagedAcpFrames` / `ManagedAcpController`）已完全依据 `planModeSupported` 与 `planMode` 驱动控件，因此服务端、客户端与 Harness 三端自动保持一致。

### 2. Hosted Harness（`packages/serve`）

- **`hosted-harness-session/turn.ts` 与 `hosted-workspace-tool-turn.ts`**：移除 `registerHostedPromptRoute` 中的 `session.mcp || session.hooks` 以及 `HostedWorkspaceToolTurn` 构造守卫中的 `this.hooks || this.mcp`，保留合法 profile 白名单与根 Session（`childDepth === 0`）检查。
- **`hosted-hook-session.ts` 与 `hosted-tool-hook-decisions.ts`**：
  - 导出匹配 `hooks-activation-` 前缀的 `isHostedActivationHookOwner(runtimeSessionId)`。
  - 扩展 `sequentialInput`，使 `PermissionRequest` 的 `allow` 与 `updatedInput` 对顺序组后续 Hook 同样不改变 `exit_plan_mode` 输入，与 `ask_user_question` 保持一致。
  - 扩展 `recordedToolHookFields` 允许的 `permission_mode` 集合为 `['default', 'auto-edit', 'auto', 'yolo', 'plan']`。
  - 将 `permissionRequestDecision(output, humanOnly)` 泛化，确保 `allow` 永远不能批准或篡改人工必审调用（`ask_user_question` 或公开 `exit_plan_mode`）。
- **`hosted-approval-continuation.ts`**：在校验 `plan.runtime.runtimeSessionId` 之前先计算 `publicPlanExit`，仅在 `publicPlanExit` 为真时允许 `isHostedActivationHookOwner(runtimeSessionId)`。
- **`hosted-workspace-tool-turn.ts`**：
  - 新增 `hookPermissionMode()`：当 `this.planning` 为真时返回 `'plan'`，否则返回 `this.approval?.settings.mode ?? 'yolo'`，并统一用于工具 Hook 字段构造（`preToolUseFields`、`toolHookFields`、`completeHookResults` 与 `commandPermission`）。
  - 在 `decideHookInputs` 中将 `request.question || (request.planExit && this.planning)` 视为 `humanOnlyPrompt`，使 `PermissionRequest` 在所有审批模式下运行（除非被权限规则拒绝），并将 `humanOnlyPrompt` 传入 `permissionRequestDecision`。
  - 更新 `orderedHookInput` 与 `restoreHookDecisions`，为公开 `exit_plan_mode` 传入同样的 `humanOnly` 标记。
  - 在 `completeHookResults` 中将 `physicalToolStatus(response) === 'success'` 的公开 `exit_plan_mode` 视为已派发，确保 `PostToolUse` 仅在批准后运行一次，拒绝/过期/取消时不运行。
  - 在 `captureNativeBatch` 中允许 `singlePlanExit` 在 `hostedNativeOwnerRefusal` 返回激活 owner 拒绝时仍发布 continuation（以支持在线 `ActionPlanExit` 与 `hostedPublicPlanActive` 校验），同时在 `ask()` 中仍将 `ownerRefusal` 传给 `registerHostedActionPark`，使激活作用域等待保持不可停靠且崩溃后不可冷恢复。

## 约束、发布与风险

- **无 schema 迁移**：复用现有的 `ma_session.is_plan_enabled`、`ma_turn.is_plan_enabled` 与 `approval_revision` 列。
- **协调发布**：先部署新版 Hosted Harness 或与新版 Java 控制面一同部署。若旧版 Harness 收到带 Hook/MCP 的 Plan Turn，会以 `400 invalid_hosted_approval_selection` fail-closed 拒绝，不会静默回退到执行模式。
- **MCP 只读分类**：`ManagedMcpCatalog` 不传递也未信任第三方 MCP 自报的 `readOnlyHint` 注解；若未来需在 Plan 模式下放行特定只读 MCP 工具，需要单独的服务端策略与分类设计。

## 验证计划与验收标准

1. **服务端与持久化测试（`ManagedApprovalChangeTest`、`ManagedAgentDefinitionAdmissionTest`、`ManagedSessionListQueryBudgetTest`、`ManagedMcpSettingsStoreTest`、`ExplicitLockReductionTest`、`ManagedActionStoreTest`、`ManagedAcpStoreTest`）**：
   - 验证全部四种配置（基线、仅定义 `hook_catalog`、仅定义 `mcp_servers` / Session 设置 `hosted-mcp-settings`、Hook 与 MCP 同时存在）在符合条件的 profile（`hosted-workspace-files/1`、`hosted-workspace-shell/1`、`/3`、`/4`）下的 `planModeSupported`、携带 `planMode: true` 创建以及 Plan 开关切换。
   - 验证活跃 Session 上保留的 `READY` 态 Hook/MCP owner 记录（`mcp-*`、`extensions-components-*`、`hooks-activation-*`）不阻塞空闲 Plan 切换，空闲挂起态下停靠的 `READY` 态 `mcp-*` / `extensions-components-*` owner 不阻塞策略切换，同时非 owner、进行中及 `CWD_CHANGE` 守卫保持不变。
   - 验证不支持的 profile（`hosted-workspace-mcp/1`、外部 profile、`files/3`、子 Session）继续返回 `planModeSupported: false` 并拒绝 `planMode: true`。
   - 验证 ACP 模式选择器（`ManagedAcpFrames`）与服务端 `planModeSupported` 保持一致。
   - 验证 `ActionPlanExit` 与 `ManagedHostedRecoveryRecords` 跨 Turn、`mcp-*`、`extensions-components-*` 与 `hooks-activation-*` owner 均允许单次 `exit_plan_mode` 批准并恢复原执行模式，同时继续拒绝激活作用域 Hook owner 上的非 `exit_plan_mode` continuation。
2. **Hosted Harness 测试（`hosted-harness-session.plan-hooks-mcp.test.ts`、`hosted-harness-session.plan-hooks-mcp-reload.test.ts`、`hosted-harness-session.mcp.test.ts` 及现有测试集）**：
   - 覆盖全部四种配置（基线、仅定义 `hook_catalog`、仅 MCP（含定义 `mcp_servers` 与 Session 设置 `hosted-mcp-settings`）以及 Hook 与 MCP 同时配置）。
   - 验证 Plan 模式下允许读取（`read_file`、`glob`）成功执行；禁止的变更操作（`write_file`、`edit`、`run_shell_command` 及 `mcp_*` 工具，即使处于 `yolo`、权限 allow 规则或 Hook `allow` 下）均被拒绝且零副作用。
   - 验证 `PreToolUse` Hook 对 `read_file` 与 `exit_plan_mode` 的拒绝及 `PermissionRequest` Hook 对 `exit_plan_mode` 的拒绝生效（`read_file` 属于预批准工具，不触发 `PermissionRequest`），Hook 的 `allow`（无论是否带 `updatedInput`）绝不绕过 `exit_plan_mode` 的显式人工审批，也不会在顺序 `PermissionRequest` Hook 组中篡改计划，`permission_mode` 在规划期为 `'plan'`、退出后恢复原模式，且 `PostToolUse` 仅在批准后运行一次。
   - 验证拒绝 `exit_plan_mode` 后 Plan 保持激活；批准后退出 Plan，在同一 Turn 后续轮次及下一 Turn 中以原有审批模式（`yolo` 与 `default`）和相同的 Hook 与 MCP 配置继续工作。
   - 验证处于 Plan 模式下的 Session 重载（detach 或空闲挂起后冷加载）保留 `planMode: true` 并继续强制执行 Plan 限制、无静默回退；验证持久 `mcp-*` owner 上 `exit_plan_mode` 的停靠与接管恢复，以及激活作用域 `hooks-activation-*` owner 保持不可停靠（`hooks_activation_owner`）同时在线审批正常工作。
   - 验证不支持的 profile（`hosted-workspace-mcp/1`、外部 profile、子 Session）继续以 `400 invalid_hosted_approval_selection` 拒绝。
3. **静态检查与构建验证**：
   - 根目录 `npm run build`、`npm run typecheck`、`npm run lint`、WebShell 生成 API 类型同步，以及 `packages/serve` 与 `packages/web-shell` 定向 Vitest 测试。
   - Java 定向 Surefire 测试、`ModuleArchitectureTest`、`ClassSizeRatchetTest`、`ManagedStoreDecompositionTest`、`ManagedAgentApiContractTest`、`SurfaceRegistryGateTest`、Checkstyle（两套配置）与 SpotBugs。

## 遗留问题

无。

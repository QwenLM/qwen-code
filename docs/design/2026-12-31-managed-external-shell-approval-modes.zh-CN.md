# 外部工作区 Shell 完整审批模式支持（`auto` 与 `yolo`）

[English](2026-12-31-managed-external-shell-approval-modes.md) | [简体中文](2026-12-31-managed-external-shell-approval-modes.zh-CN.md)

## 问题陈述

运行在 `hosted-workspace-external-shell/1` 上的会话（同时覆盖 Personal Worker `pw_*` 工作区与企业外部工作区部署）此前在控制面与 Hosted Harness 两侧均被硬编码限制为仅支持询问式审批模式（`default` 与 `auto-edit`），而本地 `hosted-workspace-shell/1` 与 `hosted-workspace-external-files/1` 早已支持 `yolo`（完全访问）与 `auto`（分类器审批）。

这导致外部工作区上的每一条前台 Shell 命令都需要人工确认，与 Daemon 及本地托管 Shell 会话之间存在明显的能力断层。

## 目标

- 无论个人部署（`managed-local` / Personal Worker）还是企业外部工作区部署，使 `hosted-workspace-external-shell/1` 的审批模式能力与本地 `hosted-workspace-shell/1` 对齐：
  - **新建会话**（`session-options/query` 与 `createWorkspaceSession`）：当 Harness 宣告 `external-shell-approval-selection/1` 时，内置 `qwen-code` 允许 `default`、`auto-edit` 与 `yolo`。
  - **已有会话**（`session-approval/query`、`session-approval/change`、ACP `configOptions` 与回合中实时切换）：内置 `qwen-code` 与顶层已发布 `AgentDefinition` 均允许 `default`、`auto`（配合 `auto-approval/1`）、`auto-edit` 与 `yolo`。
- 保持滚动升级安全：新版控制面对接尚未支持外部 Shell `yolo`/`auto` 的旧版 Hosted Harness 时，自动降级并在派发前 fail-closed。

## 非目标

- 不放宽部署级默认审批模式（`qwen.managed-agent.harness.approval-mode` / `--managed-approval-mode`），仍仅允许 `default` 与 `auto-edit`。
- 不改变已保存 `AgentDefinition` 的 Shell 编译校验（`AgentDefinitionCompiler`），也不在外部 profile 上开启 `planMode`。已发布的 Shell 定义必须保持询问式初始策略（#13271）：编译为 `yolo`/`auto` 的 `hosted-workspace-external-shell/1` 定义在创建会话时仍被拒绝，只有会话所有者可在之后选用这些模式。
- 不向 `session-options/query` 的创建态初始选项列表添加 `auto`（避免破坏按 `isManagedInitialApprovalMode` 校验的旧版 Web Shell 客户端）。

## 设计方案

### 1. Harness 特性协商（`external-shell-approval-selection/1`）

- Hosted Harness 在 `packages/serve/src/hosted-harness-contract.ts` 中宣告 `'external-shell-approval-selection/1'`，与 `'approval-selection/1'`、`'auto-approval/1'`、`'agent-definition-approval-selection/1'` 并列。
- Java 控制面新增 `HarnessFeature.EXTERNAL_SHELL_APPROVAL_SELECTION("external-shell-approval-selection/1", APPROVAL_SELECTION)`，并在 `HarnessConnector`、`QwenHostedHarnessConnector`、`HarnessPoolConnector` 与 `SdkHarnessBoundary` 暴露 `supportsExternalShellApprovalSelection()`。

### 2. 控制面策略与执行守卫

- `WorkspaceToolProfiles`：
  - `creationApprovalModes`：当 `approvalSelectionSupported`（对应 `external-shell-approval-selection/1`）为 `true` 时，为 `EXTERNAL_SHELL` 返回 `["default", "auto-edit", "yolo"]`；为 `false` 时降级返回 `["default", "auto-edit"]`。
  - `selectableApprovalModes(profile, autoSupported, externalShellFullApprovalSupported)`：当 `externalShellFullApprovalSupported` 为 `true` 时，为 `EXTERNAL_SHELL` 返回 `["default", "auto", "auto-edit", "yolo"]`（无 `autoSupported` 时不含 `"auto"`）；为 `false` 时降级返回 `["default", "auto-edit"]`。
  - `sessionApprovalModes(...)`：即使 Harness 后续撤回 `external-shell-approval-selection/1`，已有会话回读仍保留当前已存的 `yolo` 或 `auto`，保证 Web Shell 契约 `availableApprovalModes.includes(approvalMode)` 成立；而 `session-approval/change` 仍拒绝切回已撤回的模式。
  - `admitsExternalApprovalMode`：允许 `EXTERNAL_SHELL` 持有 `default`、`auto`、`auto-edit` 与 `yolo`。
  - `requiresExternalShellApprovalSelection(profile, mode)`：统一判定外部前台 Shell 持有 `yolo` 或 `auto` 时的特性依赖。
- `SessionCreationCommand`、`ExternalWorkspaceSessionPolicies`、`AgentSessionPolicies`、`ManagedAgentStore` 与 `ManagedAgentService` 将 `harness.supportsExternalShellApprovalSelection()` 贯通至会话创建、`session-options/query`（含纯外部工作区部署）、`session-approval/query`、`session-approval/change` 与 `foregroundShell` 能力上报。
- Web Shell 将可选的 `workspaceId` 传给 `session-options/query`，切换工作区后重新查询。对于内置智能体，服务端按调用者的工作区权限和创建时的优先级判断实际执行配置。旧版 Harness 仅允许外部 Shell 使用询问模式时，本地 Shell 仍可提供完全访问。未指定工作区的客户端获得两者都能使用的选项。
- 公开接口和 Web Shell 在读取能力时，以及服务端准入新回合时，都会检查不可变的初始模式和当前选择。切回询问模式后，只有初始模式仍可执行的会话才能恢复发送。以 `yolo` 创建的会话需要等待能力恢复。已有提交仍可按原结果重放。
- `QwenHostedHarnessConnector` 在 `createOrLoad` 与 `submitTurn` 前 fail-closed 校验：当 `EXTERNAL_SHELL` 会话的初始模式、已选覆盖模式或活动回合快照为 `yolo` / `auto` 且目标 Harness 缺少 `external-shell-approval-selection/1` 时拒绝派发。

### 3. Hosted Harness 执行层

- 在 `packages/serve/src/hosted-harness-session/turn.ts` 中移除 `isExternalShellNonAskingMode` 及其在 Prompt 准入与实时审批轮询（`readLiveApproval`）中的拦截。
- 保留外部 profile 上对 `planMode` 的拒绝逻辑。
- 现有 `hosted-tool-approval.ts` 与 `hosted-harness-model.ts` 已原生支持 `yolo` 免询问执行、`auto` 下的分类器评估（安全调用自动放行、高危调用由分类器直接拒绝，仅分类失败时回退到持久化人工审批），以及实时切至 `yolo` 后自动放行待审批的 `run_shell_command`。

### 4. 契约与 Web Shell 更新

- 更新 `managed-agent-public-api.openapi.json` 描述，重新生成 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`，并同步更新 `packages/managed-agent-server/README.md`。
- 更新 `packages/web-shell/client/components/managed/compute-nodes/compute-nodes-messages.ts`，移除徽标与提示中“远程 Shell 必须逐条审批 / 不支持 yolo”的过时文案。

## 约束与风险

- **版本错配风险**：通过 `external-shell-approval-selection/1` 在创建、变更、回读与派发全链路门控，旧版 Harness 自动维持 `default` / `auto-edit` 行为。
- **Plan 模式与私密目录受限 Shell**：外部 profile 仍不支持 `planMode`，`hosted-workspace-confined-shell/1` 仍保持询问式审批约束。

## 验证计划与验收标准

1. Java 单元与集成测试（`WorkspaceToolProfilesTest`、`SessionCreationCommandContractTest`、`ExternalWorkspaceShellNegotiationTest`、`ManagedApprovalChangeTest`、`ExternalDefinitionApprovalChangeTest`、`QwenHostedHarnessConnectorTest`、`ExternalShellApprovalConnectorTest`、`ManagedAgentApiContractTest`）全部通过，且 Maven Checkstyle 与模块编译测试通过。
2. TypeScript 构建、类型检查与 `packages/serve`（`hosted-harness-contract.test.ts`、`hosted-harness-session.external-definition-approval.test.ts`）、`packages/web-shell`（`RemoteComputeNodesCard.external-shell.test.tsx`、`ManagedSessionsPage.external-shell.test.tsx`）测试全部通过。
3. `hosted-workspace-external-shell/1` 上的内置 `qwen-code` 与顶层已发布 `AgentDefinition` 会话均能展示并执行 `default`、`auto`、`auto-edit` 与 `yolo`（含空闲切换与回合中实时切换），且在缺少 `external-shell-approval-selection/1` 时安全降级回 `default`/`auto-edit`。

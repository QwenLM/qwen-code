# Managed Agent 扩展子 Agent `approvalMode` 支持设计

[English](2026-12-04-managed-subagent-approval-mode.md) | [简体中文](2026-12-04-managed-subagent-approval-mode.zh-CN.md)

状态：基于 PR 2（#19169）实现，对应 Issue #19165。

## 问题与基线行为

诸如 `alibabacloud-compute-engine-sql-conventions` 等扩展包在子 Agent frontmatter（`agents/*.md`）中声明了 `approvalMode`（例如 `approvalMode: default`）。本地 Qwen Code daemon 支持的合法子 Agent `approvalMode` 包括 `plan`、`default`、`auto-edit`、`auto`、`yolo` 和 `bubble`。

在当前的 Managed Agent 中：

1. `compileManagedExtensionPackage` 会直接拒绝 `agents/*.md` 中的 `approvalMode`（报错 `<file>.approvalMode: unsupported`），导致包准备失败。
2. 公开子会话启动校验（`ManagedExtensionAgentLaunch.require`）强制要求子会话 `approvalMode` 与父会话完全一致，尚不支持结合子 Agent 声明、父会话模式与工作空间策略推导实际生效模式。

## 设计方案与范围边界

本 PR 直接复用 PR 2（#19169）建立的发布者溯源（`ma_extension_package.publisher_actor_id`）与 `ManagedExtensionPermissionPolicy` SPI：

### 本期范围

- 在扩展子 Agent frontmatter 编译期（`packages/core/src/extension/managed-package.ts`）放开可选字段 `approvalMode`，按 daemon 合法值集合校验（`plan`、`default`、`auto-edit`、`auto`、`yolo`、`bubble`；空字符串视为省略；非法字符串或非字符串在编译期拒绝）。
- 在编译产物 `contributions.agents` 的 `ManagedPackageAgent` 中保留 `approvalMode?: ManagedSubagentApprovalMode`。
- 在 Managed 公开子会话支持的审批模式空间内按单调权限序（`default (0) < auto-edit (1) < yolo (2)`）计算生效模式：
  - **未声明 `approvalMode`**：完全沿用现有行为（`effectiveMode = parentMode`）。
  - **已声明 `approvalMode`**：将 `plan`、`bubble`、`auto`、`default` 保守映射为 `default`（0 级），`auto-edit` 映射为 `auto-edit`（1 级），`yolo` 映射为 `yolo`（2 级），并取三者下界：
    `effectiveMode = min(requestedMode, parentMode, policyMaxMode)`
  - 由此保证：子 Agent 始终可以收紧审批模式（例如父会话为 `yolo` 时声明 `approvalMode: default`），绝不会突破父会话权限上限，且只有在父会话和工作空间策略同时允许时才能通过声明获得 `auto-edit` 或 `yolo`。
- 在 `ManagedExtensionPermissionPolicy` 新增默认 fail-closed（`maxApprovalMode = "default"`）方法 `evaluateSubagentApprovalMode(Context, Pin, Publisher, String agentName, String declaredMode)`，返回 `SubagentApprovalDecision(policyVersion, maxApprovalMode, refusedReason)`，并由 `qwen.managed-agent.extensions.*` 下 4 个配置项驱动默认实现：
  - `subagent-approval-mode-enabled`（默认 `false`）
  - `subagent-approval-mode-allowed-actors`（默认空；精确 actor ID 或 `*`，始终复核当前 Workspace `OPERATOR` 权限）
  - `subagent-approval-mode-allowed-sources`（默认空；精确 `ManagedExtensionSource.id()` 或 `*`）
  - `subagent-approval-mode-max`（`default`、`auto-edit` 或 `yolo`，默认 `default`，启动时校验）
- 在 writer 鉴权的 `/skill-grants:query` 请求中扩展可选能力标记 `includeSubagents`（新版本 Harness 显式传 `true`，缺省为 `false` 以确保仅校验固定键集的旧 Harness 不会收到 `subagents`），并在响应中扩展可选 `subagents` 列表（为空或未传 `includeSubagents: true` 时省略；编译期限制每包最多 64 个子 Agent、单 Session 最多 2048 条授权），Hosted Harness 据此获取扩展子 Agent 的策略上限并在构建 `PublicChildLaunchSnapshot` 时写入计算后的生效 `approvalMode`。
- 在服务端加锁准入路径 `ManagedExtensionAgentLaunch.require`（由 `ChildSessionAdmissions` 调用）复算一致的生效模式：对于已声明 `approvalMode` 的子 Agent，拒绝任何高于服务端裁决结果的启动快照（`409 child_launch_snapshot_invalid`），同时允许更严格的快照（例如策略放宽前的客户端缓存）；未声明 `approvalMode` 的子 Agent 仍保持与 `parentMode` 严格一致。
- 子会话准入时将生效 `approvalMode` 持久写入 `ma_session.approval_mode` 与父会话启动信封，重连与崩溃恢复均严格保持同一生效模式。
- 在包准备阶段将声明了 `approvalMode` 的子 Agent 摘要写入 `ma_extension_package.permission_declarations_json`（不改动公开的 `ManagedExtensionPackageInspection` 结构），声明并协商 `subagent-approval-mode/1` Hosted Harness 能力（`HarnessFeature.SUBAGENT_APPROVAL_MODE`，依赖 `SESSION_EXTENSIONS`），在滚动升级期间若旧版 Hosted Harness 缺少该能力则于会话创建与扩展包安装阶段拒绝选择包含子 Agent `approvalMode` 声明的包。

### 不在本期范围

- 子 Agent 的 `permissionMode`、`hooks`、`mcpServers`、`skills`、`background`、`memory`、`executor`、`container`、`isolation` 字段仍保持拒绝。
- 公开策略 CRUD REST 接口或 WebShell 策略编辑 UI（上层宿主产品可通过自定义 `ManagedExtensionPermissionPolicy` Spring Bean 接入自身策略存储）。

## 验证与验收标准

1. 包含合法 `approvalMode`（如 `approvalMode: default`）子 Agent 的扩展包可正常编译和准备，非法值被编译期拒绝。
2. 父会话与工作空间策略均允许时，子会话按不高于该生效模式的模式准入；当父会话或工作空间策略不允许更高审批权限时，子会话被封顶且任何高于服务端计算模式的启动快照被服务端以 `409` 拒绝。
3. 未声明 `approvalMode` 的子 Agent 保持原有行为（继承父会话模式）。
4. 重连与恢复保留准入时持久化在 `ma_session` 与启动快照中的生效 `approvalMode`。

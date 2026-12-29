# S4.6 — Managed Provider 回归矩阵

[English](managed-provider-regression.md) | [简体中文](managed-provider-regression.zh-CN.md)

## 范围

本矩阵梳理 `9d8ed249d170` 的测试，另补一条 scratch 合成用例。[Provider 设计](2026-12-27-managed-provider-evidence.zh-CN.md)区分分配、交接和清理。[部署门禁](managed-deployment-evidence.zh-CN.md)针对宿主选定的单一部署，不认证物理落位。下列测试位于 `packages/managed-agent-server/verification`，不代表实测了四种部署。

## Broker 共用证据

- `DeploymentEvidenceTest`：证明缺失或不匹配时零创建。两个截止时间均不含端点。撤销后即使收到迟到更新也拒绝复用，但仍允许释放。拒绝读取还会清除缓存快照；只有严格更高的版本才能重新打开准入，即使时钟回退或重发当前版本。
- `DeploymentDispatchEvidenceTest.handoffAfterAuthorization`：V2/V3/V4 使用合成绑定和模拟传输。撤销后仅凭已有授权不能交接。`RuntimeMaintenanceRecoveryTest` 验证丢失绑定的旧代际拒绝与按代际清理。两者都不是逐个 Provider 的进程测试。
- `SpringDeploymentEvidenceTest.gatesFirstWarmAndReuseButNotDrain` 使用 `static`，不是 Local。

## Provider 矩阵

- **Local** — `DeploymentEvidenceTest.withdrawalAfterLocalPlaceholderAllowsSameSeedRetry` 模拟占位和同种子重试，不启动进程。另有 `DurableLocalProcessRuntimeProvisionerTest` 使用本地进程与存储验证原 Worker 接管，并由 `drainedStopTombstonesTheExactWorkerAndConfirmsItsExit` 验证原 Worker 墓碑与退出。退出不证明数据已擦除。
- **SSH** — `DeploymentEvidenceProviderTest` 使用 `SshRuntimeProvisioner`、模拟 bootstrap 和回环 HTTP。记录意图后撤销可阻止启动；更新证明后沿用句柄和种子。另有 `SshRuntimeInteropTest` 通过回环 SSH 验证 master 接管、执行、排空回执和 PID 退出，不是远端部署。
- **external-scratch** — 新增 `DeploymentEvidenceProviderTest.scratchExpiryDuringObservationDeniesReuseWithoutReplacingPlacement`，使用 `ExternalRuntimeProvisioner`、模拟客户端和模拟身份核验。缺证明时预期零次 provision，随后允许分配一次。在观察存活资源期间将时钟推进到撤销可信截止时间：即使返回 `RUNNING`，`warm` 也必须以 `runtime_deployment_evidence_required` 拒绝。更高版本快照应恢复原租约且不重新分配。另有 `ExternalRuntimeWorkerFaultGateTest` 使用 CLI Worker 和模拟分配器。释放或遗忘落位不等于排空停止回执。
- **external-workspace** — `DeploymentEvidenceProviderTest` 使用 `ExternalWorkspaceProvisioner`、模拟注册和客户端。分配调用前撤销仍保留句柄和种子供重试。`ExternalWorkspaceProvisionerTest` 覆盖原端点重连及满足条件时的排空。`RuntimeExternalWorkspaceDrainTest.withdrawalAfterAuthorizationStillDrainsWithoutReplay` 模拟不重放及 `detach → ack → stop → cleanup`。仅凭 Worker 回执无法证明宿主终止或数据已擦除。

## 验证边界

运行聚焦的 Provider、共用门禁测试及两套 Checkstyle。独立进程测试不证明真实基础设施上的门禁行为。真实签发方、远端落位、重新分配前的独立清理证明及持久数据保留仍需部署验证；本矩阵不启用共享等级。

# Runtime 恢复时的部署证明（S4.4）

[English](managed-recovery-evidence.md) | [简体中文](managed-recovery-evidence.zh-CN.md)

## 边界

对于 [C/D](2026-12-26-managed-provider-admission.zh-CN.md)，[分配](managed-deployment-evidence.zh-CN.md)与[调度](managed-dispatch-evidence.zh-CN.md)门禁已区分执行和观察。已保存的 `READY` 不是许可。新 Broker 必须核对原句柄并验证身份。会话检查后，取得挂载操作权期间准入证明仍可能失效。

## 决策

仅对 `ACQUIRE`，`RuntimeMountOperations` 取得操作权后，在普通或恢复路径重新接管挂载前，使用 Broker 注册表中可选的 `DeploymentEvidence.handoff`。仅同步调用与证明更新串行，不覆盖 Broker 的 `begin`、`finish` 或等待异步完成的时间。同步传输工作（含内部 SQL）可能延迟更新。拒绝时照常结束操作，不回滚声明栅栏、不退役会话、不授权替代资源。既有身份、权限和代际检查仍适用。

不改变首次分配、结果收集（包括恢复 Shell 轮询）、排空、停止和清理。不新增 SQL、RPC 或常驻资源，不改数据库结构或协议。保持默认不启用，不开放共享等级。

## 验收

基于合成 JDBC 状态重启。在取得挂载操作权期间撤销证明：两种接管均不得调用传输。更新证明后接管原代际，不创建 Worker。`UNKNOWN` 仅供观察。关闭准入后拒绝不同代际，清理失败保留占用；仅在写入方已停止且原目标清理成功后释放。夹具不能认证真实隔离；MySQL 和进程恢复须单独验证。

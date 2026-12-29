# Runtime 恢复时的部署证明（S4.4）

[English](managed-recovery-evidence.md) | [简体中文](managed-recovery-evidence.zh-CN.md)

## 边界

对于 [C/D](2026-12-26-managed-provider-admission.zh-CN.md)，[分配](managed-deployment-evidence.zh-CN.md)与[调度](managed-dispatch-evidence.zh-CN.md)门禁已区分执行和观察。已保存的 `READY` 不是许可。新 Broker 必须核对原句柄并验证身份。会话检查后，取得 SQL 挂载操作权期间准入证明仍可能失效。

## 决策

父片 Broker 在 SQL 挂载操作开始后、首次挂载、普通缓存会话重新挂载和已保存会话重新挂载交给传输层前的既有交接点复查证据。合入主干 `RuntimeMountOperations.reclaim` 重构后，该共享辅助方法接收 Broker 注册表并调用 `handoffDeployment`；S4.4 不新增第二层包装或构造字段。本片保留跨 Broker 重启回归覆盖和本设计记录。

结果收集（包括恢复 Shell 轮询）、观察、对已启动资源的排空、停止和清理，以及终端占用结算保留各自的独立权限；任何会创建或启动未启动资源的恢复步骤仍须当前有效证据。拒绝时照常结束挂载操作，不回滚声明栅栏、不退役会话、不授权替代资源。既有身份、权限和代际检查仍适用。除[调度证据](managed-dispatch-evidence.zh-CN.md)记录的交接锁内派发所有权读取外，不新增 SQL、RPC 或常驻资源，不改数据库结构或协议；保持默认不启用，不开放共享等级。

## 验收

基于合成 JDBC 状态重启。在取得 SQL 挂载操作权期间撤销证明：普通与恢复接管均不得发生挂载交接传输调用，声明栅栏必须保留。更新证明后接管原代际，不创建 Worker。`UNKNOWN` 通过既有对账覆盖保持仅供观察且不得重放。关闭准入后拒绝不同代际，清理失败保留占用；仅在写入方已停止且原目标清理成功后释放。夹具不能认证真实隔离；MySQL 和进程恢复须单独验证。

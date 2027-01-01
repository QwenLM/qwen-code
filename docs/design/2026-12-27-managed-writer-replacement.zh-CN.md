# S3.4：Managed Store 写入者替换

[English](2026-12-27-managed-writer-replacement.md) | [简体中文](2026-12-27-managed-writer-replacement.zh-CN.md)

## 覆盖缺口

[S3 提案](2026-12-26-managed-harness-session-ownership.zh-CN.md)区分会话归属与写入权。`ManagedSessionStoreIntegrationTest.fencesWritersAndReplaysExactTransactions` 已封存 A、授予 B 写入权并拒绝 A 迟到的轮次。仅凭令牌不同就可能解释该拒绝。只看最终修订号无法证明日志何时推进。

## 合成验收标准

仅扩展该 H2/MockMvc 用例。始终以原租户、Store 工作区和会话读取。比较封存前的已提交事务页与 B 接管后读到的页。分别在两次提交被拒的紧邻前后比较恢复头与事务页：一次是 A 的迟到轮次，另一次是 B 仅 `writerGeneration` 过期的相同轮次。第 2 代 B 必须以非重放方式追加到修订号 2，保留原事务，且下一条事务归属 B 的代际。已提交事务的精确重放不算新写入。

## 边界

`placementEpoch` 标识调度分配，`bootId` 标识进程启动实例，`writerGeneration` 标识 Store 写租约代际。这里只验证最后一项。Harness 已禁用。Store 作用域不能证明已注册工作区绑定。本测试不涉及调度归属、派发、进程恢复、MySQL 或混合版本兼容性。

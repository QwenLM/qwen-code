# S3.3 Java Harness 连接归属

[English](2026-12-27-harness-connection-ownership.md) | [简体中文](2026-12-27-harness-connection-ownership.zh-CN.md)

## 决策

按 [S3](2026-12-26-managed-harness-session-ownership.zh-CN.md)，`HarnessPoolConnector` 在打开通道前用已授权的租户和会话核对 placement。`PoolCall` 在重试时也保留可空的注册工作区 ID。配置的 Store 命名空间只是传输默认值，不证明注册绑定。

`QwenHostedHarnessConnector` 在连接前用已有会话读取结果核对该作用域，并将可空 ID 与租户、会话、调度 epoch 一起纳入两类缓存键。通道已按实例和启动 ID 隔离。被动加载沿用既有授权，不授予写入权。

## 限制与验收

不新增读取、进程，不改数据库结构或协议。placement 不证明存储身份、工作区代际或写入者代际。工作区授权与 Store 写入者校验保持独立，启动 ID 和 epoch 均不证明写租约。本切片不判定历史残缺记录。

使用合成连接器夹具验证绑定与未绑定缓存复用、另一副本被动连接、作用域一致性及 epoch 隔离。不据此声称真实 Store 写入或恢复已验证。

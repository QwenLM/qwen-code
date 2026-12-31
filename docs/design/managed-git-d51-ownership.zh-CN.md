# D51：LOCAL Clone 冷启动所有权

[English](managed-git-d51-ownership.md) | [简体中文](managed-git-d51-ownership.zh-CN.md)

## 缺口与范围

[D48](managed-git-d48-wiring.zh-CN.md) 甚至可能在订阅成功前关闭所有权。关闭、超时、进程消失均不能证明已经静止。D51 仅提供内部 SQL 消费和清单编码，不提供 RestartFence、Bean、公开 API 或通道。Clone 保持关闭。

## 存储与决策

V22 保留 Batch 4 文本收窄（#23351），V23 保留会话导入（#22497），V25 保留禁用 Skills（#23401），V26 保留直接模型选择（#23385，主干跳过了 V24）。非兼容 V27 和 ManagedSchemaContract 为每个专用权威库新增固定闸门（域 1）和只追加的认领历史；V27（由未发布的 V24/V26 草稿改号）保持在所有已发布迁移之上，避免 Flyway 出现乱序迁移。旧写者不能忽略闸门。迁移预置零代，无许可。丢行不重建。改变租户、actor、启动、主机、策略或磁盘均不改变锁。

CloneOwnership 在独立托管事务内锁闸门（显式 READ COMMITTED、30 秒超时、拒绝外层事务），检查历史最高代次与精确一次性许可，插入严格递增的正代次及唯一实例（1–256 个 UTF-8 字节，非空白），同时推进闸门并清空许可。CHECK 约束固定 `domain_id` 为 1；`CloneInventoryDigest` 对空值或非法元组抛 `IllegalArgumentException` 拒绝。仅提交后返回成功。包括提交回包丢失在内的任何不确定性都拒绝授权；已消费认领永不续用或释放。

## D52 边界

仅在独立离线置备或完整清算后，D52 才能在同一闸门锁下核对预期前任及历史，为唯一已验证后继将空的 `approved_digest` 置为 `CloneOwnership.approval(previousGeneration, generation, instanceId, CloneInventoryDigest.of(inventory))`。config 适配器将已验证元组传给持久层，只有 `consume(generation, instanceId, digest)` 返回 true 才可继续。false 或异常均拒绝。用 ManagedSchemaKeys.key 依次编码版本标签、Binding 和 Expected 按声明顺序的所有字段（规范 Linux 路径、十进制整数、UUID 文本）。摘要绑定身份，不证明来源。此处没有生产签发代码。冻结旧写者直至消费完成，不支持在线交接。D52 负责事务排空、作业及磁盘核验、持续失权通知和适配 D48。D52 若在消费事务内执行清算，将共享这 30 秒事务超时预算；更大批次应单独设定显式预算。外部权威必须保证物理映射唯一、防回滚并保护历史；SQL 无法单独识别整库恢复。

## 验收与待办

在 H2 和 MySQL 8.4 核验新库、V23 → V27 和 V26 → V27 升级保留会话导入、禁用 Skills 和直接模型选择、V21 拒绝 V22、V22 拒绝 V23 以及旧库（V23/V25/V26）拒绝 V27、并发连接、提交后重启、代次回退、A→B→A、清单替换和缺许可。最多一名消费者成功。真实进程失联、数据库排空和独立证据仍待集成验证。

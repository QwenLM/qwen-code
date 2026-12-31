# D64：LOCAL Clone 离线 MySQL 观测

[English](managed-git-d64-mysql.md) | [简体中文](managed-git-d64-mysql.zh-CN.md)

## 缺口与边界

[D52](managed-git-d52-drain.zh-CN.md) 串行化消费，但并未覆盖所有发布者。D60 中已锁账户仍能通过既有连接写入。D64 仅处理 D56 的数据库部分。Java 21 `CloneMySqlDrainProbe` 和测试仅位于 `verification`。不集成 Rust 监督、不改 Spring 装配、不迁移、不清理、不变更权限、不中断连接、不实现 Witness。Clone 保持禁用。

## 观测

在 MySQL 8.4 专用实例上使用一条全新直连的 Connector/J 观察连接。固定外部指定的实例 UUID、库名、全局及会话 READ-COMMITTED、自动提交、Performance Schema 和 [V27](../../packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V27__clone_ownership.sql) 域 1 的关闭闸门。结束时复核身份及连接号。要求能看到观察者自身且线程实例丢失计数为零。要求 `mysql.user` 至少存在一个精确匹配的旧登录名，且所有主机变体均已锁定；这不能排除代理或其他账户。不尝试旧凭据。

分别报告其他所有前台会话（含空闲）、全部 InnoDB 事务和数据锁，以及 `XA RECOVER` 是否发现已准备分支。不按当前库过滤，不把事务关联到存活线程。顺序读取可能滞后、包含无关活动或漏掉状态变化。错误、缺行、警告及可见性不明均不能证明不存在。只输出固定标签；即使看似静止也返回 `HOLD` 和非零退出码。

## 验收与待补证据

待真实隔离 MySQL 8.4 验证：分别改变登录锁、空闲会话、未提交写入、已分离的准备态 XA、可见性权限和目标实例。要求信号独立、回滚后仍不授权。另跑聚焦 JDBC 回归；模拟不能证明数据库行为。

独立权威方仍须认证完整写者与重连清单、持续至消费完成的隔离与前任永久隔绝、无过滤的可见性、提交及回滚结束和防回滚实例历史。须将物理对账和两代认领绑定到新鲜 challenge，监视失联即撤权。快照或进程退出均不能替代该权威方。保证的提供方仍待确定。

# D64：LOCAL Clone 离线 MySQL 观测

[English](managed-git-d64-mysql.md) | [简体中文](managed-git-d64-mysql.zh-CN.md)

## 缺口与边界

[D52](managed-git-d52-drain.zh-CN.md) 串行化消费，但并未覆盖所有发布者。D60 中已锁账户仍能通过既有连接写入。D64 仅处理 D56 的数据库部分。Java 21 `CloneMySqlDrainProbe` 和测试仅位于 `verification`。不集成 Rust 监督、不改 Spring 装配、不迁移、不清理、不变更权限、不中断连接、不实现 Witness。Clone 保持禁用。

## 观测

在 MySQL 8.4 专用实例上用同一观察账户建立两条并发连接。两条连接的连接号须不同。固定外部指定的实例 UUID、库名、全局及会话 READ-COMMITTED、自动提交、Performance Schema 和 [V27](../../packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V27__clone_ownership.sql) 域 1 的关闭闸门。观察者须能读取目标库的闸门、`mysql.user` 和相关 Performance Schema 表。

探针在 [`performance_schema.threads`](https://dev.mysql.com/doc/refman/8.4/en/performance-schema-threads-table.html) 中确认第二条连接可见。有该表的 `SELECT` 权限就能看到其他用户的线程，因此这一步无法证明观察者持有 `PROCESS`。读取 [`information_schema.innodb_trx`](https://dev.mysql.com/doc/refman/8.4/en/information-schema-innodb-trx-table.html) 需要 `PROCESS`。探针还用 `SHOW GRANTS` 预检全局 `XA_RECOVER_ADMIN`，MySQL 在执行 [`XA RECOVER`](https://dev.mysql.com/doc/refman/8.4/en/xa-statements.html) 时会自行检查该权限。在 MySQL 8.4.11 上，缺少 `PROCESS` 时读取 `innodb_trx` 报错 1227，缺少 `XA_RECOVER_ADMIN` 时直接执行 `XA RECOVER` 报错 1401。预检失败或查询被拒绝均返回 `HOLD UNKNOWN`。

把精确匹配的旧登录名在各 Host 变体上的状态报告为 `MISSING`、`NOT_ALL_LOCKED` 或 `ALL_LOCKED`。该标签不能排除代理或其他账户重连。统计其他前台会话（含空闲连接）时，按连接号排除探针的两条连接，按线程 `NAME` 排除 `thread/sql/event_scheduler` 和 `thread/sql/compress_gtid_table`。客户端可以使用 `event_scheduler` 或 `system user` 作为登录名，因此不能按用户名排除。其他未知前台线程保守计为活动。

分别报告是否能看到任何 InnoDB 事务、数据锁以及 `XA RECOVER` 中已准备的分支。不按当前库过滤，不把事务关联到存活线程。采样两次，账户标签、闸门代次、修改时间、连接号和四项信号均须一致。第二次采样后复查全局 `XA_RECOVER_ADMIN` 授权。这些读取发生在不同时刻，样本只覆盖自己的窗口。两次读取之间闸门短暂开启可能无法发现。UUID 和库名也能匹配数据目录副本。

只输出固定标签。即使看似静止也返回 `HOLD` 和非零退出码。权限未证明、警告、缺行或查询失败均返回 `HOLD UNKNOWN`；绝不尝试旧凭据。

## 验收与待补证据

2026-12-31 使用一次性 MySQL 8.4 实例和 CA 签发的 localhost 证书在本地验证。只有探针和两个内部守护线程时，探针报告 `sessions=false`。分别用 `ordinary`、`event_scheduler` 和 `system user` 登录，锁定账户后保持连接空闲，三次均得到 `sessions=true`。其他用例覆盖未提交更新与已分离准备态 XA 并存、`PROCESS` 与 `XA_RECOVER_ADMIN` 的四种权限组合及单个 Host 解锁。每次均输出 `HOLD` 或 `HOLD UNKNOWN` 并以 2 退出。目标实例替换、代理、采样期间实时变化、认证前的连接、复制或事件调度写者、宿主级冻结仍未实测。

独立权威方仍须认证完整写者与重连清单、持续至消费完成且覆盖整个窗口的无过滤可见性、前任永久隔绝、提交与回滚结束和防回滚实例历史。须将物理对账和两代认领绑定到新鲜 challenge，监视失联即撤权。快照或进程退出均不能替代该权威方。保证的提供方仍待确定。

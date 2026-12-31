# D64：LOCAL Clone 离线 MySQL 观测

[English](managed-git-d64-mysql.md) | [简体中文](managed-git-d64-mysql.zh-CN.md)

## 缺口与边界

[D52](managed-git-d52-drain.zh-CN.md) 串行化消费，但并未覆盖所有发布者。D60 中已锁账户仍能通过既有连接写入。D64 仅处理 D56 的数据库部分。Java 21 `CloneMySqlDrainProbe` 和测试仅位于 `verification`。不集成 Rust 监督、不改 Spring 装配、不迁移、不清理、不变更权限、不中断连接、不实现 Witness。Clone 保持禁用。

## 观测

在 MySQL 8.4 专用实例上用同一观察账户建立两条连接。固定外部指定的实例 UUID、库名、全局及会话 READ-COMMITTED、自动提交、Performance Schema 和 [V27](../../packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V27__clone_ownership.sql) 域 1 的关闭闸门。可见性必须被证明而非假定：观察者须能在 `performance_schema.threads` 中看到第二条连接（没有 `PROCESS` 时 MySQL 会静默隐藏其他所有线程）；`SHOW GRANTS` 须含全局 `XA_RECOVER_ADMIN` 或 `ALL PRIVILEGES ON *.*`（否则 `XA RECOVER` 只静默返回调用者自己的分支）。观察者还需对 `performance_schema` 和 `mysql.user` 具备 `SELECT`；读取被拒绝即视为观测失败。

把精确匹配的旧登录名在各 Host 变体上的状态报告为 `MISSING`、`NOT_ALL_LOCKED` 或 `ALL_LOCKED`；该标签是证据而非前置条件，也不能排除代理或其他账户。分别报告是否能看到其他前台会话（含空闲）、任何 InnoDB 事务或数据锁、以及 `XA RECOVER` 中已准备的分支，并排除探针自己的两条连接，以及没有客户端用户或身份为 `event_scheduler`/`system user` 的服务器内部线程。不按当前库过滤，不把事务关联到存活线程。两次采样须得到相同的账户标签及相同的闸门代次、修改时间和连接号。这些读取发生在不同时刻，样本只覆盖自己的窗口；UUID 与库名校验同样匹配数据目录副本，而不只是原实例。

只输出固定标签。即使看似静止也返回 `HOLD` 和非零退出码。权限未证明、警告、缺行或查询失败均返回 `HOLD UNKNOWN`；绝不尝试旧凭据。

## 验收与待补证据

2026-12-31 已在一次性 MySQL 8.4（CA 签发的 localhost 证书）上实测：静止实例；同一实例上存在锁前空闲登录、未提交更新与已分离准备态 XA；缺 `PROCESS` 的观察者；缺 `XA_RECOVER_ADMIN` 的观察者；单 Host 解锁。每次均输出独立的 `HOLD` 或 `HOLD UNKNOWN` 标签并退出 2；聚焦 JDBC 回归通过。目标实例替换、代理、采样期间实时的账户或闸门变化、宿主级写者冻结仍未实测，模拟也不能证明数据库行为。

独立权威方仍须认证完整写者与重连清单、持续至消费完成且覆盖整个窗口的无过滤可见性、前任永久隔绝、提交与回滚结束和防回滚实例历史。须将物理对账和两代认领绑定到新鲜 challenge，监视失联即撤权。快照或进程退出均不能替代该权威方。保证的提供方仍待确定。

# Managed 数据库规约

[English](2026-11-02-managed-schema-conventions.md) | [简体中文](2026-11-02-managed-schema-conventions.zh-CN.md)

## 范围

按照《阿里巴巴 Java 开发手册（黄山版）》的 MySQL 规约整理共享的发布前 V1 数据库基线。
Server 和 Broker 必须继续在 MySQL 8.4 与 H2 上初始化和校验同一套数据库。
物理删除及保留期策略不在本次修改范围内。

参考来源为[官方黄山版手册](<https://github.com/alibaba/p3c/blob/6c59c8c36ecd8722c712d5685b8c3822c1c8b030/Java开发手册(黄山版).pdf>)
中印刷页码 32–35 页的 MySQL 章节。

## 决策

- 每张表以无符号自增 `id` 作为主键，业务键保留为唯一键，列顺序和排序规则不变。
  `ma_session` 和 `ma_tenant_guard` 按业务键协调各自的行：在这两张表上无条件 upsert 会经由二级唯一键命中重复，
  这一检查会加 next-key 锁，并在 `REPEATABLE READ` 下在 `PRIMARY` supremum 上留下锁，阻塞无关 Session、租户及锁域。
  因此取锁时先按业务键加锁（`SELECT … FOR UPDATE`），仅在行缺失时执行
  `INSERT … ON DUPLICATE KEY UPDATE` 并再执行一次确认性的 `SELECT … FOR UPDATE`，持有的行只有记录锁。
  在 `READ COMMITTED` 下，缺失行的加锁读不会产生间隙锁，并发首次创建时的重复键 upsert
  直接获取排他锁而不触发 `S → X` 锁升级。由于 InnoDB 对二级唯一索引执行重复键检查时，
  即便在 `READ COMMITTED` 下仍会在冲突记录及其前置间隙上排队申请 next-key 锁，
  `ma_tenant_guard.guard_domain` 使用 `'placement'` 与 `'publication'` 并保持标准升序的
  `uk_ma_tenant_guard_business_key (tenant_id, guard_domain)`（不依赖降序索引，兼容上游 DMS
  建表规范）。在升序 `utf8mb4_bin` 下 `'placement'` 天然排在 `'publication'` 之前，
  与全局先 placement 后 publication 的加锁顺序一致；持有 `'placement'` 的事务随后插入
  `'publication'` 时会落在该记录之后，避免在冲突前置间隙死锁，从而保持无关租户与并发首次创建
  无间隙锁阻塞和死锁（[#21129](https://github.com/QwenLM/qwen-code/issues/21129)）。
  业务身份、租户范围、幂等及防止旧执行者写入的检查继续使用业务键。
- 沿用现有 `gmt_create`、`gmt_modified` 命名及所有毫秒时间字段。
  应用时钟、租约截止时间及有序分页依赖现有时间戳约定。不新增重复时间字段。
  数据库生成的行 ID 不进入领域投影和 CSI 证据。
- 布尔字段采用 `is_` 命名及无符号微整型。保留可空标志的可空性、派生标志的计算方式。
  同步调整 SQL 消费者和行数据的布尔解码；序列化 API 及日志载荷的字段名保持原样。
  用范围检查在两种数据库上保留 0/1 值域，避免 H2 对常量 `IN` 列表的优化依赖初始化连接。
- 非负计数、版本、代次、大小及序号使用无符号整数声明。
  MySQL 校验覆盖所有整数类型的符号属性。H2 忽略无符号存储范围，因此仍需真实 MySQL 验证。
  保留非负 CHECK 约束用于 H2。MySQL 和 MariaDB 每条连接的会话 `sql_mode` 必须包含
  `STRICT_TRANS_TABLES` 或 `STRICT_ALL_TABLES`，让普通的越界无符号写入被拒绝，而不是被截断；
  `IGNORE` 写入仍可能把这类错误降级为警告。
- 普通索引使用 `idx_` 前缀，唯一约束使用 `uk_` 前缀。
  MySQL 始终将主键索引显示为 `PRIMARY`；DDL 在支持时为主键约束声明表内唯一的 `pk_` 名称。
- 移除数据库外键。现有应用准入、所有权及事务检查继续控制关联写入。
  保留原父子身份索引和业务唯一约束。
- 固定宽度 SHA-256 字符串使用 `CHAR`。多个命名空间存储不同摘要格式的共享回执和操作摘要列，
  继续使用变长类型。
- 短判别字符串保留完整索引：覆盖查询和有序查询需要完整值，截短会丢失信息。
  较长的主机身份查询使用有界前缀。通过 MySQL 可执行注释声明前缀，H2 使用对应完整列索引。

## V3 索引命名

`V3__managed_index_names.sql` 替换冻结基线中的四个普通索引。
索引列、列顺序和唯一性保持不变。MySQL 和 H2 共用同一份 SQL。
先建好四个新索引，再删除旧索引，确保迁移期间各项查询始终有索引可用。
新旧索引同时存在时 MySQL 8.4 会报告 1831 警告，迁移完成后只保留新索引。

| 表                   | 原索引名                            | 新索引名                          |
| -------------------- | ----------------------------------- | --------------------------------- |
| `ma_journal_pack`    | `ix_ma_journal_pack_through`        | `idx_ma_journal_pack_through`     |
| `ma_journal_pack`    | `ix_ma_journal_pack_state`          | `idx_ma_journal_pack_state`       |
| `ma_runtime_binding` | `qwen_runtime_harness_bindings_idx` | `idx_ma_runtime_harness_bindings` |
| `ma_runtime_binding` | `qwen_runtime_storage_bindings_idx` | `idx_ma_runtime_storage_bindings` |

有版本历史的库由 Flyway 在升级前校验已应用的迁移，应保留旧索引直至 Flyway 执行。
对于无 Flyway 历史的外部托管库，先完成 V2，在启动新版前建好新索引，
等旧版 Server 和 Broker 实例全部下线后再删除旧索引。
如果库仍无版本历史，重启旧版前需恢复原索引名。若 Flyway 已记录 V3，
即使恢复原索引名，V2 Server 也会拒绝该版本，应前向修复或恢复兼容的数据库快照。

在 MySQL 8.4 和 H2 上验证从 V2 升级及新建库，核对索引列顺序，
并确认 MySQL 的普通索引全部以 `idx_` 开头。

## 数据库校验

V1 基线的摘要由 `ManagedSchema.FROZEN_V1_SHA256` 固定。在 Managed Agent 首次正式发布前，
原地修改 V1 时需同步重新固定该摘要，并重建基于旧 V1 创建的开发数据库；有序的 `V2+` 迁移继续按顺序应用在
V1 之上，不改写既有迁移历史。
校验必须拒绝缺失的行 ID、错误的主键或业务唯一键、缺少自增行为、错误的整数类型或符号属性，
以及变化的索引前缀。继续拒绝旧版、包含其他业务对象以及结构不完整（缺表、缺列、缺键或缺索引）的数据库。

外部建表工具可能省略部分或全部 `CHECK` 约束。启动和预检允许缺少这些约束，且不会自动补建。
如果存在与基线同名的约束，仍要求其已启用且定义可读，并按对应数据库引擎的既有规则比较表达式。
按基线新建的数据库仍包含全部约束。缺少某条约束时，数据库不会强制执行相应的规则。
由于启动会接受缺少基线约束的数据库，后续迁移在 MySQL 8.4 上不得假定基线 `CHECK` 必然存在而无条件执行
`ALTER TABLE ... DROP CONSTRAINT`（MySQL 8.4 不支持 `DROP CONSTRAINT` / `DROP CHECK IF EXISTS`）；
若无约束库需跨越无条件删除缺失约束的迁移，应先补齐该约束或由外部工具完成 DDL 升级。

Server/Broker 共享准入和校验入口，在写入结构前拒绝非严格模式或非 `READ COMMITTED` 的
MySQL 或 MariaDB 会话。应用连接行为由会话设置决定，因此允许全局默认值为非严格模式或
`REPEATABLE READ`。所有受管连接池（standalone、内嵌与维护工具）以及 standalone `--check`
预检都会为每条新建的 MySQL 或 MariaDB 物理连接（包括重建连接）追加 `STRICT_TRANS_TABLES`
（保留其他会话模式）并设置 `READ COMMITTED` 事务隔离级别。这样应用无需修改共享实例的全局设置。
依赖快照一致性的只读路径以及依赖间隙锁的回收器按事务显式固定 `REPEATABLE READ`。
自定义 DataSource 调用方仍负责为每条连接初始化严格模式和 `READ COMMITTED`，并在整个运行期间保持；
启动检查不控制之后的模式或隔离级别变更。连接池配置不修改全局 SQL 设置。
MariaDB 现有的全局及会话 CHECK 执行要求继续保留。

## 验证与验收

- 在新建 H2 和临时 MySQL 8.4 数据库上验证 Broker、Flyway 初始化、重复校验、行 ID 生成行为。
- 独立验证全部 38 张表生成的 ID 均唯一，每张表都以 `id` 为主键，各业务键按原列顺序保持唯一。
  原生并发检查须验证同键互斥、不同锁域/租户/Session 互不阻塞、并发首次创建、等待后可见已提交迁移栅栏、
  SSH 目录重叠仲裁、发布锁顺序及有界生命周期完成。修复版本通过必需原生门禁前，原失败仍保留为未解决。
- 验证重复业务身份仍被拒绝，标志值及可空性保持一致，代表性的 Server/Broker 存储仍能读写更名后的列。
- 检查快照和投影约定、结构偏移拒绝行为，以及相关队列、发布、调度、Workspace 和 Runtime 消费者。
- 验证启动和预检允许已有库省略部分或全部基线 `CHECK` 约束且不自动补建，
  同时仍拒绝同名约束被停用、定义不可读或表达式偏移（包括同表存在其他缺失约束的场景）。
- 在初始化或校验前拒绝非严格的会话模式和非 `READ COMMITTED` 会话隔离级别，不查询全局 SQL 默认值。
  在 MySQL 的两种严格模式下验证普通负数无符号写入被拒绝。
- 在临时 MySQL 8.4 实例上，即使连接 URL 请求非严格模式和 `REPEATABLE READ` 会话，仍验证同时借出的连接
  及物理连接终止后的替代连接同时具备 `STRICT_TRANS_TABLES` 和 `READ COMMITTED`，保留其他模式，且不改变
  全局设置。测试禁用 Connector/J 自动补严格模式的行为，确保严格模式和隔离级别来自连接池初始化。
  验证 H2 内嵌模式及现有 MariaDB CHECK 执行拒绝行为保持有效。
- 在模块共享验证预算内运行针对性的本地 Maven 检查；将全量测试及原生进程验证缺口交给 CI 并明确记录。

上述检查及必需 CI 门禁通过前，验收仍待完成。
行结构变化、移除外键及 CSI 字段名调整，遵循现有发布前策略，需要全新安装开发环境。

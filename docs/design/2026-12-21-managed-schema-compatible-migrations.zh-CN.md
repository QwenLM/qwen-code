# Managed Schema 兼容迁移

[English](2026-12-21-managed-schema-compatible-migrations.md) | [简体中文](2026-12-21-managed-schema-compatible-migrations.zh-CN.md)

状态：已实现。日期：2026-12-21。

## 问题与现状

Managed Agent server 只在启动时检查一次数据库。Flyway 路径
（`ManagedSchemaConfiguration`）、嵌入式 starter 与 Broker 路径
（`ManagedSchema.initialize` / `ManagedSchema.validate`），以及升级命令
`--check` 的 database 一行（`ManagedAgentPreflight.schemaCheck`），共用两道拒绝：

1. **版本拒绝。** 只要 `flyway_schema_history` 记录了本发行版没有的版本，启动就以
   `Database schema version N is newer than or unsupported` 失败；`--check`
   把同样的情况报为 FAIL。
2. **结构完全一致。** 迁移完成后，库里的表必须恰好是目标表，每张目标表的列也必须恰好是目标列。

两者叠加，导致旧构建在任何更新的库上都无法启动，即使新迁移只加了旧代码根本不读的东西。V7 就是例子：
它只给 `ma_turn` 和 `ma_tool_execution` 各加了一个可空的诊断列，V6 构建仍然拒绝 V7 的库。后果：

- 回滚二进制，或部署从旧 release 分支构建的 hotfix，都必须恢复数据库备份，升级之后写入的数据全部丢失。
- 多副本部署滚动升级期间，旧副本一旦重启就会反复重启；而一直在运行的旧副本从不重新检查。

## 目标与范围

### 范围内

- 让迁移作者声明某个迁移不会让任何更早的构建失效，并让旧构建在这样的库上不迁移直接启动。
- 对未声明的更新迁移、失败的迁移、没有 history 的库、结构漂移、迁移只跑了一半、checksum 不一致，
  保留现有的全部拒绝。
- Flyway 路径、嵌入式 starter 与 Broker 路径、`--check` 的 database 一行使用同一条规则。

### 范围外

- 结构变更。不新增表、列或迁移，也不重命名已有迁移文件。
- 从结构差异推断兼容性。兼容性由作者声明。
- 升级命令中 release 级别的 `version` 一行，它仍把安装旧 release 当作恢复备份处理。
- 本变更之前发布的构建。它们仍然拒绝更新的库。

## 设计

### 标记

迁移文件名在版本分隔符之后以 `compat_` 开头即声明为兼容，例如 `V8__compat_add_turn_note.sql`。
Flyway 从文件名得到描述 `compat add turn note` 并存入 `flyway_schema_history.description`，
因此旧构建不需要认识这个新迁移，直接从库里就能读到声明。未加标记的迁移一律视为不兼容，
所以漏加标记只会让回滚被拒，永远不会错误放行。

带标记的迁移承诺：**在它之前能运行的每一个构建，在它之后仍然能运行。** 每个带标记的迁移都相对于
它之前的状态做出这一承诺，所以连续多个带标记的迁移叠加后承诺依然成立。

### 放行规则

`ManagedSchemaCatalog.newerMigrationsCompatible(connection, latestVersion)` 只在同时满足以下条件时为 true：

- `flyway_schema_history` 存在；
- 其中至少记录了一个比本发行版最新迁移更新的版本；
- 每一条这样的记录都执行成功，且描述以 `compat ` 开头。

只要有一条更新的失败记录、更新的 baseline 记录、未标记的更新迁移，或 history 中存在无法解析的版本或未识别的无版本行（例如可重复迁移 `R__*.sql`），结果就是 false；Flyway 自身的成功 `SCHEMA` / `TABLE` 元数据行以及不高于本发行版最新版本的 baseline 记录会被忽略。

| 构建看到的库状态                 | 结果                                         |
| -------------------------------- | -------------------------------------------- |
| 没有比构建更新的版本             | 现有行为：执行待迁移脚本，然后做完全一致校验 |
| 有更新版本，全部带标记且执行成功 | 不迁移直接启动，按超集校验，打一条 WARN      |
| 任一更新版本未标记或失败         | 拒绝，与现在相同                             |
| 更新的库但没有 Flyway history    | 拒绝，与现在相同（完全一致校验）             |

### 超集校验

规则放行更新的库时，结构校验对构建认识的表、列、键、索引、生成列和 CHECK 约束保留全部检查，只容忍：

- 名字以 `ma_` 开头的多余表（视图和其他名字仍然失败）；
- 已知表上多出的列，但必须可空或有可用默认值，保证旧构建的 INSERT 仍能成功。多出 `NOT NULL` 且无可用默认值（包括 H2 上显式的 `DEFAULT NULL`，但仍放行字符串常量 `DEFAULT 'NULL'`）的列会以
  `Managed schema column added by a newer migration must be nullable or have a default` 失败。

多余的索引和 CHECK 约束本来就被容忍。

### 使用方

- `ManagedSchemaCatalog.validatePreMigrationCatalog` 放行带标记的更新版本及其新增的 `ma_` 表，并返回是否放行。
- `ManagedSchemaConfiguration.requireSupportedAppliedVersions` 在放行时跳过 `FUTURE_SUCCESS` 记录。
  Flyway 默认的 `ignoreMigrationPatterns`（`*:future`）已经让 `migrate()` 不执行任何东西即可通过。
- `ManagedSchema.validate` 和 `ManagedSchema.initialize` 复用枚举表时得到的 history 存在信息：
  无 history 的库不读 history，直接做完全一致校验；有 `flyway_schema_history` 的库会独立检查未来版本，
  即使结构校验能通过（例如仅新增索引的未标记迁移或失败的未来迁移）也一律拒绝；
  当所有更新迁移均带标记且执行成功时，直接按超集校验一次并打一条 WARN。
  Flyway 路径迁移后的校验也经过 `ManagedSchema.validate`。
- `ManagedAgentPreflight.schemaCheck` 遇到更新版本全部带标记的库时，在只读 Flyway 校验（忽略 `*:future`）与
  `ManagedSchema.validate` 均通过后报 WARN，其余情况仍报 FAIL。

### 作者规则

只有同时满足以下条件的迁移才能加标记：

- 只新增表、可空或有默认值的列、非唯一索引；
- 不删除、不重命名、不改类型，也不在已有列上新增 `UNIQUE` 键或 CHECK；
- 新构建写入的数据能被旧构建安全地忽略。例如旧构建会无视的 fence 列，就使迁移不能加标记；
- 新构建能处理旧构建写入、新列为 NULL 或默认值的行。

## 约束与风险

- 保护从包含本变更的构建开始。本变更之前发布的构建遇到任何更新的库仍会拒绝。
- 已有迁移文件不能改名，否则已执行过它们的库在 Flyway 校验时会报描述不匹配。
- 标错标记时，启动校验（以及待发布带标记迁移后的契约测试）会拦下缺失/被删的表和列、已有列类型或可空性变更、非 `ma_` 表，以及无可用默认值的新增 `NOT NULL` 列；已有列上额外新增的 `UNIQUE` 键或 `CHECK` 约束，以及语义层面（旧构建忽略新数据）依赖 review。
- 正在运行的旧副本仍然不会重新检查。带标记的迁移恰好就是这些副本可以继续运行的那一类。

## 验证计划

- H2 测试，使用发布的迁移链加一个合成的 `V8`（位于 `ManagedSchemaCompatibleMigrationTest`）：
  - 带标记的 `V8` 让当前构建不迁移直接启动，覆盖 Flyway 路径和 `ManagedSchema.initialize`；
  - 同一个 `V8` 去掉标记后被拒；
  - 执行失败的带标记 `V8` 被拒；
  - 带标记的 `V8` 之后跟一个未标记的 `V9` 被拒；
  - 带标记但新增 `NOT NULL` 无默认值列（以及 H2 上的 `NOT NULL DEFAULT NULL`）的 `V8` 被拒，
    同时 `NOT NULL DEFAULT 'NULL'` 字符串常量被放行；
  - 带标记但新增非 `ma_` 表的 `V8` 被拒；
  - 带标记但删除已有列或已有表的 `V8` 被拒；
  - 未标记且仅新增普通索引或 `UNIQUE` 索引的 `V8` 在嵌入式 `ManagedSchema.initialize` / `validate` 路径同样被拒；
  - 兼容 `V8` 旁的 Flyway `SCHEMA` 创建行会被忽略，而未识别的无版本/可重复迁移行在启动、嵌入式校验和预检路径均被拒；
  - 即使存在带标记的更新迁移，缺失的已发布迁移（`MISSING_SUCCESS`）仍被拒；
  - 同一个带标记的 `V8` 在没有 Flyway history 的情况下应用，被拒。
- 契约测试：用 Flyway 逐个应用发布链中带标记的迁移，并用它之前的前缀做校验。
- `ManagedAgentPreflightTest` 覆盖 WARN 和 FAIL 两种结果，包括兼容 `V8` 库上已发布迁移 checksum 被篡改的 FAIL 场景。
- `ManagedSchemaCompatibleMigrationMySqlIT` 在 MySQL 8.4 上重复放行与拒绝，列默认值来自 Connector/J 元数据。

## 验收标准

- 包含本变更的构建，在更新迁移全部带兼容标记的库上启动，不执行 DDL，不写 history。
- 对未标记、失败或没有 history 的更新库，“问题与现状”中列出的每一道拒绝仍然生效。
- `--check` 把放行的情况报为 WARN，把拒绝的情况报为 FAIL。
- 现有的 schema、preflight 和本地 H2 迁移测试仍然通过。

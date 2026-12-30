# Managed Schema 大文本字段审计与 `TEXT` 支持

[English](2026-12-30-managed-schema-large-text-audit.md) | [简体中文](2026-12-30-managed-schema-large-text-audit.zh-CN.md)

状态：已提议并完成第 1 批（`V18`）、第 2 批（`V19`）、第 3 批（`V20`）与第
4 批（`V22`）实现。日期：2026-12-30。Issue：
[#23252](https://github.com/QwenLM/qwen-code/issues/23252)。

## 问题与现状

截至 Schema `V17`，Managed Agent 表结构在 **30 张表中声明了 56 个 `LONGTEXT`
字段**。小容量受限配置（例如 8 KiB 的权限规则和 8 KiB 的 Shell 环境变量）与
多消息队列快照、侧查询私有历史共享同样的 4 GiB 字段声明。

由于 MySQL 的 `LONGTEXT`、`MEDIUMTEXT` 和 `TEXT` 均为变长类型，仅收窄列类型
声明**并不意味着明显的磁盘空间节省**。本工作的目标是建立显式存储字节上限，
使 MySQL 严格模式能够拦截异常超大写入，并让维护者直接从 DDL 中看到字段的设
计容量边界。

在本次改动前，缩容存在三个技术阻塞：

1. **共享 Schema 工具尚未支持 `TEXT`。**
   `ManagedSchemaDdlParser.SUPPORTED_TYPES` 与
   `ManagedSchemaCatalog.compatibleType` 未包含 `TEXT`，且
   `ManagedSchemaCatalog.validateColumns` 仅对 `LONGTEXT`、`MEDIUMTEXT`、
   `MEDIUMBLOB` 和 `LONGBLOB` 执行 `>= 1,048,576` 的容量下限和精确 MySQL
   `TYPE_NAME` 校验。仅修改数据库列类型会导致 Server 与 Broker 无法启动。
2. **缺少编码后的字节上界核验，且存在 64 KiB 边界 1 字节差。**
   MySQL `TEXT` 最大为 **65,535 字节**，`MEDIUMTEXT` 最大为 **16,777,215 字
   节**。多个字段（如 `ma_message.parts_json`、`ma_public_event.text`、
   `ma_runtime_binding.resource_handle_json`）当前允许恰好 **65,536 字节**，
   直接改为 `TEXT` 会出现 1 字节缺口。另有字段会因 JSON 转义（`"`/`\` 最多
   2×，C0 控制字符 `\u00XX` 最多 6×）、多字节 UTF-8（单码点最多 4 字节）、
   `null` 删除项或 `SecretProtector` 密文编码而膨胀。
3. **缺少存量超限行的迁移前护栏。**
   MySQL 中每条 `ALTER TABLE` 都会隐式提交，而 H2 将 `TEXT` 映射为宽
   `CHARACTER VARYING`。若在多表缩容迁移前不做校验，遇到存量越界行（例如在
   曾移除可选 `CHECK` 约束的部署上）可能导致 MySQL 半迁移失败或 H2 放行超限
   数据。

## 目标与范围边界

### 范围内

- 完成 `V17` 全部 **30 张表、56 个 `LONGTEXT` 字段**的源码审计：列明生产写
  入方、校验规则、编码后的 UTF-8 字节上限或剩余不确定性、目标类型与选型依据。
- 在 `ManagedSchemaDdlParser`、`ManagedSchemaDdlAlterFolder` 与
  `ManagedSchemaCatalog` 中补齐 `TEXT` 支持，覆盖 Server 与 Broker 在 MySQL
  8.4 与 H2（`MODE=MySQL`）上的启动校验。
- 在 `ManagedSchema` 与 `ManagedSchemaConfiguration` 中增加迁移前纯聚合
  `OCTET_LENGTH` 护栏：在 `flyway.migrate()` 执行前校验所有已存在且即将缩容
  的文本列，发现越界行即在任何 DDL 执行前中止，绝不截断或输出原文。
- 新增增量迁移 `V18__narrow_session_turn_bounded_text_columns.sql`，作为第 1
  批试点将 4 个已证受限字段（`ma_session.permission_rules_json`、
  `ma_session.shell_environment_json`、`ma_turn.permission_rules_json`、
  `ma_turn.shell_environment_json`）由 `LONGTEXT` 收窄为 `TEXT`。
- 新增增量迁移 `V19__narrow_remaining_group_a_bounded_text_columns.sql`，作为第
  2 批将 A 组剩余 18 个已证受限字段（跨 13 张表）由 `LONGTEXT` 收窄为 `TEXT`
  （全部 22 个 A 组字段完成收窄，并在 MySQL 8.4 与 H2 上实测验证了被生成列引用
  的 `ma_session_journal_tx.operation` 与
  `ma_runtime_binding.provision_seed_ciphertext` 执行 `MODIFY COLUMN` 的兼容性）。
- 新增增量迁移 `V20__narrow_bounded_mediumtext_columns.sql`，作为第 3 批将 B/C/E
  组中 10 个已证受限字段（跨 6 张表，编码后 UTF-8 上限均 `<= 8 MiB`）由
  `LONGTEXT` 收窄为 `MEDIUMTEXT`（上限 `16,777,215` 字节），不改动任何应用层
  契约或校验逻辑。
- 新增增量迁移 `V22__narrow_hardened_large_text_columns.sql`（承接未引入
  `LONGTEXT` 列的 `V21__managed_host_instructions.sql`），在 PR
  [#23343](https://github.com/QwenLM/qwen-code/pull/23343) 完成全部 15 个写入方
  与配置边界加固后，作为第 4 批将 B/C/E 组中 15 个加固字段（跨 12 张表）由
  `LONGTEXT` 分别收窄为 `TEXT`（6 列，上限 `65,535` 字节）与 `MEDIUMTEXT`
  （9 列，上限 `16,777,215` 字节），累计完成 56 列中的 47 列收窄。
- 文档化运维预检 SQL、旧版本二进制行为、升级顺序与回滚步骤。

### 范围外

- 收窄剩余 9 个 `LONGTEXT` 字段：8 个在现有契约下合法载荷可超 `16 MiB` 的长期
  保留列（`ma_turn.input_json`、`ma_user_message.input_json`、
  `ma_public_event.data_json`、`ma_agent_definition.definition_json`、
  `ma_side_query.private_history_json`、`ma_user_message_command.result_json`、
  `ma_operation.request_json`、`ma_operation.result_json`），以及待对齐 SPI
  回执上限的 `ma_request_receipt.result_json`。
- 收紧既有的 65,536 字节应用契约（如 `ProjectedMessageParts` 或
  `RuntimeResourceHandle`）。
- 原地修改 `V1__managed_schema.sql` 或任何已发布的 `V2`–`V21` 迁移脚本。
- 为任何类型缩容迁移添加增量兼容标记 `compat_`。

## 方案设计

### 1. 共享 Schema 工具补齐 `TEXT` 支持

- **`ManagedSchemaDdlParser`**：在 `SUPPORTED_TYPES` 中加入 `"TEXT"`。
  `ManagedSchemaDdlAlterFolder` 已支持折叠 `ALTER TABLE ... MODIFY COLUMN`，
  在更新 `ColumnSpec` 的同时保留原表 `CHECK` 约束、索引与键定义。
- **`ManagedSchemaCatalog.compatibleType`**：将 `"TEXT"` 与 `"LONGTEXT"`、
  `"MEDIUMTEXT"` 一并映射到 `Types.LONGVARCHAR`、`Types.CLOB` 和
  `Types.VARCHAR`（MySQL Connector/J 对 `TEXT` 返回 `Types.LONGVARCHAR` 且
  `TYPE_NAME = "TEXT"`；H2 2.4 在 `MODE=MySQL` 下将 `TEXT` 映射为
  `CHARACTER VARYING(1000000000)`，JDBC 类型为 `Types.VARCHAR`）。
- **`ManagedSchemaCatalog.validateColumns`**：
  - `LONGTEXT`、`MEDIUMTEXT`、`MEDIUMBLOB`、`LONGBLOB` 保持 `meta.size() <
1_048_576` 的容量校验。
  - 为 `TEXT` 新增独立下限校验：拒绝 `meta.size() < 16_383`。MySQL 8.4 在
    `utf8mb4`（最多 4 字节/字符）下通过 Connector/J 返回的 `COLUMN_SIZE` 为
    `INFORMATION_SCHEMA.COLUMNS.CHARACTER_MAXIMUM_LENGTH`，对 `TEXT` 为
    `floor(65535 / 4) = 16,383`，对 `TINYTEXT` 为 `63`（`latin1` 下为 `255`）。
    H2（`MODE=MySQL`）下 `TEXT` 返回 `1,000,000,000`，而 `VARCHAR(255)` 或
    `VARCHAR(8192)` 会被拒绝。
  - 将 `"TEXT"` 加入 MySQL 精确 `TYPE_NAME` 校验（`"MySQL".equals(snapshot.product())`），
    确保 MySQL 库中实际为 `LONGTEXT`、`MEDIUMTEXT`、`TINYTEXT` 或 `VARCHAR`
    而 DDL 声明为 `TEXT`（以及反向漂移）时，Server 与 Broker 均 fail-closed 拒绝启动。

### 2. 迁移前纯聚合 `OCTET_LENGTH` 护栏

`ManagedSchema.validateNarrowingPreflight(DataSource, appliedPrefix, targetScripts)`
在 `ManagedSchemaConfiguration` 调用 `flyway.migrate()` 之前，对比已应用迁移
前缀与目标迁移链折叠后的 DDL：

- 仅检查在 `appliedPrefix` 与 `targetScripts` 中**同时存在**且发生文本类型缩
  容的列（`LONGTEXT`/`MEDIUMTEXT -> TEXT` 上限 `65,535` 字节；`LONGTEXT ->
MEDIUMTEXT` 上限 `16,777,215` 字节）。因此从 `V1`–`V16` 直接升至 `V18` 时
  仅检查已存在的 `permission_rules_json`（`shell_environment_json` 在 `V17`
  才以 `NULL` 新增），从 `V17` 升至 `V18` 时检查全部 4 列。
- 同表多个缩容列合并为一条纯聚合 SQL，使用
  `COALESCE(MAX(OCTET_LENGTH(col)), 0)` 与
  `COALESCE(SUM(CASE WHEN OCTET_LENGTH(col) > ? THEN 1 ELSE 0 END), 0)`。
- 查询与报错信息绝不读取、截断或输出任何原始载荷内容。任一列出现
  `oversized_rows > 0` 时，在执行任何 `ALTER TABLE` 前抛出
  `IllegalStateException`，仅输出 `table.column`、类型变更方向、字节上限、观测
  最大字节数与超限行数。

### 3. 第 1 批迁移（`V18`）

`V18__narrow_session_turn_bounded_text_columns.sql` 采用 4 条独立的
`ALTER TABLE ... MODIFY COLUMN ... TEXT NULL COMMENT ...` 语句（每列一条以同
时兼容 H2 `MODE=MySQL` 与 MySQL 8.4），收窄以下 4 列：

1. `ma_session.permission_rules_json`：由 `HostedPermissionRules.copyOf` 与
   `ck_ma_session_permission_rules` 严格限制在 **8,192 字节**以内。
2. `ma_session.shell_environment_json`：在 `ManagedShellEnvironment.requireLimits`
   约束下（最多 32 个 `<= 128` B 的 ASCII 键、单值 `<= 1,024` UTF-8 字节、非
   空项键与值合计 `<= 8,192` 字节、禁止 C0/C1 控制字符与代理项，Jackson 仅对
   `"` 与 `\` 做 2× 转义），不含 null 时严格上界 **16,545 字节**（即便含 null
   亦不超过 **19,689 字节**）。
3. `ma_turn.permission_rules_json`：冻结自 Session 规则，由
   `ck_ma_turn_permission_rules` 严格限制在 **8,192 字节**以内。
4. `ma_turn.shell_environment_json`：按全部 `<= 32` 个白名单键冻结，包含
   `null` 删除项（最多 24 个 128 字节键的 `:null` 项各占 135 B + 8 个满额非
   空项 2× 转义 + 分隔符 = 严格上界 **19,689 字节**，占 `TEXT` 上限的 30.0%）。

该迁移故意**不**以 `V18__compat_*` 命名：列类型缩容不属于
[2026-12-21-managed-schema-compatible-migrations.zh-CN.md](2026-12-21-managed-schema-compatible-migrations.zh-CN.md)
定义的纯增量兼容策略。

### 3a. 第 2 批迁移（`V19`）

`V19__narrow_remaining_group_a_bounded_text_columns.sql` 使用 18 条独立的
`ALTER TABLE ... MODIFY COLUMN ... TEXT [NULL|NOT NULL] COMMENT ...` 语句，将
A 组剩余 18 个已证受限字段（跨 13 张表）由 `LONGTEXT` 收窄为 `TEXT`，完整保留
各列原有的可空性与注释：

- `ma_session.model_config_ciphertext`（`NULL`，AES-GCM `<= 10,964 B` / SPI
  `<= 49,152 B`；保留 `ck_ma_session_model_config`）
- `ma_session_deliverable.metadata_json`（`NULL`，`<= 16,384 B`）
- `ma_session_journal_tx.operation`（`NOT NULL`，`<= 499 B`；被带索引的虚拟生成
  列 `is_activation_record` 引用，已在 MySQL 8.4 与 H2 实测通过）
- `ma_pr_watch_binding.events_json`（`NOT NULL`，`<= 45 B`）
- `ma_ops_audit_log.result_json`（`NOT NULL`，`<= 4,759 B`）
- `ma_side_query.source_json`（`NOT NULL`，`<= 378 B`）
- `ma_operation.verification_request_json`（`NULL`，`<= 293 B`）
- `ma_extension_package.{manifest_json, source_json, standalone_skill_json}`
  （`NOT NULL`/`NULL`/`NULL`，`<= 1,910 B` / `<= 1,973 B` / `<= 24,781 B`）
- `ma_extension_source_import.request_json`（`NOT NULL`，`<= 1,854 B`）
- `ma_extension_settings.{encrypted_values, configured_keys_json}`
  （`NOT NULL`/`NOT NULL`，SPI `<= 49,152 B` / `<= 8,006 B`）
- `ma_runtime_binding.{provision_seed_ciphertext, runtime_credential_ciphertext}`
  （`NULL`/`NULL`，各自 SPI `<= 49,152 B`；`provision_seed_ciphertext` 被带
  CHECK 约束的虚拟生成列 `is_provision_seeded` 引用，已在 MySQL 8.4 与 H2 实测
  通过）
- `ma_channel_segment.provider_receipt_json`（`NULL`，`<= 3,074 B`）
- `ma_delivery.{provider_receipt_json, payload_json}`（`NULL`/`NOT NULL`，
  `<= 3,074 B` / 当前最大 `<= 417 B`）

与 `V18` 相同，`V19` 故意**不**以 `V19__compat_*` 命名，并自动复用通用的
`ManagedSchema.validateNarrowingPreflight` 护栏保护当前已存在的全部 13 张表。

### 3b. 第 3 批迁移（`V20`）

`V20__narrow_bounded_mediumtext_columns.sql` 使用 10 条独立的
`ALTER TABLE ... MODIFY COLUMN ... MEDIUMTEXT [NULL|NOT NULL] COMMENT ...` 语
句，将 B/C/E 组中 10 个已证受限字段（跨 6 张表）由 `LONGTEXT` 收窄为
`MEDIUMTEXT`（上限 `16,777,215` 字节），完整保留各列原有的可空性、注释与 CHECK
约束，且无需改动任何应用层校验或契约：

- `ma_session.external_package_child_proof_json`（`NULL`，生产写入 `<= 35,538 B`，
  原样保留 V2 `<= 65,536 B` CHECK 约束）
- `ma_message.parts_json`（`NOT NULL`，`<= 65,536 B` 含边界内联契约，超限转存
  `ma_resource`）
- `ma_message.attributes_json`（`NOT NULL`，`inputAttachments` 受
  `MAX_ATTACHMENT_INPUT_BYTES = 8 MiB` 限制为 `<= 8,388,629 B` / ~8.00 MiB，其余
  形态 `<= ~1 MiB`）
- `ma_public_event.text`（`NULL`，`<= 65,536 B` 精确 `16,384` 码点 × 4 字节 UTF-8）
- `ma_runtime_binding.resource_handle_json`（`NULL`，`<= 65,536 B` 含边界
  `RuntimeResourceHandle.MAXIMUM_BYTES`）
- `ma_runtime_binding.loss_evidence_json`（`NULL`，最坏 `<= ~156,000 B`）
- `ma_runtime_binding.stop_evidence_json`（`NULL`，最坏 `<= ~156,000 B`）
- `ma_runtime_binding.drain_receipt_json`（`NULL`，最坏 `<= ~138,200 B`）
- `ma_side_query.answer_text`（`NULL`，精确 `<= 1,048,576 B` / 1 MiB UTF-8 上限）
- `ma_operation_work.payload_json`（`NOT NULL`，二次 JSON 编码 256 KiB 工作载荷
  最坏 `<= ~1.6 MiB`）

与 `V18`、`V19` 相同，`V20` 故意**不**以 `V20__compat_*` 命名，并自动走通
`ManagedSchema.validateNarrowingPreflight` 的 `LONGTEXT -> MEDIUMTEXT`
（`16,777,215` 字节上限）护栏路径。

### 3c. 第 4 批迁移（`V22`）

在未引入 `LONGTEXT` 列的 `V21__managed_host_instructions.sql` 以及完成写入方与配
置边界加固的 PR [#23343](https://github.com/QwenLM/qwen-code/pull/23343) 之
后，`V22__narrow_hardened_large_text_columns.sql` 使用 15 条独立的
`ALTER TABLE ... MODIFY COLUMN ... [TEXT|MEDIUMTEXT] [NULL|NOT NULL] COMMENT ...`
语句，将 B/C/E 组中 15 个加固字段（跨 12 张表）收窄为最终目标类型，完整保留各列
原有可空性、注释与 CHECK 约束（`ma_storage` 上的 `ck_ma_storage_registered`、
`ma_session_record` 上的 `ck_ma_record_role`）：

- **6 列由 `LONGTEXT` 收窄为 `TEXT`（上限 `65,535` 字节）：**
  - `ma_event_stream.output_ranges_json`（`NULL`，`JdbcManagedTaskEventStore` 强
    制 `<= 65,535 B` UTF-8）
  - `ma_operation.lifecycle_effects_receipt_json`（`NULL`，
    `JdbcWorkspaceLifecycleStore` 强制 `<= 65,535 B` UTF-8）
  - `ma_storage.registration_json`（`NULL`，SSH `identity` 键白名单 +
    `ExternalStorageRegistrationStore` 与 `JdbcSshWorkspaceStore` 的
    `<= 65,535 B` UTF-8 上限；保留 `ck_ma_storage_registered`）
  - `ma_side_query.usage_json`（`NULL`，`SideQueryRequests` 强制 `<= 32,768 B`
    UTF-8）
  - `ma_session_worktree.plan_json`（`NOT NULL`，`JdbcSessionWorktreeStore` 强
    制 `<= 65,535 B` UTF-8）
  - `ma_session_worktree.identity_json`（`NULL`，`SshSessionWorktreeOperations`
    封闭 `target` 键 + `JdbcSessionWorktreeStore` 强制 `<= 65,535 B` UTF-8）
- **9 列由 `LONGTEXT` 收窄为 `MEDIUMTEXT`（上限 `16,777,215` 字节）：**
  - `ma_session_record.options_json`（`NULL`，`ManagedActionJournalValidation`
    与 `SideQueryConversation` 强制 `<= 16,777,215 B` UTF-8，且单 turn ID 不超
    `512 B`；保留 `ck_ma_record_role`）
  - `ma_workspace.conflict_paths`（`NULL`，`ChildWorkspaceService` 单路径截断与
    `4 MiB` 预算 + `JdbcChildWorkspaceStore` `<= 16,777,215 B` 存储上限）
  - `ma_extension_package.permission_declarations_json`（`NULL`，
    `JdbcExtensionPackageRepository` 强制 `<= 16,777,215 B` UTF-8）
  - `ma_tool_execution.reference_json`（`NOT NULL`，`ToolExecutionRecord` 与
    `ToolExecutionRows` 强制含 `WriteBigDecimalAsPlain` 校验的 `<= 16,777,215 B`
    UTF-8）
  - `ma_tool_execution.result_json`（`NULL`，与 `reference_json` 共用
    `<= 16,777,215 B` UTF-8 上限）
  - `ma_runtime_stage.entry_json`（`NOT NULL`，`RuntimeStageStore` 与
    `JdbcRuntimeStageStore` 强制 `<= 16,777,215 B` UTF-8）
  - `ma_channel_instance.policy_json`（`NOT NULL`，`ChannelPolicy.allowedSenders`
    单项 `@Size(max = 256)` + `JdbcChannelInstanceStore` `<= 16,777,215 B` UTF-8）
  - `ma_client_files_request.payload_json`（`NOT NULL`，
    `qwen.managed-agent.client-files.max-payload-bytes` 启动期 `<= 16,777,215`
    上界 + `ClientFilesRelayStore` UTF-8 字节校验）
  - `ma_client_files_request.response_json`（`NULL`，与 `payload_json` 共用
    `<= 16,777,215 B` 配置与存储上界）

与 `V18`–`V20` 相同，`V22` 故意**不**以 `V22__compat_*` 命名，并自动复用
`ManagedSchema.validateNarrowingPreflight` 保护全部 12 张表（6 列 `TEXT` 按
`65,535` B、9 列 `MEDIUMTEXT` 按 `16,777,215` B 检查）。执行 `V22` 前必须先合
并并部署 PR [#23343](https://github.com/QwenLM/qwen-code/pull/23343)，避免线上
写入方继续产生超限新行。

### 4. 运维纯聚合预检 SQL

执行任何缩容迁移前必须先运行只读聚合预检查询。禁止查询或导出原始载荷，禁止
截断已有数据。

**第 1 批（`V18`，目标 `TEXT` 上限 `65,535` 字节）：**

```sql
SELECT
  COALESCE(MAX(OCTET_LENGTH(permission_rules_json)), 0) AS max_permission_rules_bytes,
  COALESCE(SUM(CASE WHEN OCTET_LENGTH(permission_rules_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_permission_rules_rows,
  COALESCE(MAX(OCTET_LENGTH(shell_environment_json)), 0) AS max_shell_env_bytes,
  COALESCE(SUM(CASE WHEN OCTET_LENGTH(shell_environment_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_shell_env_rows
FROM ma_session;

SELECT
  COALESCE(MAX(OCTET_LENGTH(permission_rules_json)), 0) AS max_permission_rules_bytes,
  COALESCE(SUM(CASE WHEN OCTET_LENGTH(permission_rules_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_permission_rules_rows,
  COALESCE(MAX(OCTET_LENGTH(shell_environment_json)), 0) AS max_shell_env_bytes,
  COALESCE(SUM(CASE WHEN OCTET_LENGTH(shell_environment_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_shell_env_rows
FROM ma_turn;
```

**第 2 批（`V19`，目标 `TEXT` 上限 `65,535` 字节，覆盖 13 张表）：**

```sql
SELECT COALESCE(MAX(OCTET_LENGTH(model_config_ciphertext)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(model_config_ciphertext) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_session;
SELECT COALESCE(MAX(OCTET_LENGTH(metadata_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(metadata_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_session_deliverable;
SELECT COALESCE(MAX(OCTET_LENGTH(operation)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(operation) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_session_journal_tx;
SELECT COALESCE(MAX(OCTET_LENGTH(events_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(events_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_pr_watch_binding;
SELECT COALESCE(MAX(OCTET_LENGTH(result_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(result_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_ops_audit_log;
SELECT COALESCE(MAX(OCTET_LENGTH(source_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(source_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_side_query;
SELECT COALESCE(MAX(OCTET_LENGTH(verification_request_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(verification_request_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_operation;
SELECT COALESCE(MAX(OCTET_LENGTH(manifest_json)), 0) AS max_manifest_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(manifest_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_manifest_rows,
       COALESCE(MAX(OCTET_LENGTH(source_json)), 0) AS max_source_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(source_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_source_rows,
       COALESCE(MAX(OCTET_LENGTH(standalone_skill_json)), 0) AS max_skill_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(standalone_skill_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_skill_rows
FROM ma_extension_package;
SELECT COALESCE(MAX(OCTET_LENGTH(request_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(request_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_extension_source_import;
SELECT COALESCE(MAX(OCTET_LENGTH(encrypted_values)), 0) AS max_encrypted_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(encrypted_values) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_encrypted_rows,
       COALESCE(MAX(OCTET_LENGTH(configured_keys_json)), 0) AS max_keys_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(configured_keys_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_keys_rows
FROM ma_extension_settings;
SELECT COALESCE(MAX(OCTET_LENGTH(provision_seed_ciphertext)), 0) AS max_seed_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(provision_seed_ciphertext) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_seed_rows,
       COALESCE(MAX(OCTET_LENGTH(runtime_credential_ciphertext)), 0) AS max_cred_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(runtime_credential_ciphertext) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_cred_rows
FROM ma_runtime_binding;
SELECT COALESCE(MAX(OCTET_LENGTH(provider_receipt_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(provider_receipt_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_channel_segment;
SELECT COALESCE(MAX(OCTET_LENGTH(provider_receipt_json)), 0) AS max_receipt_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(provider_receipt_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_receipt_rows,
       COALESCE(MAX(OCTET_LENGTH(payload_json)), 0) AS max_payload_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(payload_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_payload_rows
FROM ma_delivery;
```

**第 3 批（`V20`，目标 `MEDIUMTEXT` 上限 `16,777,215` 字节，覆盖 6 张表）：**

```sql
SELECT COALESCE(MAX(OCTET_LENGTH(external_package_child_proof_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(external_package_child_proof_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_session;
SELECT COALESCE(MAX(OCTET_LENGTH(parts_json)), 0) AS max_parts_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(parts_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_parts_rows,
       COALESCE(MAX(OCTET_LENGTH(attributes_json)), 0) AS max_attributes_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(attributes_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_attributes_rows
FROM ma_message;
SELECT COALESCE(MAX(OCTET_LENGTH(text)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(text) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_public_event;
SELECT COALESCE(MAX(OCTET_LENGTH(resource_handle_json)), 0) AS max_handle_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(resource_handle_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_handle_rows,
       COALESCE(MAX(OCTET_LENGTH(loss_evidence_json)), 0) AS max_loss_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(loss_evidence_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_loss_rows,
       COALESCE(MAX(OCTET_LENGTH(stop_evidence_json)), 0) AS max_stop_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(stop_evidence_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_stop_rows,
       COALESCE(MAX(OCTET_LENGTH(drain_receipt_json)), 0) AS max_drain_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(drain_receipt_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_drain_rows
FROM ma_runtime_binding;
SELECT COALESCE(MAX(OCTET_LENGTH(answer_text)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(answer_text) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_side_query;
SELECT COALESCE(MAX(OCTET_LENGTH(payload_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(payload_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_operation_work;
```

**第 4 批（`V22`，6 列目标 `TEXT` 上限 `65,535` 字节、9 列目标 `MEDIUMTEXT` 上
限 `16,777,215` 字节，覆盖 12 张表）：**

```sql
SELECT COALESCE(MAX(OCTET_LENGTH(output_ranges_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(output_ranges_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_event_stream;
SELECT COALESCE(MAX(OCTET_LENGTH(lifecycle_effects_receipt_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(lifecycle_effects_receipt_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_operation;
SELECT COALESCE(MAX(OCTET_LENGTH(registration_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(registration_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_storage;
SELECT COALESCE(MAX(OCTET_LENGTH(usage_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(usage_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_side_query;
SELECT COALESCE(MAX(OCTET_LENGTH(plan_json)), 0) AS max_plan_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(plan_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_plan_rows,
       COALESCE(MAX(OCTET_LENGTH(identity_json)), 0) AS max_identity_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(identity_json) > 65535 THEN 1 ELSE 0 END), 0) AS oversized_identity_rows
FROM ma_session_worktree;
SELECT COALESCE(MAX(OCTET_LENGTH(options_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(options_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_session_record;
SELECT COALESCE(MAX(OCTET_LENGTH(conflict_paths)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(conflict_paths) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_workspace;
SELECT COALESCE(MAX(OCTET_LENGTH(permission_declarations_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(permission_declarations_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_extension_package;
SELECT COALESCE(MAX(OCTET_LENGTH(reference_json)), 0) AS max_reference_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(reference_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_reference_rows,
       COALESCE(MAX(OCTET_LENGTH(result_json)), 0) AS max_result_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(result_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_result_rows
FROM ma_tool_execution;
SELECT COALESCE(MAX(OCTET_LENGTH(entry_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(entry_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_runtime_stage;
SELECT COALESCE(MAX(OCTET_LENGTH(policy_json)), 0) AS max_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(policy_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM ma_channel_instance;
SELECT COALESCE(MAX(OCTET_LENGTH(payload_json)), 0) AS max_payload_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(payload_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_payload_rows,
       COALESCE(MAX(OCTET_LENGTH(response_json)), 0) AS max_response_bytes,
       COALESCE(SUM(CASE WHEN OCTET_LENGTH(response_json) > 16777215 THEN 1 ELSE 0 END), 0) AS oversized_response_rows
FROM ma_client_files_request;
```

**后续批次通用模板（`TEXT` 取 `65535`，`MEDIUMTEXT` 取 `16777215`）：**

```sql
SELECT
  COALESCE(MAX(OCTET_LENGTH(<column_name>)), 0) AS max_bytes,
  COALESCE(SUM(CASE WHEN OCTET_LENGTH(<column_name>) > <target_byte_limit> THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM <table_name>;
```

只要任一 `oversized_*` 大于 0，必须立即中止缩容迁移。

### 5. 全部 56 字段审计矩阵（`V17`，30 张表）

> 以下为基于 `V17` 的**源码分析**，尚未采集线上存量分布。后续每批缩容前均须
> 先完成存量 `OCTET_LENGTH` 核验。MySQL 字节上限：`TEXT` = **65,535 B**，
> `MEDIUMTEXT` = **16,777,215 B**，`LONGTEXT` = **4,294,967,295 B**。路径默
> 认相对 `packages/managed-agent-server/`（标明 `packages/sdk-java/` 者除外）。

#### 审计结论汇总

| 分组     | 字段数 | 审计选型结论                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------- | -----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A        |     22 | 全部 **22 → `TEXT`**（第 1 批 `V18` 落 4 列；第 2 批 `V19` 落其余 18 列，已在 MySQL 8.4 与 H2 实测验证生成列兼容）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| B        |      6 | 全部 **6 → `MEDIUMTEXT`**：**第 3 批 `V20` 落 4 列**（`ma_message.parts_json`、`ma_public_event.text`、`ma_runtime_binding.resource_handle_json`、`ma_session.external_package_child_proof_json`，原样保留 `65,536 B` 契约与 V2 CHECK）；**第 4 批 `V22` 落 2 列**（`ma_client_files_request.{payload_json, response_json}`，已于 PR #23343 补齐 `<= 16,777,215` 配置与存储上界）。                                                                                                                                                                                                                                                              |
| C        |     14 | **第 3 批 `V20` 落 4 列 `MEDIUMTEXT`**（`ma_runtime_binding.{loss_evidence_json, stop_evidence_json, drain_receipt_json}`、`ma_side_query.answer_text`）；**第 4 批 `V22` 落 5 列 `MEDIUMTEXT`**（`ma_channel_instance.policy_json`、`ma_extension_package.permission_declarations_json`、`ma_workspace.conflict_paths`、`ma_tool_execution.{reference_json, result_json}`，已于 PR #23343 加固写入边界）；**1 列暂缓 `LONGTEXT`**（`ma_request_receipt.result_json`，待对齐 SPI 回执上限）；**4 列保留 `LONGTEXT`**（`ma_turn.input_json`、`ma_user_message.input_json`、`ma_public_event.data_json`、`ma_agent_definition.definition_json`）。 |
| D        |      2 | **2 → 保留 `LONGTEXT`**（聚合历史/队列快照已证可超 `16 MiB`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| E        |     12 | **第 3 批 `V20` 落 2 列 `MEDIUMTEXT`**（`ma_message.attributes_json`、`ma_operation_work.payload_json`）；**第 4 批 `V22` 落 6 列 `TEXT`**（`ma_event_stream.output_ranges_json`、`ma_operation.lifecycle_effects_receipt_json`、`ma_storage.registration_json`、`ma_side_query.usage_json`、`ma_session_worktree.{plan_json, identity_json}`，已于 PR #23343 加固）；**第 4 批 `V22` 落 2 列 `MEDIUMTEXT`**（`ma_runtime_stage.entry_json`、`ma_session_record.options_json`，已于 PR #23343 加固）；**2 列保留 `LONGTEXT`**（`ma_operation.{request_json, result_json}`）。                                                                    |
| **合计** | **56** | **`V18`–`V20` + `V22` 累计收窄 47 列**（28 列 `TEXT` + 19 列 `MEDIUMTEXT`）；**保留 `LONGTEXT` 9 列**（8 列长期保留 + 1 列暂缓 `ma_request_receipt.result_json`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

#### A 组 — 22 列（`TEXT` 候选）

| #   | 表.字段                                            | 生产写入方                                                                                                                                                                             | 编码后 UTF-8 字节上限 / 不确定性                                                                                                                                                                                                        | 选型与批次                  |
| --- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| 1   | `ma_session.permission_rules_json`                 | `AgentSessionPolicies.changeSessionApproval`、`ChildSessionAdmissions.insertChildSession`                                                                                              | **8,192 B** 精确上限（`HostedPermissionRules.copyOf` + `ck_ma_session_permission_rules`）。                                                                                                                                             | `TEXT`（**第 1 批 / V18**） |
| 2   | `ma_session.shell_environment_json`                | `JdbcShellEnvironmentStore.replace`、`start`                                                                                                                                           | 无 null 时 **16,545 B** 精确上限（含 null 时 19,689 B），受 `ManagedShellEnvironment.requireLimits` 约束。                                                                                                                              | `TEXT`（**第 1 批 / V18**） |
| 3   | `ma_session.model_config_ciphertext`               | `ManagedSessionModelConfigs.save`（含 `inherit`）                                                                                                                                      | 内置 `AesGcmSecretProtector` 为 **10,964 B**（`<= 8,192 B` 明文 + 29 B 封装后 Base64）；任意可插拔 `SecretProtector` SPI 最坏 **49,152 B**（受 `ProtectedSecret.MAXIMUM_CIPHERTEXT_LENGTH = 16,384` UTF-16 字符 × 3 UTF-8 B 硬限制）。  | `TEXT`（**第 2 批 / V19**） |
| 4   | `ma_turn.permission_rules_json`                    | `AgentSessionCommands.insertTurn`                                                                                                                                                      | **8,192 B** 精确上限（复制自 `ma_session` + `ck_ma_turn_permission_rules`）。                                                                                                                                                           | `TEXT`（**第 1 批 / V18**） |
| 5   | `ma_turn.shell_environment_json`                   | `JdbcShellEnvironmentStore.freeze`                                                                                                                                                     | **19,689 B** 精确上限（8 个非空项 2× 转义 + 24 个 128 B 键的 null 删除项 + 分隔符）。                                                                                                                                                   | `TEXT`（**第 1 批 / V18**） |
| 6   | `ma_session_deliverable.metadata_json`             | `JdbcManagedDeliverableStore.applyUpsert`（3 处 SQL）                                                                                                                                  | **16,384 B** 精确上限（`DeliverableValidation.validateMetadata` 直接按序列化 UTF-8 字节检查 `<= 16 * 1024`）。                                                                                                                          | `TEXT`（**第 2 批 / V19**） |
| 7   | `ma_session_journal_tx.operation`                  | `JournalCommit.applyAdmitted`                                                                                                                                                          | **499 B** 精确上限（`ManagedIdentityRef.encode(512, operation, commandId)` 比 `validateText(..., 4096)` 更紧）。_注意_：被生成列 `is_activation_record` 引用，已在 MySQL 8.4 与 H2 验证 `MODIFY COLUMN` 通过。                          | `TEXT`（**第 2 批 / V19**） |
| 8   | `ma_pr_watch_binding.events_json`                  | `JdbcPrWatchBindingStore.bind`                                                                                                                                                         | **45 B** 精确上限（`PrWatchOperations` 3 个枚举值的去重集合）。后续新增事件枚举仍远小于 1 KiB。                                                                                                                                         | `TEXT`（**第 2 批 / V19**） |
| 9   | `ma_ops_audit_log.result_json`                     | `ManagedOpsAuditStore.recordHarnessDrain`、`recordTenantThrottle`                                                                                                                      | 最坏 **4,759 B**（`ManagedOpsService.requireText` 未禁 C0 控制字符，按 6× 转义计）。后续运维审计回执预期仍为小摘要。                                                                                                                    | `TEXT`（**第 2 批 / V19**） |
| 10  | `ma_side_query.source_json`                        | `ManagedSideQueryStore.admit`                                                                                                                                                          | **378 B** 精确上限（封闭 7 字段记录 `ManagedSideQueryModels.Prefix`，仅含长整型与 SHA-256 十六进制摘要）。                                                                                                                              | `TEXT`（**第 2 批 / V19**） |
| 11  | `ma_operation.verification_request_json`           | `ToolPublicationDataStore.submitVerification`                                                                                                                                          | **293 B** 精确上限（`seal` 含 3 个 SHA-256 + `segmentCount` + `byteLength`；`prefix`/`finish`/`publish` 为 163 B）。                                                                                                                    | `TEXT`（**第 2 批 / V19**） |
| 12  | `ma_extension_package.manifest_json`               | `JdbcExtensionPackageRepository.preparePublish`                                                                                                                                        | **1,910 B** 精确上限（封闭 `Manifest` 记录经校验后重新序列化；关注点：上传入口上限 `MAX_MANIFEST_BYTES = 65,536 B`）。                                                                                                                  | `TEXT`（**第 2 批 / V19**） |
| 13  | `ma_extension_package.source_json`                 | `JdbcExtensionPackageRepository.preparePublish`                                                                                                                                        | **1,973 B** 精确上限（封闭 `SourceOrigin`，含已校验 `Reference` 与两个 64 字符摘要）。                                                                                                                                                  | `TEXT`（**第 2 批 / V19**） |
| 14  | `ma_extension_package.standalone_skill_json`       | `JdbcExtensionPackageRepository.preparePublish`                                                                                                                                        | 最坏 **24,781 B**（`AgentDefinitionExtensions.validSkillMetadata` 限制 `description <= 4,096` UTF-8 B，未禁 C0 控制字符故按 6× 转义计）。                                                                                               | `TEXT`（**第 2 批 / V19**） |
| 15  | `ma_extension_source_import.request_json`          | `JdbcExtensionPackageRepository.prepareSourceImportOrFindSettled`                                                                                                                      | **1,854 B** 精确上限（封闭 `SourceImport(Reference, Target)`）。                                                                                                                                                                        | `TEXT`（**第 2 批 / V19**） |
| 16  | `ma_extension_settings.encrypted_values`           | `JdbcExtensionPackageRepository.saveSettings`、`JdbcWorkspaceGitHubCredentialStore.insertRevisionLocked`                                                                               | 内置 AES-GCM 下为 **10,964 B**（`MAX_SETTINGS_BYTES = 8,192 B`）或 **16,384 B**（GitHub 凭据）；任意 `SecretProtector` SPI 受 `ProtectedSecret` 硬上限限制在 **49,152 B**。                                                             | `TEXT`（**第 2 批 / V19**） |
| 17  | `ma_extension_settings.configured_keys_json`       | `JdbcExtensionPackageRepository.saveSettings`、`JdbcWorkspaceGitHubCredentialStore.insertRevisionLocked`                                                                               | 受 `MAX_SETTINGS_BYTES = 8,192 B` 约束为 **8,006 B**（仅按 `validSettings` 为 16,769 B；GitHub 凭据为 48 B）。                                                                                                                          | `TEXT`（**第 2 批 / V19**） |
| 18  | `ma_runtime_binding.provision_seed_ciphertext`     | `JdbcRuntimeBindingRepository.insertBinding`                                                                                                                                           | 生产 `RuntimeProvisionSeed.create` + AES-GCM 为 **1,920 B**（AES-GCM 硬上限 **16,384 B**），任意 `SecretProtector` SPI 上限 **49,152 B**。_注意_：被生成列 `is_provision_seeded` 引用，已在 MySQL 8.4 与 H2 验证 `MODIFY COLUMN` 通过。 | `TEXT`（**第 2 批 / V19**） |
| 19  | `ma_runtime_binding.runtime_credential_ciphertext` | `JdbcRuntimeBindingRepository.insertBinding`、`updateBinding`                                                                                                                          | 内置 AES-GCM 下 **2,088 B**（`token <= 512` UTF-16 字符即 `<= 1,536` UTF-8 原始字节），任意 `SecretProtector` SPI 上限 **49,152 B**。                                                                                                   | `TEXT`（**第 2 批 / V19**） |
| 20  | `ma_channel_segment.provider_receipt_json`         | `JdbcChannelSegmentRepository.plan`、`receipt`                                                                                                                                         | **1,026 B**（`ManagedExtensionRecords.id` `<= 512` UTF-8 B、禁控制字符、2× 转义；仅按控制器 `@Size(max=512)` 为 **3,074 B**）。                                                                                                         | `TEXT`（**第 2 批 / V19**） |
| 21  | `ma_delivery.provider_receipt_json`                | `JdbcChannelDeliveryRepository.findOrCreate`、`transition`                                                                                                                             | **1,026 B**–**3,074 B**（与 #20 共用 `receiptJson` 编码与约束）。                                                                                                                                                                       | `TEXT`（**第 2 批 / V19**） |
| 22  | `ma_delivery.payload_json`                         | `JdbcChannelDeliveryRepository.findOrCreate`、`ManagedStatusQueryStore.enqueuePlannedDeliveryRetry`、`JdbcSessionMessageRelayStore.claim`、`ChildResultRelaySettlement.recordDelivery` | 当前最大 **417 B**（`CHILD_RESULT` 含 64 字符 `childSessionId`；`CHANNEL` 为 19 B；`SESSION_MESSAGE` 为 13 B；即便含 1,024 字符错误文本亦 `<= 6,575 B`）。若未来新增内联正文投递类型需先扩宽列。                                        | `TEXT`（**第 2 批 / V19**） |

#### B 组 — 6 列（含边界 64 KiB / 可配置上限）

| #   | 表.字段                                        | 生产写入方                                                                       | 编码后 UTF-8 字节上限 / 不确定性                                                                                                                                                             | 选型与依据                                                                                                |
| --- | ---------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 23  | `ma_client_files_request.payload_json`         | `ClientFilesRelayStore.enqueue`                                                  | 默认 **61,440 B**；PR #23343 已为 `qwen.managed-agent.client-files.max-payload-bytes` 补齐 `<= 16,777,215` 上界并在 `ClientFilesRelayStore` 强制校验 UTF-8 字节数。                          | `MEDIUMTEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                       |
| 24  | `ma_client_files_request.response_json`        | `ClientFilesRelayStore.answer`                                                   | 同 #23（默认 `61,440 B`，PR #23343 已补齐 `<= 16,777,215` 配置与存储上界）。                                                                                                                 | `MEDIUMTEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                       |
| 25  | `ma_message.parts_json`                        | `ProjectedMessageParts.writeItem`、`AgentMessageProjection.upsertItem`（`'[]'`） | **精确 65,536 B（含边界）**——仅当 `bytes.length > 64 * 1024` 才转存 `ma_resource`（`ProjectedMessageParts.java:90`、`ProjectedMessageBatchPreparation.java:438`），**比 `TEXT` 多 1 字节**。 | `MEDIUMTEXT`（**第 3 批 / V20**；保留既有 65,536 B 内联契约，未来若改 `> 65535` 仍可继续缩容至 `TEXT`）。 |
| 26  | `ma_public_event.text`                         | `JdbcManagedTaskEventStore.appendOutput`                                         | **精确 65,536 B**（`MAX_OUTPUT_CHARS = 16,384` 码点 × 4 字节 UTF-8 = 65,536 B，**比 `TEXT` 多 1 字节**）。                                                                                   | `MEDIUMTEXT`（**第 3 批 / V20**；保留合法 16,384 码点辅助平面文本）。                                     |
| 27  | `ma_runtime_binding.resource_handle_json`      | `JdbcRuntimeBindingRepository.insertBinding`、`updateBinding`                    | **精确 65,536 B（含边界）**（`RuntimeResourceHandle.MAXIMUM_BYTES = 64 * 1024`，**比 `TEXT` 多 1 字节**）。                                                                                  | `MEDIUMTEXT`（**第 3 批 / V20**；保留合法 65,536 字节句柄契约）。                                         |
| 28  | `ma_session.external_package_child_proof_json` | `ChildSessionAdmissions.admitChild`                                              | 生产写入精确上限 **35,538 B**（`WorkspaceAttachmentAuthorizer.PackageChildProof.toJson`，最多 256 个 MCP 名称），但 V2 `CHECK` 允许 `<= 65536`。                                             | `MEDIUMTEXT`（**第 3 批 / V20**；原样保留 V2 `<= 65536` CHECK 约束）。                                    |

#### C 组 — 14 列（超过 `TEXT` 上限）

| #   | 表.字段                                             | 生产写入方                                                                                                                                                                                                                                                                                   | 编码后 UTF-8 字节上限 / 不确定性                                                                                                                                                                                                 | 选型与依据                                                                                          |
| --- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 29  | `ma_agent_definition.definition_json`               | `JdbcManagedAgentDefinitionStore.insertRevision`                                                                                                                                                                                                                                             | **无界**：`instructions` 允许 100 万 UTF-16 字符（转义后达 6 MB），且含 7 个无界 `Map<String, Object>` 字段，创建时无总字节上限。                                                                                                | **保留 `LONGTEXT`**（在 `ManagedAgentDefinitionService` 增加 `<= 16 MiB` 显式总字节上限前不缩容）。 |
| 30  | `ma_channel_instance.policy_json`                   | `JdbcChannelInstanceStore.register`                                                                                                                                                                                                                                                          | 常规上限 **~265 KiB–1.6 MiB**（最多 1,024 个 `allowedSenders`）；PR #23343 已补齐 `allowedSenders` 单项 `@Size(max = 256)` 与 `JdbcChannelInstanceStore` `<= 16,777,215 B` UTF-8 校验。                                          | `MEDIUMTEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                 |
| 31  | `ma_extension_package.permission_declarations_json` | `JdbcExtensionPackageRepository.preparePublish`                                                                                                                                                                                                                                              | 推模式 **<= 8 MiB** / 拉模式 **<= ~16 MiB**（受上游 `HostedHarnessClient` 8 MiB 或 `ma_harness_request.reply_body MEDIUMBLOB` 16,777,215 B 约束）；PR #23343 已在 `JdbcExtensionPackageRepository` 补齐 `<= 16,777,215 B` 护栏。 | `MEDIUMTEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                 |
| 32  | `ma_public_event.data_json`                         | `AgentEventJournal.appendEvents`、`appendPublicEventsIfAbsent`、`appendEvent`、`TurnDeltaReconciliation`                                                                                                                                                                                     | **无界**：`turn.accepted` 内嵌完整 `ma_turn.input_json`（纯文本可达 `>= 24 MB`），且对账补发的助手文本增量无字节上限。                                                                                                           | **保留 `LONGTEXT`**（已证可超 `MEDIUMTEXT`）。                                                      |
| 33  | `ma_request_receipt.result_json`                    | 10 个命名空间写入方（`JdbcManagedSessionSkills`、`JdbcAutomationLedgerStore`、`JdbcDefinitionPreparationStore`、`ManagedMemoryStore`、`AgentSessionPolicies`、`JdbcShellEnvironmentStore`、`WorkspaceCreationStore`、`ManagedReceipts`、`ManagedStatusQueryStore`、`ManagedSideQueryStore`） | 仓库内受限命名空间上限 **~2.11 MiB**（`SESSION_CREATE_ACTOR` 2 MiB skills + pins；`AUTOMATION` ~400 KiB）。不确定性：SPI `SOURCE_DEFINITION_PREPARATION`（`AgentDefinition.metadata`）与自定义 `MemoryProvider` 无存储层上限。   | `MEDIUMTEXT`（需在存储层明确或加固 SPI 回执 `<= 16 MiB` 上限；否则维持 `LONGTEXT`）。               |
| 34  | `ma_runtime_binding.loss_evidence_json`             | `JdbcRuntimeBindingRepository.insertBinding`、`updateBinding`                                                                                                                                                                                                                                | 最坏 **~156,000 B**（`RuntimeRecoveryEvidence.toJson` 对 64 KiB `resourceHandle.toJson()` 做二次 JSON 编码）。                                                                                                                   | `MEDIUMTEXT`（**第 3 批 / V20**）。                                                                 |
| 35  | `ma_runtime_binding.stop_evidence_json`             | `JdbcRuntimeBindingRepository.insertBinding`、`updateBinding`                                                                                                                                                                                                                                | 最坏 **~156,000 B**（与 #34 相同）。                                                                                                                                                                                             | `MEDIUMTEXT`（**第 3 批 / V20**）。                                                                 |
| 36  | `ma_runtime_binding.drain_receipt_json`             | `JdbcRuntimeBindingRepository.insertBinding`、`updateBinding`                                                                                                                                                                                                                                | 最坏 **~138,200 B**（`RuntimeDrainReceipt.toJson` 对 64 KiB `resourceHandle.toJson()` 做二次 JSON 编码）。                                                                                                                       | `MEDIUMTEXT`（**第 3 批 / V20**）。                                                                 |
| 37  | `ma_side_query.answer_text`                         | `ManagedSideQueryStore.snapshot`、`terminal`                                                                                                                                                                                                                                                 | **精确 1,048,576 B（1 MiB）**（`ManagedSideQueryStore.java:470` 直接按 UTF-8 字节拦截）。                                                                                                                                        | `MEDIUMTEXT`（**第 3 批 / V20**）。                                                                 |
| 38  | `ma_turn.input_json`                                | `AgentSessionCommands.insertTurn`                                                                                                                                                                                                                                                            | **>= 24 MB**（经 `ma_user_message` 晋升时可达 **~128 MB**）：`ManagedUserMessagePolicy.input` 对纯文本跳过 8 MiB 字节校验，仅限制 `<= 4,000,000` 码点。                                                                          | **保留 `LONGTEXT`**（在为纯文本补齐 `<= 16 MiB` 字节上限前不可缩容）。                              |
| 39  | `ma_user_message.input_json`                        | `JdbcManagedUserMessageStore.command`                                                                                                                                                                                                                                                        | **~24 MB – ~128 MB**（与 #38 相同纯文本缺口，且 `Command.input` 缺少 `@Size(max = 100)` 块数限制）。                                                                                                                             | **保留 `LONGTEXT`**。                                                                               |
| 40  | `ma_workspace.conflict_paths`                       | `JdbcChildWorkspaceStore.transition`                                                                                                                                                                                                                                                         | POSIX `PATH_MAX = 4,096` 下为 **~410 KiB – 2.46 MiB**（最多 100 条路径）；PR #23343 已在 `ChildWorkspaceService` 补齐单路径截断与 `4 MiB` 预算，并在 `JdbcChildWorkspaceStore` 补 `<= 16,777,215 B` 护栏。                       | `MEDIUMTEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                 |
| 41  | `ma_tool_execution.reference_json`                  | `ToolExecutionRows.insertExecution`                                                                                                                                                                                                                                                          | 直调 `POST /executions` 可达 **~8 MiB**（`MAXIMUM_REQUEST_BYTES = 8 MiB`）；PR #23343 已在 `ToolExecutionRecord` 与 `ToolExecutionRows` 强制含 `WriteBigDecimalAsPlain` 校验的 `<= 16,777,215 B` UTF-8 护栏。                    | `MEDIUMTEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                 |
| 42  | `ma_tool_execution.result_json`                     | `ToolExecutionRows.updateExecution`（经 `JdbcToolExecutionRepository`、`JdbcToolExecutionObservations`）                                                                                                                                                                                     | 正常 Worker 响应 **<= ~1.005 MiB**（`TOOL_RESULT_LIMIT_BYTES + 4096` + 诊断信息）；PR #23343 已在 `ToolExecutionRecord` 与 `ToolExecutionRows` 强制同等 `<= 16,777,215 B` UTF-8 护栏。                                           | `MEDIUMTEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                 |

#### D 组 — 2 列（聚合快照）

| #   | 表.字段                               | 生产写入方                                              | 编码后 UTF-8 字节上限 / 不确定性                                                            | 选型与依据                                     |
| --- | ------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| 43  | `ma_side_query.private_history_json`  | `ManagedSideQueryStore.admit`、`releaseInput`（`'[]'`） | 未转义 **21.2 MB**（20 组 × `1 MiB` 回答 + `4,096` 字符问题），JSON 转义后可达 **126 MB**。 | **保留 `LONGTEXT`**（已证超过 `MEDIUMTEXT`）。 |
| 44  | `ma_user_message_command.result_json` | `JdbcManagedUserMessageStore.commandLocked`             | **268 MB – 768 MB**（最多 32 条完整排队消息输入快照）。                                     | **保留 `LONGTEXT`**（已证超过 `MEDIUMTEXT`）。 |

#### E 组 — 12 列（补齐写入方边界后再决策）

| #   | 表.字段                                       | 生产写入方                                                                                                                                                                      | 编码后 UTF-8 字节上限 / 不确定性                                                                                                                                                      | 选型与依据                                                                                    |
| --- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 45  | `ma_event_stream.output_ranges_json`          | `JdbcManagedTaskEventStore.appendOutput`                                                                                                                                        | PR #23343 已在 `JdbcManagedTaskEventStore` 强制 `<= 65,535 B` UTF-8 上限。                                                                                                            | `TEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                 |
| 46  | `ma_message.attributes_json`                  | `AgentMessageProjection.upsertItem`、`ProjectedMessageParts.writeItem`（`'{}'`）                                                                                                | `inputAttachments` 可达 **8,388,629 B（~8.00 MiB）**（受 `MAX_ATTACHMENT_INPUT_BYTES = 8 MiB` 限制）；其余形态 `<= ~1 MiB`。                                                          | `MEDIUMTEXT`（**第 3 批 / V20**）。                                                           |
| 47  | `ma_operation.lifecycle_effects_receipt_json` | `JdbcWorkspaceLifecycleStore.saveLocked`、`AgentLifecycleOperations.beginLifecycle`                                                                                             | 规范形态 **~2.2 KiB**；PR #23343 已在 `JdbcWorkspaceLifecycleStore` 强制 `<= 65,535 B` UTF-8 上限。                                                                                   | `TEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                 |
| 48  | `ma_operation.request_json`                   | 17 个生产写入类覆盖 30 种 `OperationKind`（重点：`WorkspaceIdentityReattestationStore`、`WorkspaceRecoveryStore`、`WorkspaceMigrationStore`、`JdbcPrWatchInjectionRepository`） | **无界**（`WorkspaceIdentityReattestationStore` 含无界 worktree 列表与 `1 MiB` Base64 文件；恢复/迁移请求允许 `<= 16 MiB`；`PR_WATCH_INJECT` 可达 ~65.9 KiB）。                       | **保留 `LONGTEXT`**，待重认证与恢复请求限制远低于 16 MiB 后再评估。                           |
| 49  | `ma_operation.result_json`                    | 13 个生产写入类（重点：`WorkspaceRecoveryStore.finish`、`JdbcSshWorkspaceStore.reserve`、`JdbcExternalOwnerRecoveryRepository.complete`）                                       | 可达 **~32 MiB+**（`WorkspaceRecoveryStore.finish` 对 `<= 16 MiB` Worker 消息中无大小限制的 `result` 做二次 JSON 编码）。                                                             | 现状**保留 `LONGTEXT`**（为 `WorkspaceRecoveryStore.finish` 补结果上限后可转 `MEDIUMTEXT`）。 |
| 50  | `ma_operation_work.payload_json`              | `WorkspaceOperations.insertWork`、`updateWork`、`RuntimeAdmissionFences.reserveControl`（`'{}'`）                                                                               | 最坏 **~520 KiB – 1.6 MiB**（`WorkspaceRecoveryStore.asset` 与 `sessionComplete` 对 `<= 256 KiB` 元数据/摘要做二次 JSON 编码）。                                                      | `MEDIUMTEXT`（**第 3 批 / V20**）。                                                           |
| 51  | `ma_runtime_stage.entry_json`                 | `JdbcRuntimeStageStore.insertStageRow`                                                                                                                                          | **<= ~16 MiB**（受 `HttpRuntimeTransport.pullObservationsV3` 16 MiB 拉取上限约束）；PR #23343 已在 `RuntimeStageStore` 与 `JdbcRuntimeStageStore` 强制 `<= 16,777,215 B` UTF-8 护栏。 | `MEDIUMTEXT`（**第 4 批 / V22**；PR #23343 加固）。                                           |
| 52  | `ma_session_record.options_json`              | `JdbcManagedActionStore.apply`、`SideQueryConversation.save`                                                                                                                    | `ACTION` 可达 **~65,580 B**；PR #23343 已在 `ManagedActionJournalValidation` 与 `SideQueryConversation` 强制 `<= 16,777,215 B` UTF-8 上限并限制单 turn ID `<= 512 B`。                | `MEDIUMTEXT`（**第 4 批 / V22**；PR #23343 加固）。                                           |
| 53  | `ma_session_worktree.plan_json`               | `JdbcSessionWorktreeStore.admit`、`WorkspaceIdentityReattestationStore.complete`                                                                                                | 典型 **~1–2 KiB**；封闭 21 字段 `Plan` 记录已由 PR #23343 在 `JdbcSessionWorktreeStore` 强制 `<= 65,535 B` UTF-8 上限。                                                               | `TEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                 |
| 54  | `ma_session_worktree.identity_json`           | `JdbcSessionWorktreeStore.complete`、`WorkspaceIdentityReattestationStore.complete`                                                                                             | 典型 **~0.5–9 KiB**；PR #23343 已在 `SshSessionWorktreeOperations` 封闭 SSH `target` 键并在 `JdbcSessionWorktreeStore` 强制 `<= 65,535 B` UTF-8 上限。                                | `TEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                 |
| 55  | `ma_side_query.usage_json`                    | `ManagedSideQueryStore.snapshot`、`terminal`                                                                                                                                    | 典型 **~200 B – 2 KiB**；PR #23343 已在 `SideQueryRequests` 强制编码后 `<= 32,768 B` UTF-8 上限。                                                                                     | `TEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                 |
| 56  | `ma_storage.registration_json`                | `WorkspaceStorageGuard.prepareAlias`、`ExternalStorageRegistrationStore`、`JdbcSshWorkspaceStore.reserve`                                                                       | `LOCAL <= 168 B`、`EXTERNAL <= 5.5 KiB`、`EPHEMERAL <= 2.6 KiB`、`SSH_LOCAL ~1.8–4 KiB`；PR #23343 已对 SSH `identity` 键做白名单过滤并强制 `<= 65,535 B` UTF-8 上限。                | `TEXT`（**第 4 批 / V22**；PR #23343 加固）。                                                 |

## 上线顺序、旧版本行为与回滚

### 旧版本二进制行为

由于 `V18__narrow_session_turn_bounded_text_columns.sql`、
`V19__narrow_remaining_group_a_bounded_text_columns.sql`、
`V20__narrow_bounded_mediumtext_columns.sql` 与
`V22__narrow_hardened_large_text_columns.sql` 均**未**标记 `compat_`，旧版本
（`V17`–`V21`）二进制连接已升级至更新缩容版本（`V18`–`V22`）的数据库时，三条启
动与检查路径均会 fail-closed 拒绝：

- **Server Flyway 启动（`ManagedSchemaConfiguration`）**：在 `flyway.migrate()`
  之前拒绝，报错 `Database schema version 22 is newer than or unsupported by
this server distribution (latest supported: 21)`（更旧二进制则报首个不受支持的
  新版本）。
- **Broker / 嵌入式启动（`ManagedSchema.initialize` / `validate`）**：在校验
  未标记兼容的未来迁移历史时拒绝；即使在无历史表的 MySQL 目录上，
  `ManagedSchemaCatalog` 也会因期望 `LONGTEXT` 而实为 `TEXT` 或 `MEDIUMTEXT`
  拒绝启动。
- **升级预检（`ManagedAgentPreflight.schemaCheck` /
  `ManagedLocalSchemaPreflight`）**：输出 `FAIL` /
  `QWEN_SCHEMA_BLOCKED:newer:<dbVersion>:<supportedVersion>`。

### 上线顺序

1. 先部署第 4a 批写入方与配置边界加固版本
   （[PR #23343](https://github.com/QwenLM/qwen-code/pull/23343)），再执行
   `V22`，确保线上写入方不再产生新的超限行。
2. 升级前执行一致性数据库备份。
3. 对每个待执行批次（`V18`、`V19`、`V20` 及/或 `V22`）运行只读聚合
   `OCTET_LENGTH` 预检 SQL；若任一 `oversized_*` 非零，立即中止并排查（禁止日
   志打印或截断原文）。
4. 排空或停止旧版本（`V17`–`V21`）副本，避免切流期间旧进程重启连到已升级库。
5. 启动 `V22` Server：`ManagedSchemaConfiguration` 会校验当前已应用结构、再次运
   行纯聚合 `OCTET_LENGTH` 预检护栏、执行待迁移脚本（`V18`–`V22`）并校验目标
   `TEXT` 与 `MEDIUMTEXT` 结构。
6. 升级并启动 Broker / Worker 实例。

### 回滚方案

类型缩容不属于纯增量 `compat` 策略，因此 `V17`–`V21` 二进制无法直接在 `V22` 库
上启动：

- **首选回滚**：停止 `V22` 写入，恢复升级前数据库备份，再启动旧版本二进制。
- **保留新数据的前向修复**：严禁手动删除 `flyway_schema_history` 记录或运行
  `flyway repair`。应新增增量迁移（`V23+`）将受影响列重新扩宽为 `LONGTEXT`
  （或 `MEDIUMTEXT`）并发布修复版本。

## 设计决策与依据

- **分批推进（第 1 批 `V18` 落 4 列 `TEXT` → 第 2 批 `V19` 落 A 组其余 18 列
  `TEXT` → 第 3 批 `V20` 落 10 列已证 `MEDIUMTEXT` → 第 4a 批写入方加固 + 第
  4b 批 `V22` 落 15 列加固 `TEXT`/`MEDIUMTEXT`）**：第 1 批跑通共享 `TEXT` 工
  具链、聚合预检护栏、MySQL/H2 校验与发布流程；第 2 批完成 A 组全部 22 个已证
  受限列；第 3 批在不改变任何应用层契约的前提下将 10 个已证 `<= 8 MiB` 的
  B/C/E 组字段直接落到 `MEDIUMTEXT`；第 4 批将写入方/配置上限加固（PR #23343）
  与 DDL 收窄（`V22`）解耦，使线上可先部署加固写入方再安全执行表结构收窄。
- **由 `appliedPrefix` 与 `targetScripts` 自动推导缩容列的预检护栏**：只检查
  当前库中已存在且即将缩容的列（`LONGTEXT`/`MEDIUMTEXT -> TEXT` 上限 `65,535`
  B；`LONGTEXT -> MEDIUMTEXT` 上限 `16,777,215` B），避免 `V1 -> V22` 跨版本
  升级时查询尚未新增的列；同表列合并为单次聚合扫描；并天然复用至后续 `V23+`
  缩容批次。
- **`TEXT` 最小 `COLUMN_SIZE = 16,383` + MySQL 精确 `TYPE_NAME` 校验**：适配
  MySQL 8.4 `utf8mb4` 下 `CHARACTER_MAXIMUM_LENGTH = floor(65535 / 4) =
16,383`，在 H2 上拦截 `TINYTEXT`（`63`/`255`）和窄 `VARCHAR`（`< 16,383`），
  并在 MySQL 上对 `TEXT`/`MEDIUMTEXT`/`LONGTEXT`/`TINYTEXT`/`VARCHAR` 保持精确
  fail-closed 类型漂移拒绝。
- **`V18`、`V19`、`V20` 与 `V22` 每列使用独立 `ALTER TABLE` 语句**：与
  `V10`/`V16`/`V17` 保持一致，确保 H2 `MODE=MySQL` 与 MySQL 8.4 行为完全一致。

## 约束与风险

- **尚无线上实测数据**：56 列审计基于源码分析，线上存量库可能存在旧版本遗留
  或移除可选 `CHECK` 约束后写入的异常行；由迁移前聚合 `OCTET_LENGTH` 护栏兜底。
- **第 2 批（`V19`）生成列耦合**：`ma_session_journal_tx.operation`
  （`is_activation_record`）与 `ma_runtime_binding.provision_seed_ciphertext`
  （`is_provision_seeded`）被虚拟生成列引用；两者的 `MODIFY COLUMN ... TEXT`
  已在真实 MySQL 8.4 与 H2 `MODE=MySQL` 实测通过，并由集成测试覆盖升级前后的生
  成列计算结果。
- **不承诺磁盘节省**：`TEXT` 系列均为变长存储（仅长度前缀 2–4 字节差异），改
  进价值在于容量约束与代码可维护性而非磁盘压缩。

## 验证计划

- **Schema 工具单元测试（H2）**：
  - `ManagedSchemaIncrementalDdlTest`：`CREATE TABLE` 与
    `ALTER TABLE ... MODIFY COLUMN ... TEXT` 解析折叠及保留既有 `CHECK` 约束。
  - `ManagedSchemaCatalogTest`：放行 H2 `TEXT`（`CHARACTER VARYING`），拒绝
    `VARCHAR(255)`/`VARCHAR(8192)` 与非字符类型；验证 MySQL 模式下期望 `TEXT`
    却为 `LONGTEXT`/`MEDIUMTEXT`/`TINYTEXT`/`VARCHAR`（以及期望 `LONGTEXT` 却
    为 `TEXT`）均失败。
  - `ManagedSchemaConfigurationTest`、`ManagedLocalH2MigrationTest` 与
    `ManagedSchemaTextNarrowingTest`：`V22` 全新初始化、`V1..V21 -> V22` 升级、
    `V19`/`V20`/`V22` 生成列与 CHECK 约束保留（含 `ck_ma_storage_registered`、
    `ck_ma_record_role`）、`V20` 下 `65,536` 字节内联契约保留、存量行超过
    `65,535` 字节（`TEXT`）或 `16,777,215` 字节（`MEDIUMTEXT`，含多字节
    UTF-8 与精确边界，覆盖 `V18`/`V19`/`V20`/`V22`）时在 DDL 前中止且不泄露原
    文，以及 `V17`/`V18`/`V19`/`V21` 旧版本在 Flyway 与 Broker 双路径拒绝
    `V22` 数据库。
  - Shell 环境变量与权限规则持久化测试：覆盖多字节 UTF-8、JSON 转义（`"`/`\`）、
    `null` 删除项、Session 更新、Turn 冻结快照与幂等重试。
  - `ClassSizeRatchetTest`、`ModuleArchitectureTest` 与两套 Checkstyle 规则。
- **MySQL 8.4 集成测试（`ManagedSchemaMySqlIT`、
  `ManagedSchemaTextNarrowingMySqlIT` 与
  `ManagedSchemaBatch4TextNarrowingMySqlIT`）**：
  - 全新初始化（Flyway 与 Broker 一致性）及 `V10..V21 -> V22` 升级保留存量行、
    生成列（`is_activation_record`、`is_provision_seeded`）与 CHECK 约束
    （`ck_ma_session_model_config`、`ck_ma_session_external_package_child_proof`、
    `ck_ma_storage_registered`、`ck_ma_record_role`），确认全部 28 个收窄
    `TEXT` 列满足 `DATA_TYPE = 'text'`（`65,535` B）、全部 19 个收窄
    `MEDIUMTEXT` 列满足 `DATA_TYPE = 'mediumtext'`（`16,777,215` B）且可空性
    一致。
  - 真实 MySQL `TEXT` 与 `MEDIUMTEXT` 元数据放行与精确类型漂移拒绝（`LONGTEXT`、
    `MEDIUMTEXT`、`TINYTEXT`、`VARCHAR(255)` vs `TEXT`；`LONGTEXT`、`TEXT` vs
    `MEDIUMTEXT`；`TEXT` vs 保留 `LONGTEXT`，含 `V22` 各列）。
  - 严格 SQL 模式下 `65,535` 字节（`TEXT`）与 `16,777,215` 字节（`MEDIUMTEXT`）
    写入成功、`+1` 字节写入拒绝（MySQL 错误 1406）；`V17 -> V22`、`V18 -> V22`、
    `V19 -> V22` 与 `V21 -> V22` 存在超限存量行时在任何 `ALTER TABLE` 前中止
    （所有前序表均保持升级前版本与类型不动）。

## 验收标准

- 56 个 `LONGTEXT` 列全部记录生产写入方、编码后字节上限或剩余不确定性、目标
  类型与选型依据，并附纯聚合 `OCTET_LENGTH` 预检 SQL。
- DDL 解析、迁移折叠及 Server/Broker 启动校验全面支持 `TEXT`，MySQL 对
  `TEXT`/`MEDIUMTEXT`/`LONGTEXT` 类型不匹配继续 fail-closed 拒绝，H2 元数据
  正确放行。
- 存在超限存量行时迁移前护栏安全中止，不截断、不输出载荷原文。
- 新增未标 `compat_` 的 `V18`（4 列 `TEXT`）、`V19`（18 列 `TEXT`）、`V20`
  （10 列 `MEDIUMTEXT`）与 `V22`（6 列 `TEXT` + 9 列 `MEDIUMTEXT`）迁移收窄
  47 个受限列且不修改已发布 `V1`–`V21`，在 H2 与真实 MySQL 8.4 上完成全新初
  始化、`V17`/`V18`/`V19`/`V21 -> V22` 升级、生成列与 CHECK 约束兼容、
  `65,535`/`65,536` 与 `16,777,215`/`16,777,216` 边界、Shell/权限业务流与
  `V17`/`V18`/`V19`/`V21` 旧版本拒绝验证。

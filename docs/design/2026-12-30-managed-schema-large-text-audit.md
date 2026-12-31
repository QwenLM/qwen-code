# Managed Schema Large-Text Column Audit and `TEXT` Support

[English](2026-12-30-managed-schema-large-text-audit.md) | [简体中文](2026-12-30-managed-schema-large-text-audit.zh-CN.md)

Status: Proposed; Batch 1 (`V18`), Batch 2 (`V19`), Batch 3 (`V20`), and Batch 4
(`V22`) implemented. Date: 2026-12-30. Issue:
[#23252](https://github.com/QwenLM/qwen-code/issues/23252).

## Problem and Current State

At schema version `V17`, the Managed Agent schema declares **56 `LONGTEXT`
columns across 30 tables**. Small bounded settings (such as 8 KiB permission
rules and 8 KiB Shell environments) share the same 4 GiB column declaration as
unbounded multi-message queue snapshots and private side-query histories.

Because MySQL `LONGTEXT`, `MEDIUMTEXT`, and `TEXT` are variable-length types,
narrowing column declarations does **not** imply substantial disk-space
savings. The goal is to establish explicit storage bounds so MySQL strict SQL
mode rejects oversized writes and maintainers can see each column's intended
payload ceiling in the DDL.

Three technical gaps blocked narrowing before this change:

1. **Missing `TEXT` support in shared schema tooling.**
   `ManagedSchemaDdlParser.SUPPORTED_TYPES` and
   `ManagedSchemaCatalog.compatibleType` omit `TEXT`, and
   `ManagedSchemaCatalog.validateColumns` applies a `>= 1,048,576` capacity
   floor and exact MySQL `TYPE_NAME` check only to `LONGTEXT`, `MEDIUMTEXT`,
   `MEDIUMBLOB`, and `LONGBLOB`. Narrowing a column to `TEXT` without updating
   the tooling prevents Server and Broker startup.
2. **Unverified encoded byte bounds and off-by-one 64 KiB contracts.**
   MySQL `TEXT` holds at most **65,535 bytes** and `MEDIUMTEXT` holds at most
   **16,777,215 bytes**. Several columns (for example `ma_message.parts_json`,
   `ma_public_event.text`, and `ma_runtime_binding.resource_handle_json`)
   accept exactly **65,536 bytes**, leaving a one-byte gap against `TEXT`.
   Other columns can expand via JSON escaping (up to 2× for `"`/`\` or 6× for
   C0 control characters `\u00XX`), UTF-8 multi-byte characters (up to 4 bytes
   per code point), null removal entries, or `SecretProtector` ciphertext
   encoding.
3. **No pre-migration safety guard against incompatible rows.**
   Because MySQL `ALTER TABLE` statements commit implicitly per statement and
   H2 maps `TEXT` to a wide `CHARACTER VARYING` column, applying a multi-table
   narrowing migration directly could leave a MySQL catalog partially migrated
   if an existing row exceeded the target byte limit (for example, on a
   deployment where optional `CHECK` constraints were dropped).

## Goals and Scope Boundaries

### In Scope

- Record a complete source-based audit of all **56 `LONGTEXT` columns across
  30 tables** at `V17`: production writers, validators, encoded UTF-8 byte
  upper bounds or remaining uncertainties, target SQL type, and rationale.
- Add `TEXT` support to `ManagedSchemaDdlParser`, `ManagedSchemaDdlAlterFolder`,
  and `ManagedSchemaCatalog` across Server and Broker startup validation for
  both MySQL 8.4 and H2 (`MODE=MySQL`).
- Add an aggregate-only `OCTET_LENGTH` pre-migration guard in `ManagedSchema`
  and `ManagedSchemaConfiguration` that checks every narrowed text column
  already present in the database before `flyway.migrate()` runs, aborting
  before any DDL if incompatible rows exist and never truncating or logging
  payloads.
- Ship Batch 1 as incremental migration
  `V18__narrow_session_turn_bounded_text_columns.sql` narrowing four proven
  bounded columns (`ma_session.permission_rules_json`,
  `ma_session.shell_environment_json`, `ma_turn.permission_rules_json`, and
  `ma_turn.shell_environment_json`) from `LONGTEXT` to `TEXT`.
- Ship Batch 2 as incremental migration
  `V19__narrow_remaining_group_a_bounded_text_columns.sql` narrowing the
  remaining 18 proven bounded Group A columns across 13 tables from `LONGTEXT`
  to `TEXT` (completing all 22 Group A columns, with verified MySQL 8.4 and H2
  `MODIFY COLUMN` compatibility for generated-column-referenced columns
  `ma_session_journal_tx.operation` and
  `ma_runtime_binding.provision_seed_ciphertext`).
- Ship Batch 3 as incremental migration
  `V20__narrow_bounded_mediumtext_columns.sql` narrowing 10 proven bounded
  Group B, C, and E columns across 6 tables from `LONGTEXT` to `MEDIUMTEXT`
  (`16,777,215` bytes max, all with existing encoded UTF-8 upper bounds
  `<= 8 MiB` and zero application-contract changes).
- Ship Batch 4 as incremental migration
  `V22__narrow_hardened_large_text_columns.sql` (following
  `V21__managed_host_instructions.sql`, which added no `LONGTEXT` columns)
  narrowing 15 newly writer- and config-hardened Group B, C, and E columns
  across 12 tables — 6 to `TEXT` (`65,535` bytes max) and 9 to `MEDIUMTEXT`
  (`16,777,215` bytes max) — after PR
  [#23343](https://github.com/QwenLM/qwen-code/pull/23343) bounds all 15
  writers, bringing total narrowed columns to 47 of 56.
- Document operator preflight SQL, older-binary behavior, rollout order, and
  rollback procedure.

### Out of Scope

- Narrowing the remaining 9 `LONGTEXT` columns: 8 permanently retained
  `LONGTEXT` columns whose valid payloads can exceed `16 MiB` under current
  contracts (`ma_turn.input_json`, `ma_user_message.input_json`,
  `ma_public_event.data_json`, `ma_agent_definition.definition_json`,
  `ma_side_query.private_history_json`, `ma_user_message_command.result_json`,
  `ma_operation.request_json`, and `ma_operation.result_json`), plus
  `ma_request_receipt.result_json` deferred pending SPI receipt cap alignment.
- Tightening existing 65,536-byte application contracts (such as
  `ProjectedMessageParts` or `RuntimeResourceHandle`).
- Editing `V1__managed_schema.sql` or any shipped `V2`–`V21` migration in
  place.
- Marking any type-narrowing migration with the additive `compat_` prefix.

## Proposed Solution

### 1. Shared Schema Tooling for `TEXT`

- **`ManagedSchemaDdlParser`**: Add `"TEXT"` to `SUPPORTED_TYPES`.
  `ManagedSchemaDdlAlterFolder` already folds `ALTER TABLE ... MODIFY COLUMN`
  by replacing the `ColumnSpec` while preserving table `CHECK` constraints,
  indexes, and keys.
- **`ManagedSchemaCatalog.compatibleType`**: Map `"TEXT"` alongside
  `"LONGTEXT"` and `"MEDIUMTEXT"` to `Types.LONGVARCHAR`, `Types.CLOB`, and
  `Types.VARCHAR` (MySQL Connector/J reports `Types.LONGVARCHAR` with
  `TYPE_NAME = "TEXT"`; H2 2.4 in `MODE=MySQL` maps `TEXT` to
  `CHARACTER VARYING(1000000000)` with `Types.VARCHAR`).
- **`ManagedSchemaCatalog.validateColumns`**:
  - Keep `meta.size() < 1_048_576` for `LONGTEXT`, `MEDIUMTEXT`, `MEDIUMBLOB`,
    and `LONGBLOB`.
  - Add a separate floor for `TEXT`: reject when `meta.size() < 16_383`. In
    MySQL 8.4 with `utf8mb4` (4 bytes per character), Connector/J reads
    `INFORMATION_SCHEMA.COLUMNS.CHARACTER_MAXIMUM_LENGTH` as `COLUMN_SIZE`,
    which is `floor(65535 / 4) = 16,383` for `TEXT` and `63` (or `255` under
    `latin1`) for `TINYTEXT`. On H2 (`MODE=MySQL`), `TEXT` reports
    `1,000,000,000`, while narrow `VARCHAR(255)` or `VARCHAR(8192)` columns
    are rejected.
  - Add `"TEXT"` to the exact MySQL `TYPE_NAME` check
    (`"MySQL".equals(snapshot.product())`), so a MySQL catalog holding
    `LONGTEXT`, `MEDIUMTEXT`, `TINYTEXT`, or `VARCHAR` where the DDL declares
    `TEXT` (and vice versa) fails closed at both Server and Broker startup.

### 2. Aggregate-Only `OCTET_LENGTH` Pre-Migration Guard

`ManagedSchema.validateNarrowingPreflight(DataSource, appliedPrefix, targetScripts)`
compares the folded DDL of the already-applied migration prefix against the
target migration chain before `flyway.migrate()` runs in
`ManagedSchemaConfiguration`:

- Only columns present in **both** `appliedPrefix` and `targetScripts` whose
  declared type narrows (`LONGTEXT`/`MEDIUMTEXT -> TEXT` with limit `65,535`
  bytes, or `LONGTEXT -> MEDIUMTEXT` with limit `16,777,215` bytes) are
  inspected. Upgrading directly from `V1`–`V16` to `V18` therefore checks only
  `permission_rules_json` (because `shell_environment_json` does not exist
  until `V17` creates it as `NULL`), while upgrading from `V17` to `V18`
  checks all four Batch 1 columns.
- Narrowed columns on the same table are queried in a single aggregate-only
  SQL statement using `COALESCE(MAX(OCTET_LENGTH(col)), 0)` and
  `COALESCE(SUM(CASE WHEN OCTET_LENGTH(col) > ? THEN 1 ELSE 0 END), 0)`.
- Neither the query nor the error message ever selects, truncates, or logs raw
  column payloads. If any column has `oversized_rows > 0`, startup aborts with
  `IllegalStateException` listing only `table.column`, type transition, byte
  limit, observed maximum byte length, and oversized row count — before any
  `ALTER TABLE` runs.

### 3. Batch 1 Migration (`V18`)

`V18__narrow_session_turn_bounded_text_columns.sql` uses four standalone
`ALTER TABLE ... MODIFY COLUMN ... TEXT NULL COMMENT ...` statements (one per
column for full H2 `MODE=MySQL` and MySQL 8.4 compatibility) on:

1. `ma_session.permission_rules_json` — hard-capped at **8,192 bytes** by
   `HostedPermissionRules.copyOf` and `ck_ma_session_permission_rules`.
2. `ma_session.shell_environment_json` — hard-capped at **16,545 bytes**
   without nulls (up to **19,689 bytes** if null entries were ever supplied)
   under `ManagedShellEnvironment.requireLimits` (`<= 32` ASCII keys `<= 128`
   B, `<= 1,024` UTF-8 B per value, `<= 8,192` B combined non-null names and
   values, C0/C1 control characters and surrogates forbidden so Jackson escapes
   only `"` and `\` at 2×).
3. `ma_turn.permission_rules_json` — frozen copy of Session rules,
   hard-capped at **8,192 bytes** by `ck_ma_turn_permission_rules`.
4. `ma_turn.shell_environment_json` — frozen map over all `<= 32` allowlisted
   keys including `null` removal members (`<= 24` null entries of 128-byte
   keys at 135 B each plus 8 full non-null entries with 2× escaping and
   delimiters = **19,689 bytes** strict maximum, 30.0% of `TEXT`).

The migration file is intentionally **not** named `V18__compat_*`: narrowing a
column type violates the additive `compat` policy documented in
[2026-12-21-managed-schema-compatible-migrations.md](2026-12-21-managed-schema-compatible-migrations.md).

### 3a. Batch 2 Migration (`V19`)

`V19__narrow_remaining_group_a_bounded_text_columns.sql` narrows the remaining
18 proven bounded Group A columns across 13 tables from `LONGTEXT` to `TEXT`
using 18 standalone `ALTER TABLE ... MODIFY COLUMN ... TEXT [NULL|NOT NULL]
COMMENT ...` statements preserving each column's existing nullability and
comment:

- `ma_session.model_config_ciphertext` (`NULL`, `<= 10,964 B` AES-GCM /
  `<= 49,152 B` SPI; preserves `ck_ma_session_model_config`)
- `ma_session_deliverable.metadata_json` (`NULL`, `<= 16,384 B`)
- `ma_session_journal_tx.operation` (`NOT NULL`, `<= 499 B`; referenced by
  indexed virtual generated column `is_activation_record`, verified on MySQL
  8.4 and H2)
- `ma_pr_watch_binding.events_json` (`NOT NULL`, `<= 45 B`)
- `ma_ops_audit_log.result_json` (`NOT NULL`, `<= 4,759 B`)
- `ma_side_query.source_json` (`NOT NULL`, `<= 378 B`)
- `ma_operation.verification_request_json` (`NULL`, `<= 293 B`)
- `ma_extension_package.{manifest_json, source_json, standalone_skill_json}`
  (`NOT NULL`/`NULL`/`NULL`, `<= 1,910 B` / `<= 1,973 B` / `<= 24,781 B`)
- `ma_extension_source_import.request_json` (`NOT NULL`, `<= 1,854 B`)
- `ma_extension_settings.{encrypted_values, configured_keys_json}`
  (`NOT NULL`/`NOT NULL`, `<= 49,152 B` SPI / `<= 8,006 B`)
- `ma_runtime_binding.{provision_seed_ciphertext, runtime_credential_ciphertext}`
  (`NULL`/`NULL`, `<= 49,152 B` SPI each; `provision_seed_ciphertext` is
  referenced by CHECK-constrained virtual generated column
  `is_provision_seeded`, verified on MySQL 8.4 and H2)
- `ma_channel_segment.provider_receipt_json` (`NULL`, `<= 3,074 B`)
- `ma_delivery.{provider_receipt_json, payload_json}` (`NULL`/`NOT NULL`,
  `<= 3,074 B` / `<= 417 B` current max)

Like `V18`, `V19` is intentionally **not** named `V19__compat_*`, and reuses
the generic `ManagedSchema.validateNarrowingPreflight` guard automatically
across all 13 tables present in the applied prefix.

### 3b. Batch 3 Migration (`V20`)

`V20__narrow_bounded_mediumtext_columns.sql` narrows 10 proven bounded Group B,
C, and E columns across 6 tables from `LONGTEXT` to `MEDIUMTEXT` (`16,777,215`
bytes max) using 10 standalone `ALTER TABLE ... MODIFY COLUMN ... MEDIUMTEXT
[NULL|NOT NULL] COMMENT ...` statements preserving every column's existing
nullability, comment, and check constraints, with zero application-validator
or contract changes:

- `ma_session.external_package_child_proof_json` (`NULL`, `<= 35,538 B`
  production writer / `<= 65,536 B` V2 CHECK preserved untouched)
- `ma_message.parts_json` (`NOT NULL`, `<= 65,536 B` exact inclusive inline
  contract before `ma_resource` offload)
- `ma_message.attributes_json` (`NOT NULL`, `<= 8,388,629 B` / ~8.00 MiB via
  `MAX_ATTACHMENT_INPUT_BYTES = 8 MiB`; all other shapes `<= ~1 MiB`)
- `ma_public_event.text` (`NULL`, `<= 65,536 B` exact `16,384` code points × 4
  UTF-8 bytes)
- `ma_runtime_binding.resource_handle_json` (`NULL`, `<= 65,536 B` exact
  inclusive `RuntimeResourceHandle.MAXIMUM_BYTES`)
- `ma_runtime_binding.loss_evidence_json` (`NULL`, `<= ~156,000 B` worst case)
- `ma_runtime_binding.stop_evidence_json` (`NULL`, `<= ~156,000 B` worst case)
- `ma_runtime_binding.drain_receipt_json` (`NULL`, `<= ~138,200 B` worst case)
- `ma_side_query.answer_text` (`NULL`, `<= 1,048,576 B` exact 1 MiB UTF-8 cap)
- `ma_operation_work.payload_json` (`NOT NULL`, `<= ~1.6 MiB` worst case
  double-JSON-encoded 256 KiB work rows)

Like `V18` and `V19`, `V20` is intentionally **not** named `V20__compat_*`, and
exercises the `LONGTEXT -> MEDIUMTEXT` (`16,777,215`-byte) path of
`ManagedSchema.validateNarrowingPreflight` across all 6 tables present in the
applied prefix.

### 3c. Batch 4 Migration (`V22`)

After `V21__managed_host_instructions.sql` (which adds no `LONGTEXT` columns)
and writer/config bounds hardening in PR
[#23343](https://github.com/QwenLM/qwen-code/pull/23343),
`V22__narrow_hardened_large_text_columns.sql` narrows 15 hardened Group B, C,
and E columns across 12 tables using 15 standalone `ALTER TABLE ... MODIFY
COLUMN ... [TEXT|MEDIUMTEXT] [NULL|NOT NULL] COMMENT ...` statements preserving
every column's existing nullability, comment, and check constraints
(`ck_ma_storage_registered` on `ma_storage`, `ck_ma_record_role` on
`ma_session_record`):

- **6 columns narrowed from `LONGTEXT` to `TEXT` (`65,535` bytes max):**
  - `ma_event_stream.output_ranges_json` (`NULL`, bounded to `<= 65,535 B`
    UTF-8 in `JdbcManagedTaskEventStore`)
  - `ma_operation.lifecycle_effects_receipt_json` (`NULL`, bounded to
    `<= 65,535 B` UTF-8 in `JdbcWorkspaceLifecycleStore`)
  - `ma_storage.registration_json` (`NULL`, SSH identity key whitelisting plus
    `<= 65,535 B` UTF-8 cap in `ExternalStorageRegistrationStore` and
    `JdbcSshWorkspaceStore`; preserves `ck_ma_storage_registered`)
  - `ma_side_query.usage_json` (`NULL`, bounded to `<= 32,768 B` UTF-8 in
    `SideQueryRequests`)
  - `ma_session_worktree.plan_json` (`NOT NULL`, bounded to `<= 65,535 B` UTF-8
    in `JdbcSessionWorktreeStore`)
  - `ma_session_worktree.identity_json` (`NULL`, closed SSH target identity
    schema plus `<= 65,535 B` UTF-8 cap in `SshSessionWorktreeOperations` and
    `JdbcSessionWorktreeStore`)
- **9 columns narrowed from `LONGTEXT` to `MEDIUMTEXT` (`16,777,215` bytes
  max):**
  - `ma_session_record.options_json` (`NULL`, `<= 16,777,215 B` UTF-8 cap in
    `ManagedActionJournalValidation` and `SideQueryConversation`, plus `512 B`
    per-turn-id cap; preserves `ck_ma_record_role`)
  - `ma_workspace.conflict_paths` (`NULL`, per-path truncation and `4 MiB`
    service budget in `ChildWorkspaceService` plus `<= 16,777,215 B` store cap
    in `JdbcChildWorkspaceStore`)
  - `ma_extension_package.permission_declarations_json` (`NULL`,
    `<= 16,777,215 B` UTF-8 cap in `JdbcExtensionPackageRepository`)
  - `ma_tool_execution.reference_json` (`NOT NULL`, `<= 16,777,215 B` UTF-8 cap
    including `BigDecimal` plain-format checks in `ToolExecutionRecord` and
    `ToolExecutionRows`)
  - `ma_tool_execution.result_json` (`NULL`, same `<= 16,777,215 B` UTF-8 cap
    in `ToolExecutionRecord` and `ToolExecutionRows`)
  - `ma_runtime_stage.entry_json` (`NOT NULL`, `<= 16,777,215 B` UTF-8 cap in
    `RuntimeStageStore` and `JdbcRuntimeStageStore`)
  - `ma_channel_instance.policy_json` (`NOT NULL`, `@Size(max = 256)` on
    `ChannelPolicy.allowedSenders` elements plus `<= 16,777,215 B` UTF-8 cap in
    `JdbcChannelInstanceStore`)
  - `ma_client_files_request.payload_json` (`NOT NULL`, boot-time ceiling
    `<= 16,777,215` on `qwen.managed-agent.client-files.max-payload-bytes` plus
    store-level UTF-8 byte enforcement in `ClientFilesRelayStore`)
  - `ma_client_files_request.response_json` (`NULL`, same `<= 16,777,215 B`
    config and store ceiling in `ClientFilesRelayStore`)

Like `V18`–`V20`, `V22` is intentionally **not** named `V22__compat_*`, and
reuses `ManagedSchema.validateNarrowingPreflight` across all 12 tables (6
`TEXT` checks at `65,535` bytes and 9 `MEDIUMTEXT` checks at `16,777,215`
bytes). Deploy PR [#23343](https://github.com/QwenLM/qwen-code/pull/23343)
before applying `V22` so live writers cannot emit new oversized rows.

### 4. Aggregate-Only Operator Preflight Queries

Operators must run read-only aggregate queries before applying any narrowing
migration. Never select or dump raw column values and never truncate existing
rows.

**Batch 1 (`V18`, target `TEXT` limit `65,535` bytes):**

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

**Batch 2 (`V19`, target `TEXT` limit `65,535` bytes across 13 tables):**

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

**Batch 3 (`V20`, target `MEDIUMTEXT` limit `16,777,215` bytes across 6 tables):**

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

**Batch 4 (`V22`, target `TEXT` `65,535` B on 6 columns and `MEDIUMTEXT`
`16,777,215` B on 9 columns across 12 tables):**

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

**Reusable template for later batches (`65535` for `TEXT`, `16777215` for
`MEDIUMTEXT`):**

```sql
SELECT
  COALESCE(MAX(OCTET_LENGTH(<column_name>)), 0) AS max_bytes,
  COALESCE(SUM(CASE WHEN OCTET_LENGTH(<column_name>) > <target_byte_limit> THEN 1 ELSE 0 END), 0) AS oversized_rows
FROM <table_name>;
```

Abort the narrowing migration immediately if any `oversized_*` count is
non-zero.

### 5. Complete 56-Column Audit Matrix (`V17`, 30 Tables)

> This is a **source-based assessment** at `V17`. No live production data
> distribution was measured. Every later migration batch requires live
> `OCTET_LENGTH` verification before narrowing. MySQL byte ceilings: `TEXT` =
> **65,535 B**, `MEDIUMTEXT` = **16,777,215 B**, `LONGTEXT` =
> **4,294,967,295 B**. Paths are relative to `packages/managed-agent-server/`
> unless prefixed with `packages/sdk-java/`.

#### Summary by Audited Recommendation

| Group     | Columns | Audited Recommendation Breakdown                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------- | ------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A         |      22 | All **22 → `TEXT`** (4 in Batch 1 `V18`; 18 in Batch 2 `V19`, with MySQL 8.4 and H2 generated-column compatibility verified).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| B         |       6 | All **6 → `MEDIUMTEXT`**: **4 in Batch 3 `V20`** (`ma_message.parts_json`, `ma_public_event.text`, `ma_runtime_binding.resource_handle_json`, `ma_session.external_package_child_proof_json`, preserving existing `65,536 B` contracts and V2 CHECK); **2 in Batch 4 `V22`** (`ma_client_files_request.{payload_json, response_json}`, after PR #23343 added the `<= 16,777,215` config and store ceiling).                                                                                                                                                                                                                                              |
| C         |      14 | **4 → `MEDIUMTEXT` in Batch 3 `V20`** (`ma_runtime_binding.{loss_evidence_json, stop_evidence_json, drain_receipt_json}`, `ma_side_query.answer_text`); **5 → `MEDIUMTEXT` in Batch 4 `V22`** (`ma_channel_instance.policy_json`, `ma_extension_package.permission_declarations_json`, `ma_workspace.conflict_paths`, `ma_tool_execution.{reference_json, result_json}`, after PR #23343 writer hardening); **1 → deferred `LONGTEXT`** (`ma_request_receipt.result_json`, pending SPI receipt cap); **4 → retain `LONGTEXT`** (`ma_turn.input_json`, `ma_user_message.input_json`, `ma_public_event.data_json`, `ma_agent_definition.definition_json`). |
| D         |       2 | **2 → retain `LONGTEXT`** (aggregate history/queue snapshots provably exceed `16 MiB`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| E         |      12 | **2 → `MEDIUMTEXT` in Batch 3 `V20`** (`ma_message.attributes_json`, `ma_operation_work.payload_json`); **6 → `TEXT` in Batch 4 `V22`** (`ma_event_stream.output_ranges_json`, `ma_operation.lifecycle_effects_receipt_json`, `ma_storage.registration_json`, `ma_side_query.usage_json`, `ma_session_worktree.{plan_json, identity_json}`, after PR #23343 hardening); **2 → `MEDIUMTEXT` in Batch 4 `V22`** (`ma_runtime_stage.entry_json`, `ma_session_record.options_json`, after PR #23343 hardening); **2 → retain `LONGTEXT`** (`ma_operation.{request_json, result_json}`).                                                                      |
| **Total** |  **56** | **47 narrowed in `V18`–`V20` + `V22`** (28 `TEXT` + 19 `MEDIUMTEXT`); **9 remain `LONGTEXT`** (8 permanently retained + 1 deferred `ma_request_receipt.result_json`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

#### Group A — 22 Columns (`TEXT` Candidates)

| #   | Table.Column                                       | Production Writers                                                                                                                                                                     | Encoded UTF-8 Bound / Uncertainty                                                                                                                                                                                                            | Chosen Type & Batch        |
| --- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| 1   | `ma_session.permission_rules_json`                 | `AgentSessionPolicies.changeSessionApproval`, `ChildSessionAdmissions.insertChildSession`                                                                                              | **8,192 B** exact (`HostedPermissionRules.copyOf` + `ck_ma_session_permission_rules`).                                                                                                                                                       | `TEXT` (**Batch 1 / V18**) |
| 2   | `ma_session.shell_environment_json`                | `JdbcShellEnvironmentStore.replace`, `start`                                                                                                                                           | **16,545 B** exact without nulls (19,689 B with nulls) under `ManagedShellEnvironment.requireLimits`.                                                                                                                                        | `TEXT` (**Batch 1 / V18**) |
| 3   | `ma_session.model_config_ciphertext`               | `ManagedSessionModelConfigs.save` (including `inherit`)                                                                                                                                | **10,964 B** with built-in `AesGcmSecretProtector` (`<= 8,192 B` plaintext + 29 B framing, Base64); **49,152 B** worst-case arbitrary `SecretProtector` SPI (`ProtectedSecret.MAXIMUM_CIPHERTEXT_LENGTH = 16,384` UTF-16 chars × 3 UTF-8 B). | `TEXT` (**Batch 2 / V19**) |
| 4   | `ma_turn.permission_rules_json`                    | `AgentSessionCommands.insertTurn`                                                                                                                                                      | **8,192 B** exact (copied from `ma_session` + `ck_ma_turn_permission_rules`).                                                                                                                                                                | `TEXT` (**Batch 1 / V18**) |
| 5   | `ma_turn.shell_environment_json`                   | `JdbcShellEnvironmentStore.freeze`                                                                                                                                                     | **19,689 B** exact (8 non-null entries with 2× escaping + 24 null 128-byte keys + delimiters).                                                                                                                                               | `TEXT` (**Batch 1 / V18**) |
| 6   | `ma_session_deliverable.metadata_json`             | `JdbcManagedDeliverableStore.applyUpsert` (3 SQL sites)                                                                                                                                | **16,384 B** exact (`DeliverableValidation.validateMetadata` checks serialized UTF-8 bytes `<= 16 * 1024`).                                                                                                                                  | `TEXT` (**Batch 2 / V19**) |
| 7   | `ma_session_journal_tx.operation`                  | `JournalCommit.applyAdmitted`                                                                                                                                                          | **499 B** exact (`ManagedIdentityRef.encode(512, operation, commandId)` tighter than `validateText(..., 4096)`). _Note_: referenced by generated column `is_activation_record`; MySQL 8.4 and H2 `MODIFY COLUMN` verified.                   | `TEXT` (**Batch 2 / V19**) |
| 8   | `ma_pr_watch_binding.events_json`                  | `JdbcPrWatchBindingStore.bind`                                                                                                                                                         | **45 B** exact (deduplicated subset of 3 enum names in `PrWatchOperations`). Future enum additions stay < 1 KiB.                                                                                                                             | `TEXT` (**Batch 2 / V19**) |
| 9   | `ma_ops_audit_log.result_json`                     | `ManagedOpsAuditStore.recordHarnessDrain`, `recordTenantThrottle`                                                                                                                      | **4,759 B** worst case (`ManagedOpsService.requireText` allows C0 controls at 6× escaping). Future ops receipt shapes expected small.                                                                                                        | `TEXT` (**Batch 2 / V19**) |
| 10  | `ma_side_query.source_json`                        | `ManagedSideQueryStore.admit`                                                                                                                                                          | **378 B** exact (closed 7-field `ManagedSideQueryModels.Prefix` of longs and SHA-256 hex digests).                                                                                                                                           | `TEXT` (**Batch 2 / V19**) |
| 11  | `ma_operation.verification_request_json`           | `ToolPublicationDataStore.submitVerification`                                                                                                                                          | **293 B** exact (`seal`: 3 SHA-256 digests + `segmentCount` + `byteLength`; `prefix`/`finish`/`publish`: 163 B).                                                                                                                             | `TEXT` (**Batch 2 / V19**) |
| 12  | `ma_extension_package.manifest_json`               | `JdbcExtensionPackageRepository.preparePublish`                                                                                                                                        | **1,910 B** exact (re-serialized closed `Manifest` record with strict per-field bounds; watchpoint: raw upload limit `MAX_MANIFEST_BYTES = 65,536 B`).                                                                                       | `TEXT` (**Batch 2 / V19**) |
| 13  | `ma_extension_package.source_json`                 | `JdbcExtensionPackageRepository.preparePublish`                                                                                                                                        | **1,973 B** exact (closed `SourceOrigin` with validated `Reference` + two 64-hex digests).                                                                                                                                                   | `TEXT` (**Batch 2 / V19**) |
| 14  | `ma_extension_package.standalone_skill_json`       | `JdbcExtensionPackageRepository.preparePublish`                                                                                                                                        | **24,781 B** worst case (`AgentDefinitionExtensions.validSkillMetadata` caps `description <= 4,096` UTF-8 B; does not ban C0 controls so 6× escaping applies).                                                                               | `TEXT` (**Batch 2 / V19**) |
| 15  | `ma_extension_source_import.request_json`          | `JdbcExtensionPackageRepository.prepareSourceImportOrFindSettled`                                                                                                                      | **1,854 B** exact (closed `SourceImport(Reference, Target)`).                                                                                                                                                                                | `TEXT` (**Batch 2 / V19**) |
| 16  | `ma_extension_settings.encrypted_values`           | `JdbcExtensionPackageRepository.saveSettings`, `JdbcWorkspaceGitHubCredentialStore.insertRevisionLocked`                                                                               | **10,964 B** (`MAX_SETTINGS_BYTES = 8,192 B` + AES-GCM), **16,384 B** (GitHub token + AES-GCM), **49,152 B** worst-case arbitrary `SecretProtector` SPI (`ProtectedSecret` hard cap).                                                        | `TEXT` (**Batch 2 / V19**) |
| 17  | `ma_extension_settings.configured_keys_json`       | `JdbcExtensionPackageRepository.saveSettings`, `JdbcWorkspaceGitHubCredentialStore.insertRevisionLocked`                                                                               | **8,006 B** exact under `MAX_SETTINGS_BYTES = 8,192 B` (16,769 B from `validSettings` alone; 48 B for GitHub credentials).                                                                                                                   | `TEXT` (**Batch 2 / V19**) |
| 18  | `ma_runtime_binding.provision_seed_ciphertext`     | `JdbcRuntimeBindingRepository.insertBinding`                                                                                                                                           | **1,920 B** (`RuntimeProvisionSeed.create` + AES-GCM), **16,384 B** AES-GCM hard cap, **49,152 B** arbitrary `SecretProtector` SPI. _Note_: referenced by generated column `is_provision_seeded`; MySQL 8.4 and H2 `MODIFY COLUMN` verified. | `TEXT` (**Batch 2 / V19**) |
| 19  | `ma_runtime_binding.runtime_credential_ciphertext` | `JdbcRuntimeBindingRepository.insertBinding`, `updateBinding`                                                                                                                          | **2,088 B** exact with built-in AES-GCM (`token <= 512` UTF-16 chars = `<= 1,536` UTF-8 B raw), **49,152 B** arbitrary `SecretProtector` SPI.                                                                                                | `TEXT` (**Batch 2 / V19**) |
| 20  | `ma_channel_segment.provider_receipt_json`         | `JdbcChannelSegmentRepository.plan`, `receipt`                                                                                                                                         | **1,026 B** (`ManagedExtensionRecords.id` `<= 512` UTF-8 B, no controls, 2× escaping; **3,074 B** under controller `@Size(max=512)` alone).                                                                                                  | `TEXT` (**Batch 2 / V19**) |
| 21  | `ma_delivery.provider_receipt_json`                | `JdbcChannelDeliveryRepository.findOrCreate`, `transition`                                                                                                                             | **1,026 B**–**3,074 B** (identical `receiptJson` encoding and bounds to #20).                                                                                                                                                                | `TEXT` (**Batch 2 / V19**) |
| 22  | `ma_delivery.payload_json`                         | `JdbcChannelDeliveryRepository.findOrCreate`, `ManagedStatusQueryStore.enqueuePlannedDeliveryRetry`, `JdbcSessionMessageRelayStore.claim`, `ChildResultRelaySettlement.recordDelivery` | **417 B** current max (`CHILD_RESULT` with 64-char `childSessionId`; 19 B `CHANNEL`; 13 B `SESSION_MESSAGE`; `<= 6,575 B` even with 1,024-char error). Future delivery kinds inlining bodies must migrate wider.                             | `TEXT` (**Batch 2 / V19**) |

#### Group B — 6 Columns (64 KiB Inclusive / Configurable Boundaries)

| #   | Table.Column                                   | Production Writers                                                              | Encoded UTF-8 Bound / Uncertainty                                                                                                                                                                             | Chosen Type & Rationale                                                                                                                              |
| --- | ---------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 23  | `ma_client_files_request.payload_json`         | `ClientFilesRelayStore.enqueue`                                                 | **61,440 B** default; PR #23343 caps `qwen.managed-agent.client-files.max-payload-bytes` at `<= 16,777,215` and enforces UTF-8 bytes in `ClientFilesRelayStore`.                                              | `MEDIUMTEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                                                             |
| 24  | `ma_client_files_request.response_json`        | `ClientFilesRelayStore.answer`                                                  | Same as #23 (`61,440 B` default; `<= 16,777,215` config and store cap in PR #23343).                                                                                                                          | `MEDIUMTEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                                                             |
| 25  | `ma_message.parts_json`                        | `ProjectedMessageParts.writeItem`, `AgentMessageProjection.upsertItem` (`'[]'`) | **65,536 B exact (inclusive)** — offload to `ma_resource` triggers only at `bytes.length > 64 * 1024` (`ProjectedMessageParts.java:90`, `ProjectedMessageBatchPreparation.java:438`), **1 byte over `TEXT`**. | `MEDIUMTEXT` (**Batch 3 / V20**; preserves existing 65,536 B inline contract, and can still narrow to `TEXT` later if offload changes to `> 65535`). |
| 26  | `ma_public_event.text`                         | `JdbcManagedTaskEventStore.appendOutput`                                        | **65,536 B exact** (`MAX_OUTPUT_CHARS = 16,384` code points × 4 UTF-8 bytes/char = 65,536 B, **1 byte over `TEXT`**).                                                                                         | `MEDIUMTEXT` (**Batch 3 / V20**; preserves accepted 16,384-code-point astral text).                                                                  |
| 27  | `ma_runtime_binding.resource_handle_json`      | `JdbcRuntimeBindingRepository.insertBinding`, `updateBinding`                   | **65,536 B exact (inclusive)** (`RuntimeResourceHandle.MAXIMUM_BYTES = 64 * 1024`, **1 byte over `TEXT`**).                                                                                                   | `MEDIUMTEXT` (**Batch 3 / V20**; preserves accepted 65,536-byte handles without breaking contract).                                                  |
| 28  | `ma_session.external_package_child_proof_json` | `ChildSessionAdmissions.admitChild`                                             | **35,538 B** exact production max (`WorkspaceAttachmentAuthorizer.PackageChildProof.toJson` with `<= 256` MCP server names), but V2 `CHECK` permits `<= 65536`.                                               | `MEDIUMTEXT` (**Batch 3 / V20**; preserves V2 `<= 65536` check constraint untouched).                                                                |

#### Group C — 14 Columns (Above `TEXT`)

| #   | Table.Column                                        | Production Writers                                                                                                                                                                                                                                                                                   | Encoded UTF-8 Bound / Uncertainty                                                                                                                                                                                                                        | Chosen Type & Rationale                                                                                     |
| --- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 29  | `ma_agent_definition.definition_json`               | `JdbcManagedAgentDefinitionStore.insertRevision`                                                                                                                                                                                                                                                     | **Unbounded**: `instructions` allows 1M UTF-16 chars (up to 6 MB escaped) plus 7 unbounded `Map<String, Object>` fields with no aggregate byte limit at creation.                                                                                        | **Retain `LONGTEXT`** (only revisit `MEDIUMTEXT` after adding an explicit `<= 16 MiB` definition byte cap). |
| 30  | `ma_channel_instance.policy_json`                   | `JdbcChannelInstanceStore.register`                                                                                                                                                                                                                                                                  | **~265 KiB–1.6 MiB** typical max (up to 1,024 `allowedSenders`); PR #23343 adds `@Size(max = 256)` on `allowedSenders` elements and `<= 16,777,215 B` UTF-8 cap in `JdbcChannelInstanceStore`.                                                           | `MEDIUMTEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                    |
| 31  | `ma_extension_package.permission_declarations_json` | `JdbcExtensionPackageRepository.preparePublish`                                                                                                                                                                                                                                                      | **<= 8 MiB** push / **<= ~16 MiB** pull (subset of descriptor capped by `HostedHarnessClient` 8 MiB push or `ma_harness_request.reply_body MEDIUMBLOB` 16,777,215 B); PR #23343 adds explicit `<= 16,777,215 B` cap in `JdbcExtensionPackageRepository`. | `MEDIUMTEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                    |
| 32  | `ma_public_event.data_json`                         | `AgentEventJournal.appendEvents`, `appendPublicEventsIfAbsent`, `appendEvent`, `TurnDeltaReconciliation`                                                                                                                                                                                             | **Unbounded** — embeds full `ma_turn.input_json` in `turn.accepted` (`>= 24 MB` for pure text) plus unbounded reconciled assistant text deltas.                                                                                                          | **Retain `LONGTEXT`** (provably exceeds `MEDIUMTEXT`).                                                      |
| 33  | `ma_request_receipt.result_json`                    | 10 writers across namespaces (`JdbcManagedSessionSkills`, `JdbcAutomationLedgerStore`, `JdbcDefinitionPreparationStore`, `ManagedMemoryStore`, `AgentSessionPolicies`, `JdbcShellEnvironmentStore`, `WorkspaceCreationStore`, `ManagedReceipts`, `ManagedStatusQueryStore`, `ManagedSideQueryStore`) | **~2.11 MiB** across bounded in-repo namespaces (`SESSION_CREATE_ACTOR` 2 MiB skills + pins; `AUTOMATION` ~400 KiB). Uncertainty: SPI `SOURCE_DEFINITION_PREPARATION` (`AgentDefinition.metadata`) and custom `MemoryProvider` have no store-side cap.   | `MEDIUMTEXT` (once SPI receipt cap `<= 16 MiB` is documented/enforced; otherwise keep `LONGTEXT`).          |
| 34  | `ma_runtime_binding.loss_evidence_json`             | `JdbcRuntimeBindingRepository.insertBinding`, `updateBinding`                                                                                                                                                                                                                                        | **~156,000 B** worst case (`RuntimeRecoveryEvidence.toJson` double-JSON-encodes the 64 KiB `resourceHandle.toJson()`).                                                                                                                                   | `MEDIUMTEXT` (**Batch 3 / V20**).                                                                           |
| 35  | `ma_runtime_binding.stop_evidence_json`             | `JdbcRuntimeBindingRepository.insertBinding`, `updateBinding`                                                                                                                                                                                                                                        | **~156,000 B** worst case (same `RuntimeRecoveryEvidence.toJson` shape as #34).                                                                                                                                                                          | `MEDIUMTEXT` (**Batch 3 / V20**).                                                                           |
| 36  | `ma_runtime_binding.drain_receipt_json`             | `JdbcRuntimeBindingRepository.insertBinding`, `updateBinding`                                                                                                                                                                                                                                        | **~138,200 B** worst case (`RuntimeDrainReceipt.toJson` double-JSON-encodes the 64 KiB `resourceHandle.toJson()`).                                                                                                                                       | `MEDIUMTEXT` (**Batch 3 / V20**).                                                                           |
| 37  | `ma_side_query.answer_text`                         | `ManagedSideQueryStore.snapshot`, `terminal`                                                                                                                                                                                                                                                         | **1,048,576 B exact (1 MiB)** enforced in UTF-8 bytes at `ManagedSideQueryStore.java:470`.                                                                                                                                                               | `MEDIUMTEXT` (**Batch 3 / V20**).                                                                           |
| 38  | `ma_turn.input_json`                                | `AgentSessionCommands.insertTurn`                                                                                                                                                                                                                                                                    | **>= 24 MB** (up to **~128 MB** via promoted `ma_user_message`): `ManagedUserMessagePolicy.input` skips the 8 MiB byte cap for pure-text inputs (`<= 4,000,000` code points).                                                                            | **Retain `LONGTEXT`** (provably exceeds `MEDIUMTEXT` unless pure-text byte cap is added).                   |
| 39  | `ma_user_message.input_json`                        | `JdbcManagedUserMessageStore.command`                                                                                                                                                                                                                                                                | **~24 MB – ~128 MB** (same pure-text gap as #38, and `Command.input` lacks `@Size(max = 100)` block limit).                                                                                                                                              | **Retain `LONGTEXT`**.                                                                                      |
| 40  | `ma_workspace.conflict_paths`                       | `JdbcChildWorkspaceStore.transition`                                                                                                                                                                                                                                                                 | **~410 KiB – 2.46 MiB** under POSIX `PATH_MAX = 4,096` (up to 100 paths); PR #23343 caps path length and `4 MiB` budget in `ChildWorkspaceService` plus `<= 16,777,215 B` in `JdbcChildWorkspaceStore`.                                                  | `MEDIUMTEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                    |
| 41  | `ma_tool_execution.reference_json`                  | `ToolExecutionRows.insertExecution`                                                                                                                                                                                                                                                                  | **<= ~8 MiB** via direct `POST /executions` (`MAXIMUM_REQUEST_BYTES = 8 MiB`); PR #23343 enforces `<= 16,777,215 B` UTF-8 including `WriteBigDecimalAsPlain` checks in `ToolExecutionRecord` and `ToolExecutionRows`.                                    | `MEDIUMTEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                    |
| 42  | `ma_tool_execution.result_json`                     | `ToolExecutionRows.updateExecution` (via `JdbcToolExecutionRepository`, `JdbcToolExecutionObservations`)                                                                                                                                                                                             | **<= ~1.005 MiB** (`TOOL_RESULT_LIMIT_BYTES + 4096` + diagnostics); PR #23343 enforces the same `<= 16,777,215 B` UTF-8 cap in `ToolExecutionRecord` and `ToolExecutionRows`.                                                                            | `MEDIUMTEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                    |

#### Group D — 2 Columns (Aggregate Snapshots)

| #   | Table.Column                          | Production Writers                                     | Encoded UTF-8 Bound / Uncertainty                                                                         | Chosen Type & Rationale                                |
| --- | ------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 43  | `ma_side_query.private_history_json`  | `ManagedSideQueryStore.admit`, `releaseInput` (`'[]'`) | **21.2 MB unescaped** (20 pairs × `1 MiB` answer + `4,096`-char question), up to **126 MB** JSON-escaped. | **Retain `LONGTEXT`** (provably exceeds `MEDIUMTEXT`). |
| 44  | `ma_user_message_command.result_json` | `JdbcManagedUserMessageStore.commandLocked`            | **268 MB – 768 MB** (up to 32 full queued message inputs).                                                | **Retain `LONGTEXT`** (provably exceeds `MEDIUMTEXT`). |

#### Group E — 12 Columns (Document Writers and Bounds Before Narrowing)

| #   | Table.Column                                  | Production Writers                                                                                                                                                                             | Encoded UTF-8 Bound / Uncertainty                                                                                                                                                                                            | Chosen Type & Rationale                                                                                |
| --- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 45  | `ma_event_stream.output_ranges_json`          | `JdbcManagedTaskEventStore.appendOutput`                                                                                                                                                       | Bounded by PR #23343 to `<= 65,535 B` UTF-8 in `JdbcManagedTaskEventStore`.                                                                                                                                                  | `TEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                     |
| 46  | `ma_message.attributes_json`                  | `AgentMessageProjection.upsertItem`, `ProjectedMessageParts.writeItem` (`'{}'`)                                                                                                                | **8,388,629 B (~8.00 MiB)** via `inputAttachments` (capped at `MAX_ATTACHMENT_INPUT_BYTES = 8 MiB`); other shapes `<= ~1 MiB`.                                                                                               | `MEDIUMTEXT` (**Batch 3 / V20**).                                                                      |
| 47  | `ma_operation.lifecycle_effects_receipt_json` | `JdbcWorkspaceLifecycleStore.saveLocked`, `AgentLifecycleOperations.beginLifecycle`                                                                                                            | **~2.2 KiB** canonical shape; PR #23343 enforces `<= 65,535 B` UTF-8 in `JdbcWorkspaceLifecycleStore`.                                                                                                                       | `TEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                     |
| 48  | `ma_operation.request_json`                   | 17 active production classes across 30 `OperationKind`s (notably `WorkspaceIdentityReattestationStore`, `WorkspaceRecoveryStore`, `WorkspaceMigrationStore`, `JdbcPrWatchInjectionRepository`) | **Unbounded** (`WorkspaceIdentityReattestationStore` embeds unbounded worktrees + `1 MiB` Base64 files; recovery/migration allow `<= 16 MiB`; `PR_WATCH_INJECT` reaches ~65.9 KiB).                                          | **Retain `LONGTEXT`** until reattestation/recovery request sizes are capped well below 16 MiB.         |
| 49  | `ma_operation.result_json`                    | 13 active production classes (notably `WorkspaceRecoveryStore.finish`, `JdbcSshWorkspaceStore.reserve`, `JdbcExternalOwnerRecoveryRepository.complete`)                                        | **Up to ~32 MiB+** (`WorkspaceRecoveryStore.finish` double-JSON-encodes an un-sized `result` from a `<= 16 MiB` worker message).                                                                                             | **Retain `LONGTEXT`** as-is (`MEDIUMTEXT` only after bounding `WorkspaceRecoveryStore.finish` result). |
| 50  | `ma_operation_work.payload_json`              | `WorkspaceOperations.insertWork`, `updateWork`, `RuntimeAdmissionFences.reserveControl` (`'{}'`)                                                                                               | **~520 KiB – 1.6 MiB** worst case (`WorkspaceRecoveryStore.asset` and `sessionComplete` double-JSON-encode `<= 256 KiB` metadata/summary).                                                                                   | `MEDIUMTEXT` (**Batch 3 / V20**).                                                                      |
| 51  | `ma_runtime_stage.entry_json`                 | `JdbcRuntimeStageStore.insertStageRow`                                                                                                                                                         | **<= ~16 MiB** (bounded by `HttpRuntimeTransport.pullObservationsV3` 16 MiB pull cap); PR #23343 enforces `<= 16,777,215 B` UTF-8 in `RuntimeStageStore` and `JdbcRuntimeStageStore`.                                        | `MEDIUMTEXT` (**Batch 4 / V22**; hardened in PR #23343).                                               |
| 52  | `ma_session_record.options_json`              | `JdbcManagedActionStore.apply`, `SideQueryConversation.save`                                                                                                                                   | **~65,580 B** for `ACTION` (`MAX_INLINE_RESOURCE_BYTES = 65,536 B` + Jackson formatting); PR #23343 enforces `<= 16,777,215 B` UTF-8 across `ManagedActionJournalValidation` and `SideQueryConversation` (`512 B` turn IDs). | `MEDIUMTEXT` (**Batch 4 / V22**; hardened in PR #23343).                                               |
| 53  | `ma_session_worktree.plan_json`               | `JdbcSessionWorktreeStore.admit`, `WorkspaceIdentityReattestationStore.complete`                                                                                                               | **~1–2 KiB** typical; closed 21-field `Plan` record capped at `<= 65,535 B` UTF-8 in `JdbcSessionWorktreeStore` (PR #23343).                                                                                                 | `TEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                     |
| 54  | `ma_session_worktree.identity_json`           | `JdbcSessionWorktreeStore.complete`, `WorkspaceIdentityReattestationStore.complete`                                                                                                            | **~0.5–9 KiB** typical; PR #23343 closes SSH `target` keys in `SshSessionWorktreeOperations` and enforces `<= 65,535 B` UTF-8 in `JdbcSessionWorktreeStore`.                                                                 | `TEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                     |
| 55  | `ma_side_query.usage_json`                    | `ManagedSideQueryStore.snapshot`, `terminal`                                                                                                                                                   | **~200 B – 2 KiB** typical; PR #23343 caps encoded usage at `<= 32,768 B` UTF-8 in `SideQueryRequests`.                                                                                                                      | `TEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                     |
| 56  | `ma_storage.registration_json`                | `WorkspaceStorageGuard.prepareAlias`, `ExternalStorageRegistrationStore`, `JdbcSshWorkspaceStore.reserve`                                                                                      | `LOCAL <= 168 B`, `EXTERNAL <= 5.5 KiB`, `EPHEMERAL <= 2.6 KiB`, `SSH_LOCAL ~1.8–4 KiB`; PR #23343 whitelists SSH `identity` keys and caps at `<= 65,535 B` UTF-8.                                                           | `TEXT` (**Batch 4 / V22**; hardened in PR #23343).                                                     |

## Rollout Order, Older-Binary Behavior, and Rollback

### Older-Binary Behavior

Because `V18__narrow_session_turn_bounded_text_columns.sql`,
`V19__narrow_remaining_group_a_bounded_text_columns.sql`,
`V20__narrow_bounded_mediumtext_columns.sql`, and
`V22__narrow_hardened_large_text_columns.sql` are **not** marked `compat_`, an
older (`V17`–`V21`) binary facing a newer narrowed database (`V18`–`V22`) fails
closed on all three startup/check paths:

- **Server Flyway startup (`ManagedSchemaConfiguration`)**: refuses before
  `flyway.migrate()` with `Database schema version 22 is newer than or
unsupported by this server distribution (latest supported: 21)` (or the first
  unsupported newer version for older binaries).
- **Broker / embedded startup (`ManagedSchema.initialize` / `validate`)**:
  refuses on future unmarked Flyway history; on a history-free MySQL catalog,
  `ManagedSchemaCatalog` also rejects `TEXT` or `MEDIUMTEXT` where older builds
  expect `LONGTEXT`.
- **Upgrade preflight (`ManagedAgentPreflight.schemaCheck` /
  `ManagedLocalSchemaPreflight`)**: reports `FAIL` /
  `QWEN_SCHEMA_BLOCKED:newer:<dbVersion>:<supportedVersion>`.

### Rollout Order

1. Deploy the Batch 4a writer/config bounds hardening build
   ([PR #23343](https://github.com/QwenLM/qwen-code/pull/23343)) before
   applying `V22` so live writers cannot emit new oversized rows for the 15
   hardened columns.
2. Take a consistent database backup before upgrading.
3. Run the read-only aggregate `OCTET_LENGTH` preflight queries for every
   pending batch (`V18`, `V19`, `V20`, and/or `V22`). Abort if any
   `oversized_*` count is non-zero and investigate without logging or
   truncating payload values.
4. Quiesce or drain older (`V17`–`V21`) replicas so no older process restarts
   against the upgraded database during rollout.
5. Start the `V22` Server distribution. `ManagedSchemaConfiguration` validates
   the current applied catalog, re-runs the aggregate-only `OCTET_LENGTH`
   preflight guard, executes pending narrowing migrations (`V18`–`V22`), and
   validates the resulting `TEXT` and `MEDIUMTEXT` catalog.
6. Upgrade and start Broker/Worker instances against the `V22` catalog.

### Rollback

Type narrowing is outside the additive `compat` policy, so `V17`–`V21` binaries
cannot start directly against a `V22` database:

- **Preferred rollback**: stop `V22` writers and restore the pre-upgrade
  database backup before restarting older binaries.
- **Forward-fix alternative (when data written after upgrade must be kept)**:
  do **not** manually delete rows from `flyway_schema_history` or run
  `flyway repair`. Instead, ship a new incremental migration (`V23+`) that
  widens the affected column(s) back to `LONGTEXT` (or `MEDIUMTEXT`) and deploy
  the fixed build.

## Design Decisions and Rationale

- **Phased rollout (Batch 1 `V18` of 4 `TEXT` columns → Batch 2 `V19` of
  remaining 18 Group A `TEXT` columns → Batch 3 `V20` of 10 proven `MEDIUMTEXT`
  columns → Batch 4a writer hardening + Batch 4b `V22` of 15 hardened
  `TEXT`/`MEDIUMTEXT` columns)**: Batch 1 proves the shared `TEXT` tooling,
  aggregate-only preflight guard, MySQL/H2 metadata validation, and rollout
  mechanics; Batch 2 completes all 22 proven bounded Group A columns; Batch 3
  narrows the 10 proven `<= 8 MiB` Group B/C/E columns with zero contract
  changes; Batch 4 decouples application/config bounds hardening (PR #23343)
  from DDL narrowing (`V22`) so operators can roll out writers before applying
  schema narrowing.
- **Generic pre-migration narrowing guard derived from `appliedPrefix` vs
  `targetScripts`**: detects any `LONGTEXT`/`MEDIUMTEXT -> TEXT` (`65,535` B)
  or `LONGTEXT -> MEDIUMTEXT` (`16,777,215` B) transition on columns that
  already exist in the current catalog, avoids querying columns not yet added
  during multi-version upgrades (e.g., `V1 -> V22`), groups checks into one
  table scan per affected table, and automatically protects future narrowing
  batches (`V23+`).
- **`16,383` minimum `COLUMN_SIZE` for `TEXT` plus exact MySQL `TYPE_NAME`**:
  respects MySQL 8.4 `utf8mb4` `CHARACTER_MAXIMUM_LENGTH = floor(65535 / 4) =
16,383`, catches `TINYTEXT` (`63`/`255`) and narrow `VARCHAR` (`< 16,383`) on
  H2, and enforces exact fail-closed MySQL storage-type checks across `TEXT`,
  `MEDIUMTEXT`, `LONGTEXT`, `TINYTEXT`, and `VARCHAR`.
- **Single-column `ALTER TABLE` statements in `V18`, `V19`, `V20`, and `V22`**:
  matches `V10`/`V16`/`V17` and guarantees identical execution on H2
  `MODE=MySQL` and MySQL 8.4.

## Constraints and Risks

- **No live data telemetry**: the 56-column audit is source-based; live
  databases may contain legacy rows from older builds or deployments where
  optional `CHECK` constraints were dropped. The aggregate `OCTET_LENGTH`
  guard mitigates this fail-closed before DDL execution.
- **Generated-column coupling in Batch 2 (`V19`)**:
  `ma_session_journal_tx.operation` (`is_activation_record`) and
  `ma_runtime_binding.provision_seed_ciphertext` (`is_provision_seeded`) are
  referenced by virtual generated columns; both `MODIFY COLUMN ... TEXT`
  transitions have been verified on real MySQL 8.4 and H2 `MODE=MySQL`, with
  pre- and post-upgrade generated values covered by integration tests.
- **No disk-savings promise**: variable-length `TEXT` family types use 2–4 byte
  length prefixes; narrowing improves schema clarity and write-time bounds,
  not bulk storage footprint.

## Validation Plan

- **Schema tooling unit tests (H2)**:
  - `ManagedSchemaIncrementalDdlTest`: `TEXT` in `CREATE TABLE` and
    `ALTER TABLE ... MODIFY COLUMN ... TEXT`, preserving existing `CHECK`
    constraints.
  - `ManagedSchemaCatalogTest`: accept H2 `TEXT` (`CHARACTER VARYING`), reject
    narrow `VARCHAR(255)`/`VARCHAR(8192)` and non-character types for `TEXT`,
    and verify MySQL-mode metadata rejects `LONGTEXT`/`MEDIUMTEXT`/`TINYTEXT`/
    `VARCHAR` when DDL declares `TEXT` and rejects `TEXT` when DDL declares
    `LONGTEXT`.
  - `ManagedSchemaConfigurationTest`, `ManagedLocalH2MigrationTest`, and
    `ManagedSchemaTextNarrowingTest`: fresh install at `V22`, `V1..V21 -> V22`
    upgrades, generated-column and CHECK-constraint preservation across `V19`,
    `V20`, and `V22` (`ck_ma_storage_registered`, `ck_ma_record_role`),
    `65,536`-byte inline contract preservation across `V20`, pre-migration
    abort when an existing row exceeds `65,535` bytes (`TEXT`) or `16,777,215`
    bytes (`MEDIUMTEXT`, including multi-byte UTF-8 and exact boundary checks
    on `V18`, `V19`, `V20`, and `V22`) without modifying schema or logging
    payload text, and `V17`/`V18`/`V19`/`V21` older-distribution refusal of
    `V22` on both Flyway and Broker paths.
  - Shell environment & permission rule persistence tests: UTF-8 multi-byte
    values, JSON escaping (`"`/`\`), null removals, Session updates, frozen
    Turn snapshots, and idempotent retries against the `V18` `TEXT` columns.
  - `ClassSizeRatchetTest`, `ModuleArchitectureTest`, and both Checkstyle
    profiles.
- **MySQL 8.4 integration tests (`ManagedSchemaMySqlIT`,
  `ManagedSchemaTextNarrowingMySqlIT`, and
  `ManagedSchemaBatch4TextNarrowingMySqlIT`)**:
  - Fresh install (`Flyway` and `Broker` parity) and `V10..V21 -> V22` upgrade
    preserving existing rows, generated columns (`is_activation_record`,
    `is_provision_seeded`), and CHECK constraints (`ck_ma_session_model_config`,
    `ck_ma_session_external_package_child_proof`, `ck_ma_storage_registered`,
    `ck_ma_record_role`), confirming all 28 narrowed `TEXT` columns have
    `DATA_TYPE = 'text'` (`65,535` B) and all 19 narrowed `MEDIUMTEXT` columns
    have `DATA_TYPE = 'mediumtext'` (`16,777,215` B) with preserved nullability.
  - Exact MySQL `TEXT` and `MEDIUMTEXT` metadata acceptance and fail-closed
    mismatch rejection (`LONGTEXT`, `MEDIUMTEXT`, `TINYTEXT`, `VARCHAR(255)` vs
    `TEXT`; `LONGTEXT`, `TEXT` vs `MEDIUMTEXT`; `TEXT` vs retained `LONGTEXT`,
    including `V22` columns).
  - Exact `65,535`-byte (`TEXT`) and `16,777,215`-byte (`MEDIUMTEXT`) writes
    accepted and `+1`-byte writes rejected in strict SQL mode (MySQL error
    1406); pre-migration `OCTET_LENGTH` guard aborts `V17 -> V22`, `V18 -> V22`,
    `V19 -> V22`, and `V21 -> V22` before any `ALTER TABLE` when an oversized
    row exists (leaving earlier tables untouched at their pre-upgrade version).

## Acceptance Criteria

- All 56 `LONGTEXT` columns have documented production writers, encoded byte
  bounds or remaining uncertainties, target type, and rationale, accompanied
  by aggregate-only `OCTET_LENGTH` preflight SQL.
- `TEXT` is supported across DDL parsing, migration folding, and Server/Broker
  startup validation; MySQL type mismatches fail closed across `TEXT`,
  `MEDIUMTEXT`, and `LONGTEXT`, and H2 metadata is accepted.
- Pre-migration narrowing aborts cleanly on rows exceeding target byte limits
  without truncating or logging payloads.
- `V18` (4 `TEXT`), `V19` (18 `TEXT`), `V20` (10 `MEDIUMTEXT`), and `V22` (6
  `TEXT` + 9 `MEDIUMTEXT`) narrow 47 bounded columns while keeping `V1`–`V21`
  immutable and unmarked as `compat_`, verified on H2 and real MySQL 8.4 for
  fresh installs, `V17`/`V18`/`V19`/`V21 -> V22` upgrades, generated columns
  and CHECK constraints, boundary writes (`65,535`/`65,536` and
  `16,777,215`/`16,777,216`), Shell/permission workflows, and
  `V17`/`V18`/`V19`/`V21` older-binary refusal.

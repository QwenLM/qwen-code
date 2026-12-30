# Managed Schema Large-Text Column Audit and `TEXT` Support

[English](2026-12-30-managed-schema-large-text-audit.md) | [简体中文](2026-12-30-managed-schema-large-text-audit.zh-CN.md)

Status: Proposed and Batch 1 implemented. Date: 2026-12-30. Issue:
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
- Document operator preflight SQL, older-binary behavior, rollout order, and
  rollback procedure.

### Out of Scope

- Narrowing the remaining 52 columns in this first change. Approved Group A
  follow-ups and Group B/C/E changes will ship in later incremental migrations
  after live-data `OCTET_LENGTH` verification and any required validator
  hardening.
- Tightening existing 65,536-byte application contracts (such as
  `ProjectedMessageParts` or `RuntimeResourceHandle`) in Batch 1.
- Editing `V1__managed_schema.sql` or any shipped `V2`–`V17` migration in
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

| Group     | Columns | Audited Recommendation Breakdown                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------- | ------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A         |      22 | All **22 → `TEXT`** (4 in Batch 1 `V18`; 18 in Batch 2 after live `OCTET_LENGTH` check and MySQL 8.4 generated-column verification).                                                                                                                                                                                                                                                                                                                                                                                  |
| B         |       6 | **1 → `TEXT` or `MEDIUMTEXT`** (`external_package_child_proof_json`, writer `<= 35,538 B` vs V2 `65,536 B` CHECK); **5 → `MEDIUMTEXT`** (3 hit inclusive `65,536 B`; 2 depend on unbounded `client-files.max-payload-bytes`). `ma_message.parts_json` could target `TEXT` if offload threshold changes from `> 65536` to `> 65535`.                                                                                                                                                                                   |
| C         |      14 | **10 → `MEDIUMTEXT`** (proven `> 65,535 B` and `<= 16 MiB`, with noted SPI/hardening caveats); **4 → retain `LONGTEXT`** (`ma_turn.input_json`, `ma_user_message.input_json`, `ma_public_event.data_json`, `ma_agent_definition.definition_json` can exceed `16,777,215 B` under current validators).                                                                                                                                                                                                                 |
| D         |       2 | **2 → retain `LONGTEXT`** (aggregate history/queue snapshots provably exceed `16 MiB`).                                                                                                                                                                                                                                                                                                                                                                                                                               |
| E         |      12 | **2 → `TEXT`** (`ma_session_worktree.{plan_json, identity_json}`); **3 → `TEXT` with validator hardening (or `MEDIUMTEXT` as-is)** (`ma_operation.lifecycle_effects_receipt_json`, `ma_side_query.usage_json`, `ma_storage.registration_json`); **5 → `MEDIUMTEXT`** (`ma_event_stream.output_ranges_json`, `ma_message.attributes_json`, `ma_operation_work.payload_json`, `ma_runtime_stage.entry_json`, `ma_session_record.options_json`); **2 → retain `LONGTEXT`** (`ma_operation.{request_json, result_json}`). |
| **Total** |  **56** | **4 narrowed in `V18`**; **21–24 future `TEXT` candidates**; **20–23 future `MEDIUMTEXT` candidates**; **8 retain `LONGTEXT`**.                                                                                                                                                                                                                                                                                                                                                                                       |

#### Group A — 22 Columns (`TEXT` Candidates)

| #   | Table.Column                                       | Production Writers                                                                                                                                                                     | Encoded UTF-8 Bound / Uncertainty                                                                                                                                                                                                            | Chosen Type & Batch        |
| --- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| 1   | `ma_session.permission_rules_json`                 | `AgentSessionPolicies.changeSessionApproval`, `ChildSessionAdmissions.insertChildSession`                                                                                              | **8,192 B** exact (`HostedPermissionRules.copyOf` + `ck_ma_session_permission_rules`).                                                                                                                                                       | `TEXT` (**Batch 1 / V18**) |
| 2   | `ma_session.shell_environment_json`                | `JdbcShellEnvironmentStore.replace`, `start`                                                                                                                                           | **16,545 B** exact without nulls (19,689 B with nulls) under `ManagedShellEnvironment.requireLimits`.                                                                                                                                        | `TEXT` (**Batch 1 / V18**) |
| 3   | `ma_session.model_config_ciphertext`               | `ManagedSessionModelConfigs.save` (including `inherit`)                                                                                                                                | **10,964 B** with built-in `AesGcmSecretProtector` (`<= 8,192 B` plaintext + 29 B framing, Base64); **49,152 B** worst-case arbitrary `SecretProtector` SPI (`ProtectedSecret.MAXIMUM_CIPHERTEXT_LENGTH = 16,384` UTF-16 chars × 3 UTF-8 B). | `TEXT` (Batch 2)           |
| 4   | `ma_turn.permission_rules_json`                    | `AgentSessionCommands.insertTurn`                                                                                                                                                      | **8,192 B** exact (copied from `ma_session` + `ck_ma_turn_permission_rules`).                                                                                                                                                                | `TEXT` (**Batch 1 / V18**) |
| 5   | `ma_turn.shell_environment_json`                   | `JdbcShellEnvironmentStore.freeze`                                                                                                                                                     | **19,689 B** exact (8 non-null entries with 2× escaping + 24 null 128-byte keys + delimiters).                                                                                                                                               | `TEXT` (**Batch 1 / V18**) |
| 6   | `ma_session_deliverable.metadata_json`             | `JdbcManagedDeliverableStore.applyUpsert` (3 SQL sites)                                                                                                                                | **16,384 B** exact (`DeliverableValidation.validateMetadata` checks serialized UTF-8 bytes `<= 16 * 1024`).                                                                                                                                  | `TEXT` (Batch 2)           |
| 7   | `ma_session_journal_tx.operation`                  | `JournalCommit.applyAdmitted`                                                                                                                                                          | **499 B** exact (`ManagedIdentityRef.encode(512, operation, commandId)` tighter than `validateText(..., 4096)`). _Note_: referenced by generated column `is_activation_record`; verify MySQL 8.4 `MODIFY COLUMN` behavior.                   | `TEXT` (Batch 2)           |
| 8   | `ma_pr_watch_binding.events_json`                  | `JdbcPrWatchBindingStore.bind`                                                                                                                                                         | **45 B** exact (deduplicated subset of 3 enum names in `PrWatchOperations`). Future enum additions stay < 1 KiB.                                                                                                                             | `TEXT` (Batch 2)           |
| 9   | `ma_ops_audit_log.result_json`                     | `ManagedOpsAuditStore.recordHarnessDrain`, `recordTenantThrottle`                                                                                                                      | **4,759 B** worst case (`ManagedOpsService.requireText` allows C0 controls at 6× escaping). Future ops receipt shapes expected small.                                                                                                        | `TEXT` (Batch 2)           |
| 10  | `ma_side_query.source_json`                        | `ManagedSideQueryStore.admit`                                                                                                                                                          | **378 B** exact (closed 7-field `ManagedSideQueryModels.Prefix` of longs and SHA-256 hex digests).                                                                                                                                           | `TEXT` (Batch 2)           |
| 11  | `ma_operation.verification_request_json`           | `ToolPublicationDataStore.submitVerification`                                                                                                                                          | **293 B** exact (`seal`: 3 SHA-256 digests + `segmentCount` + `byteLength`; `prefix`/`finish`/`publish`: 163 B).                                                                                                                             | `TEXT` (Batch 2)           |
| 12  | `ma_extension_package.manifest_json`               | `JdbcExtensionPackageRepository.preparePublish`                                                                                                                                        | **1,910 B** exact (re-serialized closed `Manifest` record with strict per-field bounds; watchpoint: raw upload limit `MAX_MANIFEST_BYTES = 65,536 B`).                                                                                       | `TEXT` (Batch 2)           |
| 13  | `ma_extension_package.source_json`                 | `JdbcExtensionPackageRepository.preparePublish`                                                                                                                                        | **1,973 B** exact (closed `SourceOrigin` with validated `Reference` + two 64-hex digests).                                                                                                                                                   | `TEXT` (Batch 2)           |
| 14  | `ma_extension_package.standalone_skill_json`       | `JdbcExtensionPackageRepository.preparePublish`                                                                                                                                        | **24,781 B** worst case (`AgentDefinitionExtensions.validSkillMetadata` caps `description <= 4,096` UTF-8 B; does not ban C0 controls so 6× escaping applies).                                                                               | `TEXT` (Batch 2)           |
| 15  | `ma_extension_source_import.request_json`          | `JdbcExtensionPackageRepository.prepareSourceImportOrFindSettled`                                                                                                                      | **1,854 B** exact (closed `SourceImport(Reference, Target)`).                                                                                                                                                                                | `TEXT` (Batch 2)           |
| 16  | `ma_extension_settings.encrypted_values`           | `JdbcExtensionPackageRepository.saveSettings`, `JdbcWorkspaceGitHubCredentialStore.insertRevisionLocked`                                                                               | **10,964 B** (`MAX_SETTINGS_BYTES = 8,192 B` + AES-GCM), **16,384 B** (GitHub token + AES-GCM), **49,152 B** worst-case arbitrary `SecretProtector` SPI (`ProtectedSecret` hard cap).                                                        | `TEXT` (Batch 2)           |
| 17  | `ma_extension_settings.configured_keys_json`       | `JdbcExtensionPackageRepository.saveSettings`, `JdbcWorkspaceGitHubCredentialStore.insertRevisionLocked`                                                                               | **8,006 B** exact under `MAX_SETTINGS_BYTES = 8,192 B` (16,769 B from `validSettings` alone; 48 B for GitHub credentials).                                                                                                                   | `TEXT` (Batch 2)           |
| 18  | `ma_runtime_binding.provision_seed_ciphertext`     | `JdbcRuntimeBindingRepository.insertBinding`                                                                                                                                           | **1,920 B** (`RuntimeProvisionSeed.create` + AES-GCM), **16,384 B** AES-GCM hard cap, **49,152 B** arbitrary `SecretProtector` SPI. _Note_: referenced by generated column `is_provision_seeded`; verify MySQL 8.4 `MODIFY COLUMN` behavior. | `TEXT` (Batch 2)           |
| 19  | `ma_runtime_binding.runtime_credential_ciphertext` | `JdbcRuntimeBindingRepository.insertBinding`, `updateBinding`                                                                                                                          | **2,088 B** exact with built-in AES-GCM (`token <= 512` UTF-16 chars = `<= 1,536` UTF-8 B raw), **49,152 B** arbitrary `SecretProtector` SPI.                                                                                                | `TEXT` (Batch 2)           |
| 20  | `ma_channel_segment.provider_receipt_json`         | `JdbcChannelSegmentRepository.plan`, `receipt`                                                                                                                                         | **1,026 B** (`ManagedExtensionRecords.id` `<= 512` UTF-8 B, no controls, 2× escaping; **3,074 B** under controller `@Size(max=512)` alone).                                                                                                  | `TEXT` (Batch 2)           |
| 21  | `ma_delivery.provider_receipt_json`                | `JdbcChannelDeliveryRepository.findOrCreate`, `transition`                                                                                                                             | **1,026 B**–**3,074 B** (identical `receiptJson` encoding and bounds to #20).                                                                                                                                                                | `TEXT` (Batch 2)           |
| 22  | `ma_delivery.payload_json`                         | `JdbcChannelDeliveryRepository.findOrCreate`, `ManagedStatusQueryStore.enqueuePlannedDeliveryRetry`, `JdbcSessionMessageRelayStore.claim`, `ChildResultRelaySettlement.recordDelivery` | **417 B** current max (`CHILD_RESULT` with 64-char `childSessionId`; 19 B `CHANNEL`; 13 B `SESSION_MESSAGE`; `<= 6,575 B` even with 1,024-char error). Future delivery kinds inlining bodies must migrate wider.                             | `TEXT` (Batch 2)           |

#### Group B — 6 Columns (64 KiB Inclusive / Configurable Boundaries)

| #   | Table.Column                                   | Production Writers                                                              | Encoded UTF-8 Bound / Uncertainty                                                                                                                                                                             | Chosen Type & Rationale                                                                                                                                                                   |
| --- | ---------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 23  | `ma_client_files_request.payload_json`         | `ClientFilesRelayStore.enqueue`                                                 | **61,440 B** default, but `qwen.managed-agent.client-files.max-payload-bytes` validates only `>= 1` (`ManagedAgentProperties.java:393-395`) with no upper cap.                                                | `MEDIUMTEXT` (add boot-time ceiling `<= 16,777,215`, or `<= 65,535` if targeting `TEXT`).                                                                                                 |
| 24  | `ma_client_files_request.response_json`        | `ClientFilesRelayStore.answer`                                                  | Same as #23 (`61,440 B` default, unguarded upper config limit).                                                                                                                                               | `MEDIUMTEXT` (same as #23).                                                                                                                                                               |
| 25  | `ma_message.parts_json`                        | `ProjectedMessageParts.writeItem`, `AgentMessageProjection.upsertItem` (`'[]'`) | **65,536 B exact (inclusive)** — offload to `ma_resource` triggers only at `bytes.length > 64 * 1024` (`ProjectedMessageParts.java:90`, `ProjectedMessageBatchPreparation.java:438`), **1 byte over `TEXT`**. | `MEDIUMTEXT` as-is; or `TEXT` only after changing both offload checks to `> 65535` (preserving valid 65,536 B bodies via `ma_resource`) and verifying zero existing 65,536 B inline rows. |
| 26  | `ma_public_event.text`                         | `JdbcManagedTaskEventStore.appendOutput`                                        | **65,536 B exact** (`MAX_OUTPUT_CHARS = 16,384` code points × 4 UTF-8 bytes/char = 65,536 B, **1 byte over `TEXT`**).                                                                                         | `MEDIUMTEXT` to preserve accepted 16,384-code-point astral text (or `TEXT` only if UTF-8 byte cap `<= 65535` is added).                                                                   |
| 27  | `ma_runtime_binding.resource_handle_json`      | `JdbcRuntimeBindingRepository.insertBinding`, `updateBinding`                   | **65,536 B exact (inclusive)** (`RuntimeResourceHandle.MAXIMUM_BYTES = 64 * 1024`, **1 byte over `TEXT`**).                                                                                                   | `MEDIUMTEXT` to preserve accepted 65,536-byte handles without breaking contract.                                                                                                          |
| 28  | `ma_session.external_package_child_proof_json` | `ChildSessionAdmissions.admitChild`                                             | **35,538 B** exact production max (`WorkspaceAttachmentAuthorizer.PackageChildProof.toJson` with `<= 256` MCP server names), but V2 `CHECK` permits `<= 65536`.                                               | `TEXT` if tightening/aligning with V2 `CHECK`, or `MEDIUMTEXT` to keep synthetic 65,536-byte rows valid without touching the V2 check constraint.                                         |

#### Group C — 14 Columns (Above `TEXT`)

| #   | Table.Column                                        | Production Writers                                                                                                                                                                                                                                                                                   | Encoded UTF-8 Bound / Uncertainty                                                                                                                                                                                                                      | Chosen Type & Rationale                                                                                     |
| --- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| 29  | `ma_agent_definition.definition_json`               | `JdbcManagedAgentDefinitionStore.insertRevision`                                                                                                                                                                                                                                                     | **Unbounded**: `instructions` allows 1M UTF-16 chars (up to 6 MB escaped) plus 7 unbounded `Map<String, Object>` fields with no aggregate byte limit at creation.                                                                                      | **Retain `LONGTEXT`** (only revisit `MEDIUMTEXT` after adding an explicit `<= 16 MiB` definition byte cap). |
| 30  | `ma_channel_instance.policy_json`                   | `JdbcChannelInstanceStore.register`                                                                                                                                                                                                                                                                  | **~265 KiB–1.6 MiB** typical max (up to 1,024 `allowedSenders`); uncertainty: elements lack `@Size(max = 256)` on `ChannelPolicy.allowedSenders`.                                                                                                      | `MEDIUMTEXT` (add per-element `@Size` before narrowing).                                                    |
| 31  | `ma_extension_package.permission_declarations_json` | `JdbcExtensionPackageRepository.preparePublish`                                                                                                                                                                                                                                                      | **<= 8 MiB** push / **<= ~16 MiB** pull (subset of descriptor capped by `HostedHarnessClient` 8 MiB push or `ma_harness_request.reply_body MEDIUMBLOB` 16,777,215 B).                                                                                  | `MEDIUMTEXT` (fits within upstream 16 MiB `MEDIUMBLOB` bound).                                              |
| 32  | `ma_public_event.data_json`                         | `AgentEventJournal.appendEvents`, `appendPublicEventsIfAbsent`, `appendEvent`, `TurnDeltaReconciliation`                                                                                                                                                                                             | **Unbounded** — embeds full `ma_turn.input_json` in `turn.accepted` (`>= 24 MB` for pure text) plus unbounded reconciled assistant text deltas.                                                                                                        | **Retain `LONGTEXT`** (provably exceeds `MEDIUMTEXT`).                                                      |
| 33  | `ma_request_receipt.result_json`                    | 10 writers across namespaces (`JdbcManagedSessionSkills`, `JdbcAutomationLedgerStore`, `JdbcDefinitionPreparationStore`, `ManagedMemoryStore`, `AgentSessionPolicies`, `JdbcShellEnvironmentStore`, `WorkspaceCreationStore`, `ManagedReceipts`, `ManagedStatusQueryStore`, `ManagedSideQueryStore`) | **~2.11 MiB** across bounded in-repo namespaces (`SESSION_CREATE_ACTOR` 2 MiB skills + pins; `AUTOMATION` ~400 KiB). Uncertainty: SPI `SOURCE_DEFINITION_PREPARATION` (`AgentDefinition.metadata`) and custom `MemoryProvider` have no store-side cap. | `MEDIUMTEXT` (once SPI receipt cap `<= 16 MiB` is documented/enforced; otherwise keep `LONGTEXT`).          |
| 34  | `ma_runtime_binding.loss_evidence_json`             | `JdbcRuntimeBindingRepository.insertBinding`, `updateBinding`                                                                                                                                                                                                                                        | **~156,000 B** worst case (`RuntimeRecoveryEvidence.toJson` double-JSON-encodes the 64 KiB `resourceHandle.toJson()`).                                                                                                                                 | `MEDIUMTEXT`.                                                                                               |
| 35  | `ma_runtime_binding.stop_evidence_json`             | `JdbcRuntimeBindingRepository.insertBinding`, `updateBinding`                                                                                                                                                                                                                                        | **~156,000 B** worst case (same `RuntimeRecoveryEvidence.toJson` shape as #34).                                                                                                                                                                        | `MEDIUMTEXT`.                                                                                               |
| 36  | `ma_runtime_binding.drain_receipt_json`             | `JdbcRuntimeBindingRepository.insertBinding`, `updateBinding`                                                                                                                                                                                                                                        | **~138,200 B** worst case (`RuntimeDrainReceipt.toJson` double-JSON-encodes the 64 KiB `resourceHandle.toJson()`).                                                                                                                                     | `MEDIUMTEXT`.                                                                                               |
| 37  | `ma_side_query.answer_text`                         | `ManagedSideQueryStore.snapshot`, `terminal`                                                                                                                                                                                                                                                         | **1,048,576 B exact (1 MiB)** enforced in UTF-8 bytes at `ManagedSideQueryStore.java:470`.                                                                                                                                                             | `MEDIUMTEXT`.                                                                                               |
| 38  | `ma_turn.input_json`                                | `AgentSessionCommands.insertTurn`                                                                                                                                                                                                                                                                    | **>= 24 MB** (up to **~128 MB** via promoted `ma_user_message`): `ManagedUserMessagePolicy.input` skips the 8 MiB byte cap for pure-text inputs (`<= 4,000,000` code points).                                                                          | **Retain `LONGTEXT`** (provably exceeds `MEDIUMTEXT` unless pure-text byte cap is added).                   |
| 39  | `ma_user_message.input_json`                        | `JdbcManagedUserMessageStore.command`                                                                                                                                                                                                                                                                | **~24 MB – ~128 MB** (same pure-text gap as #38, and `Command.input` lacks `@Size(max = 100)` block limit).                                                                                                                                            | **Retain `LONGTEXT`**.                                                                                      |
| 40  | `ma_workspace.conflict_paths`                       | `JdbcChildWorkspaceStore.transition`                                                                                                                                                                                                                                                                 | **~410 KiB – 2.46 MiB** under POSIX `PATH_MAX = 4,096` (up to 100 paths); theoretical uncertainty: Git tree paths have no per-path cap in Java.                                                                                                        | `MEDIUMTEXT` (optionally cap per-path display length).                                                      |
| 41  | `ma_tool_execution.reference_json`                  | `ToolExecutionRows.insertExecution`                                                                                                                                                                                                                                                                  | **<= ~8 MiB** via direct `POST /executions` (`MAXIMUM_REQUEST_BYTES = 8 MiB`); theoretical `WriteBigDecimalAsPlain` amplification caveat.                                                                                                              | `MEDIUMTEXT` (close `WriteBigDecimalAsPlain` or cap encoded JSON bytes before narrowing).                   |
| 42  | `ma_tool_execution.result_json`                     | `ToolExecutionRows.updateExecution` (via `JdbcToolExecutionRepository`, `JdbcToolExecutionObservations`)                                                                                                                                                                                             | **<= ~1.005 MiB** (`TOOL_RESULT_LIMIT_BYTES + 4096` + diagnostics); same theoretical `WriteBigDecimalAsPlain` amplification caveat.                                                                                                                    | `MEDIUMTEXT` (same caveat as #41).                                                                          |

#### Group D — 2 Columns (Aggregate Snapshots)

| #   | Table.Column                          | Production Writers                                     | Encoded UTF-8 Bound / Uncertainty                                                                         | Chosen Type & Rationale                                |
| --- | ------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 43  | `ma_side_query.private_history_json`  | `ManagedSideQueryStore.admit`, `releaseInput` (`'[]'`) | **21.2 MB unescaped** (20 pairs × `1 MiB` answer + `4,096`-char question), up to **126 MB** JSON-escaped. | **Retain `LONGTEXT`** (provably exceeds `MEDIUMTEXT`). |
| 44  | `ma_user_message_command.result_json` | `JdbcManagedUserMessageStore.commandLocked`            | **268 MB – 768 MB** (up to 32 full queued message inputs).                                                | **Retain `LONGTEXT`** (provably exceeds `MEDIUMTEXT`). |

#### Group E — 12 Columns (Document Writers and Bounds Before Narrowing)

| #   | Table.Column                                  | Production Writers                                                                                                                                                                             | Encoded UTF-8 Bound / Uncertainty                                                                                                                                                                                           | Chosen Type & Rationale                                                                                |
| --- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 45  | `ma_event_stream.output_ranges_json`          | `JdbcManagedTaskEventStore.appendOutput`                                                                                                                                                       | **Unbounded key count** (`2 + 88 × N` B for `N` distinct `(captureId, streamId)` pairs; `BACKLOG_BOUND = 512` does not cap keys).                                                                                           | `MEDIUMTEXT` (or `TEXT` only after adding a key-count cap).                                            |
| 46  | `ma_message.attributes_json`                  | `AgentMessageProjection.upsertItem`, `ProjectedMessageParts.writeItem` (`'{}'`)                                                                                                                | **8,388,629 B (~8.00 MiB)** via `inputAttachments` (capped at `MAX_ATTACHMENT_INPUT_BYTES = 8 MiB`); other shapes `<= ~1 MiB`.                                                                                              | `MEDIUMTEXT`.                                                                                          |
| 47  | `ma_operation.lifecycle_effects_receipt_json` | `JdbcWorkspaceLifecycleStore.saveLocked`, `AgentLifecycleOperations.beginLifecycle`                                                                                                            | **~2.2 KiB** canonical shape; **1 MiB** unclosed-key HTTP ceiling (`HttpSupport.MAXIMUM_JSON_BYTES`).                                                                                                                       | `TEXT` after closing/capping keys in `verifyEffects`, or `MEDIUMTEXT` as-is.                           |
| 48  | `ma_operation.request_json`                   | 17 active production classes across 30 `OperationKind`s (notably `WorkspaceIdentityReattestationStore`, `WorkspaceRecoveryStore`, `WorkspaceMigrationStore`, `JdbcPrWatchInjectionRepository`) | **Unbounded** (`WorkspaceIdentityReattestationStore` embeds unbounded worktrees + `1 MiB` Base64 files; recovery/migration allow `<= 16 MiB`; `PR_WATCH_INJECT` reaches ~65.9 KiB).                                         | **Retain `LONGTEXT`** until reattestation/recovery request sizes are capped well below 16 MiB.         |
| 49  | `ma_operation.result_json`                    | 13 active production classes (notably `WorkspaceRecoveryStore.finish`, `JdbcSshWorkspaceStore.reserve`, `JdbcExternalOwnerRecoveryRepository.complete`)                                        | **Up to ~32 MiB+** (`WorkspaceRecoveryStore.finish` double-JSON-encodes an un-sized `result` from a `<= 16 MiB` worker message).                                                                                            | **Retain `LONGTEXT`** as-is (`MEDIUMTEXT` only after bounding `WorkspaceRecoveryStore.finish` result). |
| 50  | `ma_operation_work.payload_json`              | `WorkspaceOperations.insertWork`, `updateWork`, `RuntimeAdmissionFences.reserveControl` (`'{}'`)                                                                                               | **~520 KiB – 1.6 MiB** worst case (`WorkspaceRecoveryStore.asset` and `sessionComplete` double-JSON-encode `<= 256 KiB` metadata/summary).                                                                                  | `MEDIUMTEXT`.                                                                                          |
| 51  | `ma_runtime_stage.entry_json`                 | `JdbcRuntimeStageStore.insertStageRow`                                                                                                                                                         | **<= ~16 MiB** (bounded by `HttpRuntimeTransport.pullObservationsV3` 16 MiB pull cap; raw `lines[]` has no per-entry byte cap and Fastjson2 `WriteNulls` re-encoding sits near the 16,777,215 B edge).                      | `MEDIUMTEXT` (add explicit `<= 15 MiB` guard in `stageBatch` before narrowing).                        |
| 52  | `ma_session_record.options_json`              | `JdbcManagedActionStore.apply`, `SideQueryConversation.save`                                                                                                                                   | **~65,580 B** for `ACTION` (`MAX_INLINE_RESOURCE_BYTES = 65,536 B` + Jackson number formatting -> **exceeds `TEXT` 65,535 B**); ~5–35 KiB for `CONVERSATION` (`acceptedTurns` keys lack per-key length cap).                | `MEDIUMTEXT` (or `TEXT` only with explicit `<= 65,535 B` cap).                                         |
| 53  | `ma_session_worktree.plan_json`               | `JdbcSessionWorktreeStore.admit`, `WorkspaceIdentityReattestationStore.complete`                                                                                                               | **~1–2 KiB** typical; **~41–50 KiB** extreme adversarial OS `PATH_MAX` paths (closed 21-field `Plan` record).                                                                                                               | `TEXT` (Batch 2/3 after adding explicit path-length check on `commonDirectory`).                       |
| 54  | `ma_session_worktree.identity_json`           | `JdbcSessionWorktreeStore.complete`, `WorkspaceIdentityReattestationStore.complete`                                                                                                            | **~0.5–9 KiB** typical; **~25–50 KiB** adversarial; theoretical rogue-SSH unclosed `target` map up to ~65.5 KiB (`RECORD_LIMIT = 64 KiB`).                                                                                  | `TEXT` after closing `target` keys in `SshSessionWorktreeOperations.encodeIdentity`.                   |
| 55  | `ma_side_query.usage_json`                    | `ManagedSideQueryStore.snapshot`, `terminal`                                                                                                                                                   | **~200 B – 2 KiB** typical; **uncapped** in Java (`snapshot` performs no size/shape validation on `result.usage()`).                                                                                                        | `TEXT` after adding `<= 8–16 KiB` cap in `ManagedSideQueryStore.snapshot`, or `MEDIUMTEXT` as-is.      |
| 56  | `ma_storage.registration_json`                | `WorkspaceStorageGuard.prepareAlias`, `ExternalStorageRegistrationStore`, `JdbcSshWorkspaceStore.reserve`                                                                                      | `LOCAL <= 168 B`, `EXTERNAL <= 5.5 KiB`, `EPHEMERAL <= 2.6 KiB`, `SSH_LOCAL ~1.8–4 KiB` normal (**~128 KiB** theoretical worst case because `SshWorkspaceService.register` copies unclosed `identity` twice into `marker`). | `TEXT` after whitelisting SSH `identity` keys, or `MEDIUMTEXT` as-is.                                  |

## Rollout Order, Older-Binary Behavior, and Rollback

### Older-Binary Behavior

Because `V18__narrow_session_turn_bounded_text_columns.sql` is **not** marked
`compat_`, an older (`V17`) binary facing a `V18` database fails closed on all
three startup/check paths:

- **Server Flyway startup (`ManagedSchemaConfiguration`)**: refuses before
  `flyway.migrate()` with `Database schema version 18 is newer than or
unsupported by this server distribution (latest supported: 17)`.
- **Broker / embedded startup (`ManagedSchema.initialize` / `validate`)**:
  refuses on future unmarked Flyway history; on a history-free MySQL catalog,
  `ManagedSchemaCatalog` also rejects `TEXT` where `V17` expects `LONGTEXT`.
- **Upgrade preflight (`ManagedAgentPreflight.schemaCheck` /
  `ManagedLocalSchemaPreflight`)**: reports `FAIL` /
  `QWEN_SCHEMA_BLOCKED:newer:18:17`.

### Rollout Order

1. Take a consistent database backup before upgrading.
2. Run the Batch 1 read-only aggregate `OCTET_LENGTH` preflight queries on
   `ma_session` and `ma_turn`. Abort if any `oversized_*` count is non-zero
   and investigate without logging or truncating payload values.
3. Quiesce or drain old (`V17`) replicas so no `V17` process restarts against
   the upgraded database during rollout.
4. Start the `V18` Server distribution. `ManagedSchemaConfiguration` validates
   the `V17` catalog, re-runs the aggregate-only `OCTET_LENGTH` preflight
   guard, executes `V18`, and validates the resulting `TEXT` catalog.
5. Upgrade and start Broker/Worker instances against the `V18` catalog.

### Rollback

Type narrowing is outside the additive `compat` policy, so `V17` binaries
cannot start directly against a `V18` database:

- **Preferred rollback**: stop `V18` writers and restore the pre-upgrade
  database backup before restarting `V17` binaries.
- **Forward-fix alternative (when data written after upgrade must be kept)**:
  do **not** manually delete rows from `flyway_schema_history` or run
  `flyway repair`. Instead, ship a new incremental migration `V19` that widens
  the affected column(s) back to `LONGTEXT` (or `MEDIUMTEXT`) and deploy the
  fixed build.

## Design Decisions and Rationale

- **Batch 1 limited to 4 proven columns**: proves the shared `TEXT` tooling,
  aggregate-only preflight guard, MySQL/H2 metadata validation, and rollout
  mechanics on columns with tight mathematical ceilings (`<= 8,192 B` and
  `<= 19,689 B`) before touching larger or SPI-dependent columns.
- **Generic pre-migration narrowing guard derived from `appliedPrefix` vs
  `targetScripts`**: detects any `LONGTEXT`/`MEDIUMTEXT -> TEXT` or
  `LONGTEXT -> MEDIUMTEXT` transition on columns that already exist in the
  current catalog, avoids querying columns not yet added during multi-version
  upgrades (e.g., `V1 -> V18`), groups checks into one table scan per affected
  table, and automatically protects future narrowing batches (`V19+`).
- **`16,383` minimum `COLUMN_SIZE` for `TEXT` plus exact MySQL `TYPE_NAME`**:
  respects MySQL 8.4 `utf8mb4` `CHARACTER_MAXIMUM_LENGTH = floor(65535 / 4) =
16,383`, catches `TINYTEXT` (`63`/`255`) and narrow `VARCHAR` on both MySQL
  and H2, and preserves fail-closed MySQL storage-type checks across `TEXT`,
  `MEDIUMTEXT`, and `LONGTEXT`.
- **Single-column `ALTER TABLE` statements in `V18`**: matches `V10`/`V16`/`V17`
  and guarantees identical execution on H2 `MODE=MySQL` and MySQL 8.4.

## Constraints and Risks

- **No live data telemetry**: the 56-column audit is source-based; live
  databases may contain legacy rows from older builds or deployments where
  optional `CHECK` constraints were dropped. The aggregate `OCTET_LENGTH`
  guard mitigates this fail-closed before DDL execution.
- **Generated-column coupling in Batch 2**: `ma_session_journal_tx.operation`
  and `ma_runtime_binding.provision_seed_ciphertext` are referenced by
  generated columns and require explicit MySQL 8.4 `MODIFY COLUMN` testing
  before Batch 2 ships.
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
  - `ManagedSchemaConfigurationTest` & `ManagedLocalH2MigrationTest`: fresh
    install at `V18`, `V1..V17 -> V18` upgrades, and pre-migration abort when
    an existing row exceeds `65,535` UTF-8 bytes (including multi-byte UTF-8
    and exact `65,535` vs `65,536` boundary) without modifying schema or
    logging payload text.
  - `ManagedSchemaCompatibleMigrationTest`: verify `V17` distribution refuses
    a `V18` database on both Flyway and Broker paths.
  - Shell environment & permission rule persistence tests: UTF-8 multi-byte
    values, JSON escaping (`"`/`\`), null removals, Session updates, frozen
    Turn snapshots, and idempotent retries against the `V18` `TEXT` columns.
  - `ClassSizeRatchetTest`, `ModuleArchitectureTest`, and both Checkstyle
    profiles.
- **MySQL 8.4 integration tests (`ManagedSchemaMySqlIT`)**:
  - Fresh install (`Flyway` and `Broker` parity) and `V10..V17 -> V18` upgrade
    preserving existing rows.
  - Exact MySQL `TEXT` metadata acceptance and fail-closed mismatch rejection
    (`LONGTEXT`, `MEDIUMTEXT`, `TINYTEXT`, `VARCHAR(255)` vs `TEXT`, and
    `TEXT` vs `LONGTEXT`).
  - Exact `65,535`-byte write accepted and `65,536`-byte write rejected in
    strict SQL mode; pre-migration `OCTET_LENGTH` guard aborts `V17 -> V18`
    before any `ALTER TABLE` when a `65,536`-byte row exists (leaving
    `ma_session` and `ma_turn` untouched at `V17`).

## Acceptance Criteria

- All 56 `LONGTEXT` columns have documented production writers, encoded byte
  bounds or remaining uncertainties, target type, and rationale, accompanied
  by aggregate-only `OCTET_LENGTH` preflight SQL.
- `TEXT` is supported across DDL parsing, migration folding, and Server/Broker
  startup validation; MySQL type mismatches fail closed and H2 metadata is
  accepted.
- Pre-migration narrowing aborts cleanly on rows exceeding target byte limits
  without truncating or logging payloads.
- `V18` narrows the four Batch 1 columns while keeping `V1`–`V17` immutable
  and unmarked as `compat_`, verified on H2 and real MySQL 8.4 for fresh
  installs, `V17 -> V18` upgrades, boundary writes (`65,535` vs `65,536`),
  Shell/permission workflows, and `V17` older-binary refusal.

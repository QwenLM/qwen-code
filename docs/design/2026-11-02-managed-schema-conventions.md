# Managed schema conventions

[English](2026-11-02-managed-schema-conventions.md) | [简体中文](2026-11-02-managed-schema-conventions.zh-CN.md)

## Scope

Align the shared pre-release V1 database baseline with the MySQL conventions in
Alibaba's Java Development Manual (Huangshan edition). Server and Broker must
continue to initialize and validate the same catalog on MySQL 8.4 and H2.
Physical deletion and retention policies are outside this change.

Reference: the MySQL chapter, printed pages 32–35, in the
[official Huangshan manual](<https://github.com/alibaba/p3c/blob/6c59c8c36ecd8722c712d5685b8c3822c1c8b030/Java开发手册(黄山版).pdf>).

## Decisions

- Give every table an unsigned auto-increment `id` primary key and keep each
  business key as a unique key with its original column order and collation.
  `ma_session` and `ma_tenant_guard` coordinate their rows by business key: an
  unconditional upsert there would hit the duplicate through the secondary
  unique key, whose check takes next-key locks and, under `REPEATABLE READ`,
  leaves a lock on the `PRIMARY` supremum that blocks unrelated Sessions,
  tenants and guard domains. Acquisition therefore locks the business key first
  (`SELECT … FOR UPDATE`), and only when no row exists runs
  `INSERT … ON DUPLICATE KEY UPDATE` followed by a confirming
  `SELECT … FOR UPDATE`, so a held row keeps a record lock alone. Under
  `READ COMMITTED`, a missing-row locking read takes no gap lock and a
  duplicate-key upsert on concurrent first creation acquires an exclusive lock
  directly without an `S → X` upgrade. Because InnoDB duplicate checks on a
  secondary unique index still queue a waiting next-key lock over the gap before
  the colliding record even under `READ COMMITTED`, `ma_tenant_guard.guard_domain`
  uses `'placement'` and `'publication'` under the standard ascending
  `uk_ma_tenant_guard_business_key (tenant_id, guard_domain)` index (avoiding
  `DESC` index DDL for upstream DMS compatibility). Since `'placement'` sorts
  before `'publication'` in ascending `utf8mb4_bin` order—matching the global
  placement-before-publication lock order—a holder's subsequent insert of
  `'publication'` lands after `'placement'` instead of deadlocking in that gap,
  keeping unrelated tenants and concurrent first creators free of gap-lock
  blocking and deadlocks
  ([#21129](https://github.com/QwenLM/qwen-code/issues/21129)). Business
  identities, tenant scoping, idempotency, and fencing continue to use the
  business keys.
- Keep the existing `gmt_create` and `gmt_modified` names and all
  epoch-millisecond timestamp fields. Application clocks, lease deadlines, and
  ordered pagination depend on the current timestamp contracts.
  Do not add duplicate timestamps. Database row IDs are excluded from domain
  projections and CSI evidence.
- Use `is_` names and unsigned tiny integers for boolean columns. Keep nullable
  flags nullable and generated flags generated. Update SQL consumers and boolean
  row decoding together; serialized API and journal payload names stay intact.
  Range checks retain the 0/1 domain on both engines without H2's connection-bound
  optimization of constant `IN` lists.
- Use unsigned integer declarations for nonnegative counters, versions,
  generations, sizes, and ordinals. Validate signedness for every integer type on
  MySQL. H2 ignores unsigned storage ranges, so native MySQL evidence remains
  required. Retain the nonnegative CHECK constraints for H2. MySQL and MariaDB
  require `STRICT_TRANS_TABLES` or `STRICT_ALL_TABLES` in each connection's session
  `sql_mode` to reject ordinary out-of-range unsigned writes instead of clamping
  them; `IGNORE` writes can downgrade these errors to warnings.
- Name ordinary indexes with `idx_` and unique constraints with `uk_`. MySQL
  always exposes the primary index as `PRIMARY`; the DDL gives its constraint a
  table-specific `pk_` name where supported.
- Remove database foreign keys. Existing application admission, ownership, and
  transaction checks continue to govern related writes. Preserve all former
  parent and child identity indexes and business uniqueness constraints.
- Store fixed-width SHA-256 strings in `CHAR`. Keep shared receipt and operation
  digest columns variable-width when their namespaces store different digest
  formats.
- Keep full indexes for short discriminator strings: their complete values are
  needed by covering and ordered queries, and shortening them loses information.
  Use a bounded prefix for the longer host identity lookup. MySQL executable
  comments express its prefix while H2 uses the full-column equivalent.

## V3 index names

`V3__managed_index_names.sql` replaces four ordinary indexes on the frozen
baseline. The indexed columns, column order, and uniqueness stay the same.
MySQL and H2 share the same SQL. All four replacements are created before
the old indexes are dropped so each lookup stays indexed. MySQL 8.4 reports
warning 1831 while both names exist. After migration only the new names remain.

| Table                | Original name                       | New name                          |
| -------------------- | ----------------------------------- | --------------------------------- |
| `ma_journal_pack`    | `ix_ma_journal_pack_through`        | `idx_ma_journal_pack_through`     |
| `ma_journal_pack`    | `ix_ma_journal_pack_state`          | `idx_ma_journal_pack_state`       |
| `ma_runtime_binding` | `qwen_runtime_harness_bindings_idx` | `idx_ma_runtime_harness_bindings` |
| `ma_runtime_binding` | `qwen_runtime_storage_bindings_idx` | `idx_ma_runtime_storage_bindings` |

Flyway validates the applied migrations before upgrading a versioned catalog.
Leave the old indexes in place until it runs. For externally managed catalogs
without Flyway history, apply V2 first and create the new indexes before
starting the new binaries. Keep the old indexes until all old Server and
Broker instances have been retired. For a catalog that still has no history,
restore the original names before restarting older binaries. If Flyway has
recorded V3, a V2 Server rejects that version even with the original names.
Use a forward fix or restore a compatible database snapshot.

Verify V2 upgrades and fresh installs on MySQL 8.4 and H2. Check the ordered
columns and confirm that all ordinary MySQL indexes now start with `idx_`.

## Catalog validation

The V1 baseline digest is pinned by `ManagedSchema.FROZEN_V1_SHA256`. Until the
first formal Managed Agent release, in-place V1 changes re-pin that digest and
require recreating development catalogs created from an earlier V1; ordered
`V2+` migrations continue to apply on top of V1 without rewriting migration
history. Validation must reject missing row IDs, incorrect
primary or business keys, missing auto-increment behavior, changed integer
types or signedness, and changed index prefixes. It must continue rejecting
legacy, foreign, and structurally partial catalogs (missing tables, columns,
keys, or indexes).

External schema tools can omit some or all `CHECK` constraints. Startup and
preflight accept missing checks without adding them. When a baseline check is
present by name, validation still requires enforcement and a readable clause
and applies the existing expression comparison for the database engine.
Fresh installations keep all baseline checks. An omitted check leaves its
rule unenforced by the database. Because startup accepts catalogs without
baseline checks, future migrations must not assume an existing check is
present when issuing an unconditional `ALTER TABLE ... DROP CONSTRAINT` on
MySQL 8.4 (which has no `DROP CONSTRAINT` or `DROP CHECK IF EXISTS`); upgrading
a check-less catalog across a migration that unconditionally drops a missing
check requires adding it first or applying the DDL upgrade externally.

Shared Server/Broker admission and validation refuse non-strict or
non-`READ COMMITTED` MySQL or MariaDB sessions before schema writes. They accept
non-strict or `REPEATABLE READ` global defaults because session settings control
application connections. Every managed pool (standalone, embedded, and
maintenance) and standalone `--check` preflight initialize every new physical
MySQL or MariaDB connection — including replacement connections — with
`STRICT_TRANS_TABLES` (preserving other session modes) and `READ COMMITTED`
transaction isolation. This removes the need for an application to change a
shared instance's global settings. Read-only snapshot paths and gap-dependent
collectors explicitly pin `REPEATABLE READ` per transaction. Custom DataSource
callers remain responsible for initializing every connection with strict mode
and `READ COMMITTED`, and retaining them throughout operation; a startup check
does not police later mode or isolation changes. No global SQL settings change
when configuring the pool. MariaDB's existing global and session
CHECK-enforcement requirements remain in force.

## Verification and acceptance

- Exercise Broker and Flyway initialization, repeated validation, row ID
  generation on fresh H2 and disposable MySQL 8.4 databases.
- Independently verify all 38 generated IDs are unique, every table uses its
  `id` primary key, and each business key stays unique in its original order.
  Native concurrency checks must preserve same-key exclusion,
  independent guard domains/tenants/Sessions, concurrent first creation,
  committed migration-fence visibility, SSH overlap arbitration, publication
  ordering and bounded lifecycle completion. Existing failures remain unresolved
  until the corrected revision passes the required native gates.
- Verify that duplicate business identities still fail, flags retain their
  values and nullability, and representative Server/Broker stores still read and
  write the renamed columns.
- Check snapshot/projection contracts, schema drift rejection, and relevant
  queue, publication, scheduling, Workspace and Runtime consumers.
- Verify startup and preflight accept existing catalogs with some or all
  baseline `CHECK` constraints omitted without recreating them, while still
  rejecting present checks that are disabled, unreadable, or altered under
  their baseline name, including when a sibling check on the same table is
  absent.
- Reject non-strict session modes and non-`READ COMMITTED` session isolation
  before initialization or validation, without querying global SQL defaults.
  Verify ordinary negative unsigned writes fail under both supported strict
  modes on MySQL.
- On a disposable MySQL 8.4 instance, verify simultaneous pooled connections and
  replacements after physical connection termination receive both
  `STRICT_TRANS_TABLES` and `READ COMMITTED`, preserve other modes, and leave
  global settings unchanged even when the URL requests a non-strict
  `REPEATABLE READ` session. Disable Connector/J automatic truncation handling
  in this test so only the pool initialization can supply strict mode. Verify H2
  embedding and existing MariaDB CHECK-enforcement rejection remain intact.
- Run focused local Maven checks within the module's shared validation budget;
  report full-suite and native-process gaps for CI.

Acceptance remains pending until the checks above and the required CI gates
pass. Changing row layout, removing foreign keys, and updating CSI field names
requires a fresh development installation under the existing pre-release policy.

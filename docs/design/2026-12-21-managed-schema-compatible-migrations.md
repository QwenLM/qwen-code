# Managed Schema Compatible Migrations

[English](2026-12-21-managed-schema-compatible-migrations.md) | [简体中文](2026-12-21-managed-schema-compatible-migrations.zh-CN.md)

Status: Implemented. Date: 2026-12-21.

## Problem and Current State

The Managed Agent server checks its database once, at startup. The Flyway path
(`ManagedSchemaConfiguration`), the embedded starter and Broker path
(`ManagedSchema.initialize` / `ManagedSchema.validate`), and the upgrade
command's `--check` database row (`ManagedAgentPreflight.schemaCheck`) share two
refusals:

1. **Version refusal.** If `flyway_schema_history` records a version the
   distribution does not ship, startup fails with
   `Database schema version N is newer than or unsupported`. `--check` reports
   the same case as FAIL.
2. **Exact structure.** After migration, the catalog must contain exactly the
   target tables, and each target table exactly the target columns.

Together they stop an older build from starting on any newer database, even when
the newer migration only adds something the older code never reads. V7 is an
example: it adds one nullable trace-only column to `ma_turn` and to
`ma_tool_execution`, and a V6 build still refuses a V7 database. Consequences:

- Rolling back the binary, or deploying a hotfix built from an older release
  branch, requires restoring a database backup, which discards everything
  written since the upgrade.
- In a multi-replica deployment, an old replica that restarts during a rolling
  upgrade enters a restart loop, while old replicas that keep running are never
  rechecked.

## Goals and Scope

### In Scope

- Let a migration author declare that a migration keeps every earlier build
  working, and let an older build start on such a database without migrating it.
- Keep every existing refusal for undeclared newer migrations, failed migrations,
  history-free catalogs, structural drift, partial migrations, and checksum
  mismatches.
- Apply the same rule to the Flyway path, the embedded starter and Broker path,
  and the `--check` database row.

### Out of Scope

- Schema changes. No table, column, or migration is added, and no existing
  migration file is renamed.
- Inferring compatibility from structure. The author declares it.
- The upgrade command's release-level `version` row, which still treats an older
  release as a backup restore.
- Builds released before this change. They keep refusing newer databases.

## Design

### Marker

A migration is declared compatible by the `compat_` prefix after the version
separator, for example `V8__compat_add_turn_note.sql`. Flyway derives the
description `compat add turn note` and stores it in
`flyway_schema_history.description`, so an older build reads the declaration from
the database without knowing the newer migration. An unmarked migration stays
incompatible, so forgetting the marker can only make a rollback refuse; it can
never admit one.

A marked migration promises that **every build that could run before it can
still run after it**. Because each marked migration promises this relative to the
state before it, the promise holds across any run of consecutive marked
migrations.

### Admission Rule

`ManagedSchemaCatalog.newerMigrationsCompatible(connection, latestVersion)` is
true only when:

- `flyway_schema_history` exists,
- it records at least one version newer than the distribution's latest
  migration, and
- every such row succeeded and has a description starting with `compat `.

Any newer row that failed, is a baseline, or lacks the marker — as well as any
unparsable version or unrecognized versionless row (such as a repeatable
migration) in history — makes it false. Flyway's own successful `SCHEMA` /
`TABLE` metadata rows and baseline rows at or below the distribution's latest
version are ignored.

| Database state seen by a build            | Result                                                            |
| ----------------------------------------- | ----------------------------------------------------------------- |
| No version newer than the build           | Existing behavior: migrate pending scripts, then exact validation |
| Newer versions, all marked and successful | Start without migrating, validate as a superset, log a WARN       |
| Any newer version unmarked or failed      | Refuse, as today                                                  |
| Newer catalog without Flyway history      | Refuse, as today (exact validation)                               |

### Superset Validation

When the rule admits a newer database, structural validation keeps every check
of the tables, columns, keys, indexes, generated columns, and CHECK constraints
the build knows, and tolerates only:

- extra tables whose names start with `ma_` (views and other names still fail);
- extra columns on known tables that are nullable or have a default, so the
  older build's inserts keep working. An extra `NOT NULL` column without a
  usable default (including an explicit `DEFAULT NULL` on H2, while preserving
  a string literal such as `DEFAULT 'NULL'`) fails with
  `Managed schema column added by a newer migration must be nullable or have a default`.

Extra indexes and CHECK constraints were already tolerated.

### Consumers

- `ManagedSchemaCatalog.validatePreMigrationCatalog` admits marked newer versions
  and their newer `ma_` tables, and reports whether it did.
- `ManagedSchemaConfiguration.requireSupportedAppliedVersions` skips
  `FUTURE_SUCCESS` rows when that report is true. Flyway's default
  `ignoreMigrationPatterns` (`*:future`) already lets `migrate()` pass without
  running anything.
- `ManagedSchema.validate` and `ManagedSchema.initialize` reuse the
  history-table presence observed while enumerating tables: history-free
  catalogs read no history and run exact validation, while catalogs with
  `flyway_schema_history` inspect future versions independently so unmarked or
  failed migrations (including index-only changes) are refused even when exact
  structural validation would pass. When all newer migrations are marked and
  succeeded, they validate once as a superset and log one WARN. The
  post-migration validation in the Flyway path goes through
  `ManagedSchema.validate`.
- `ManagedAgentPreflight.schemaCheck` reports a newer database whose newer
  migrations are all marked as WARN after both read-only Flyway validation
  (ignoring `*:future`) and `ManagedSchema.validate` pass, and keeps FAIL
  otherwise.

### Rules for Authors

A migration may be marked only when all of these hold:

- it adds tables, nullable or defaulted columns, or non-unique indexes;
- it does not drop, rename, or retype anything, and adds no `UNIQUE` key or
  CHECK on existing columns;
- data written by the newer build can be safely ignored by older builds. For
  example, fence columns that older builds would ignore make a migration
  ineligible;
- the newer build handles rows that an older build wrote with the new columns
  at NULL or at their defaults.

## Constraints and Risks

- Protection starts with builds that contain this change. A build released
  before it still refuses any newer database.
- Existing migration files cannot be renamed, because Flyway validation would
  report a description mismatch on databases that already applied them.
- Startup validation (and the contract test once marked migrations ship) catches
  dropped or missing tables/columns, retyped or nullability-changed shipped
  columns, non-`ma_` tables, and added `NOT NULL` columns without a usable
  default. Extra `UNIQUE` keys or `CHECK` constraints on existing columns and
  the semantic part (older builds ignoring new data) depend on review.
- Running old replicas are still not rechecked. Marked migrations are exactly
  the ones those replicas can keep running against.

## Validation Plan

- H2 tests with the shipped chain plus a synthetic `V8` (in
  `ManagedSchemaCompatibleMigrationTest`):
  - a marked `V8` lets the shipped build start without migrating, through both
    the Flyway path and `ManagedSchema.initialize`;
  - the same `V8` without the marker is refused;
  - a failed marked `V8` is refused;
  - a marked `V8` followed by an unmarked `V9` is refused;
  - a marked `V8` adding a `NOT NULL` column without a default (or with
    `DEFAULT NULL` on H2) is refused, while `DEFAULT 'NULL'` is admitted;
  - a marked `V8` adding a non-`ma_` table is refused;
  - a marked `V8` that drops a shipped column or table is refused;
  - an unmarked index-only (or `UNIQUE`-index-only) `V8` is refused on the
    embedded `ManagedSchema.initialize` / `validate` paths as well;
  - Flyway's `SCHEMA` creation row is ignored alongside a compatible `V8`, while
    an unrecognized versionless/repeatable row is refused across startup,
    embedded validation, and preflight;
  - a missing shipped migration (`MISSING_SUCCESS`) is still refused even when
    a newer migration is marked compatible;
  - the same marked `V8` applied without Flyway history is refused.
- A contract test applies each shipped marked migration with Flyway and validates
  the previous prefix against it.
- `ManagedAgentPreflightTest` covers the WARN and FAIL outcomes, including a
  compatible `V8` database whose shipped migration checksum was altered.
- `ManagedSchemaCompatibleMigrationMySqlIT` repeats the admission and refusal on
  MySQL 8.4, where column defaults come from Connector/J metadata.

## Acceptance Criteria

- A build containing this change starts on a database whose newer migrations
  are all marked compatible, without executing DDL or writing history.
- Every refusal listed under Current State still applies to unmarked, failed, or
  history-free newer databases.
- `--check` reports the admitted case as WARN and the refused cases as FAIL.
- Existing schema, preflight, and local H2 migration tests still pass.

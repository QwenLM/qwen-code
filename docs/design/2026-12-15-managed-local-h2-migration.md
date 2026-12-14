# Managed Local H2 Schema Upgrade Strategy, Pre-Upgrade Backups, and Controlled Recovery

[English](2026-12-15-managed-local-h2-migration.md) | [简体中文](2026-12-15-managed-local-h2-migration.zh-CN.md)

Status: Proposed and implemented in this slice (`P2-2`); release acceptance requires full CI verification. Date: 2026-12-15.

## Problem and Current State

Local Managed Agent dogfooding (`qwen serve --managed`) persists all durable state in an embedded H2 file database (`<dataDir>/database/managed.mv.db`, running in MySQL mode with `DATABASE_TO_LOWER=TRUE;DB_CLOSE_ON_EXIT=FALSE;WRITE_DELAY=0`). Today, three gaps create a high risk of upgrade breakage for local developers:

1. **In-place V1 baseline edits break existing H2 catalogs.** `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql` is the only migration resource and has been edited in place prior to a formal release. Whenever a developer upgrades CLI/server code after a V1 edit, Flyway rejects the existing `managed.mv.db` with a checksum mismatch or structural validation failure.
2. **Java schema startup blocks incremental `V2+` Flyway migrations.**
   - `ManagedSchemaConfiguration.freshManagedSchema` calls `ManagedSchema.validate(source)` **before** `flyway.migrate()` whenever any business tables already exist (`populated == true`), even when `flyway_schema_history` is present and valid pending `V2+` migrations await execution. Because `ManagedSchema.validate` compares the database against the final target schema, a valid `V1` catalog fails before Flyway can apply `V2`.
   - `ManagedSchema` loads only the single `V1__managed_schema.sql` file, hardcodes `schemaVersion(...)` to `1`, and `ManagedSchemaDdlParser` only parses `CREATE TABLE` and `CREATE INDEX`, so it cannot fold incremental `ALTER TABLE` / `DROP INDEX` / `CREATE TABLE` statements into the canonical target schema model.
3. **The CLI launcher lacks pre-upgrade snapshots, structured mismatch diagnostics, and controlled recovery.**
   - `openManagedLocalState` locks `<dataDir>` and validates `state.json`, then `managed-local-serve.ts` spawns Java directly without recording which CLI version or runtime fingerprint last booted cleanly and without taking a backup of `database/` + `state.json` before an upgrade runs migrations.
   - When Java fails during Flyway validation or `ManagedSchema.validate`, the launcher reports only `Java control plane exited (1). See <logPath>`, leaving users with neither a clear diagnosis nor a safe, non-destructive recovery path.

## Goals and Scope

### In Scope

1. **Java incremental Flyway migration chain & V1 freeze guard**:
   - Keep `V1__managed_schema.sql` byte-identical (zero checksum churn for existing local H2 catalogs) and freeze it via a deterministic SHA-256 baseline guard test so accidental in-place V1 edits fail fast with actionable instructions to add a `V2__*.sql` migration.
   - Extend `ManagedSchema`, `ManagedSchemaDdlParser`, `ManagedSchemaCatalog`, and `ManagedSchemaConfiguration` so Flyway can smoothly apply incremental `V2+` SQL migrations on top of an already-migrated `V1` H2 (or MySQL) catalog while strictly preserving all fail-closed refusals.
   - Prove end-to-end persistence continuity with real file-backed H2 upgrade tests (`V1` snapshot on disk → `V1 + V2` upgrade → rows preserved, structural validation passes, restart idempotent; tampered `V1` refused before writes; foreign catalog with forged `flyway_schema_history` refused before Flyway runs).
   - Update `packages/managed-agent-server/AGENTS.md` schema policy to document the frozen V1 baseline and incremental `V2+` migration rule.
2. **CLI pre-upgrade atomic snapshots, failure diagnosis, and controlled recovery**:
   - Add `packages/cli/src/serve/managed-local-storage-doctor.ts` and minimally wire it into `managed-local-state.ts` (and minimal non-overlapping startup hooks in `managed-local-serve.ts` strictly before `tenantId` initialization).
   - Track the last successful startup CLI version and runtime fingerprint in a dedicated owner-only metadata file (`<dataDir>/storage-meta.json`, mode `0600`), keeping `state.json` immutable and untouched.
   - Automatically take a bounded, atomic, read-only-source snapshot (`<dataDir>/backups/pre-upgrade-<timestamp>-<shortId>/`, directory `0700`, files `0600`, SHA-256 manifest, default retention of latest 5 pre-upgrade snapshots) before launching Java whenever an existing H2 database is opened under a new CLI version, changed runtime fingerprint, or untracked legacy state.
   - Parse only the incremental `server.log` slice emitted by the current Java startup attempt to classify Flyway checksum mismatches, migration errors, `ManagedSchema` validation failures, history-only catalogs, H2 file lock conflicts, and H2 file format incompatibilities, surfacing actionable recovery instructions pointing to the concrete backup path.
   - Provide explicit, non-destructive recovery helpers (`listManagedLocalBackups`, `restoreManagedLocalBackup`, `archiveAndResetManagedLocalDatabase`) that hold `.launcher.lock`, verify SHA-256 manifests, archive current state before any mutation, and never silently delete database files.

### Out of Scope / Strict Slice Boundaries

- No edits to `V1__managed_schema.sql` bytes (preserves compatibility with existing local H2 databases).
- No speculative production `V2__*.sql` file without an actual production schema change (the current shipped schema version stays `1`; `V2+` mechanics are exercised via isolated test migration chains).
- No Flyway `repair`, `outOfOrder`, or history-table mutation; fail-closed refusal of legacy, partial, foreign, history-only, and tampered catalogs remains intact.
- Strict slice isolation from parallel dogfooding slices: do not modify `tenantId` handling in `managed-local-serve.ts` (P1-1), `--managed` flag gating in `commands/serve.ts` (P1-2), `managed-local-runtime.ts` (P1-3), `managed-local-models.ts` (P2-1), or `packages/web-shell/**` (P1-4 / P2-3).

## Architecture and Decisions

### 1. Java Multi-Version Migration Chain and Canonical Target Derivation

- **Migration discovery (`ManagedSchema`)**:
  - `ManagedSchema.migrations()` loads versioned SQL resources matching `classpath*:db/managed-schema/V*__*.sql` via Spring's `PathMatchingResourcePatternResolver`, parses numeric Flyway version segments (`1`, `2`, `2.1`, ...), sorts numerically (so `V2` precedes `V10`), and rejects duplicate normalized versions.
  - `ManagedSchema.latestVersion()` returns the highest numeric migration version (currently `"1"`). `ManagedSchema.schemaFingerprint()` computes a deterministic SHA-256 digest over the ordered `(version, fileName, content)` sequence.
  - `ManagedSchema.schemaVersion(DataSource)` validates the schema and returns the highest applied major version from `flyway_schema_history` (falling back to the highest migration chain major version when initialized directly without Flyway). For the current single-file V1 baseline, it still returns `1`.
  - Package-private / public overloads accepting `List<MigrationScript>` allow verification suites to test real `V1 → V2` H2 file-database migrations against the exact production `ManagedSchemaConfiguration` and `ManagedSchemaCatalog` logic without adding a dummy `V2` script to production resources.
- **Incremental DDL folding (`ManagedSchemaDdlParser`)**:
  - `ManagedSchemaDdlParser.parse(List<String> migrationDdls)` replays ordered migration scripts into a single canonical `ParsedDdl`:
    - `CREATE TABLE` registers a new table specification.
    - `CREATE [UNIQUE] INDEX` attaches an index to its target table.
    - `DROP INDEX` removes an existing index from its target table.
    - `ALTER TABLE <name> <action> [, <action> ...]` supports `ADD [COLUMN]`, `DROP [COLUMN]`, `MODIFY [COLUMN]`, `CHANGE [COLUMN]`, `ADD CONSTRAINT ... CHECK (...)`, `ADD PRIMARY KEY`, `ADD [UNIQUE] [INDEX|KEY]` (unique forms fold into `uniqueKeys` by columns because H2 generates constraint-owned index names), `DROP CONSTRAINT` (named `CHECK` constraints; dropping named `UNIQUE`/`PRIMARY` constraints fails closed), and `DROP [INDEX|KEY]`.
  - Both Flyway and `ManagedSchemaCatalog` therefore continue to share a single SQL source of truth with zero duplicated schema definitions.
- **Fail-closed Flyway upgrade strategy (`ManagedSchemaConfiguration`)**:
  - `!populated && history`: refuse (`A history-only catalog is not a fresh Managed database`) without touching Flyway.
  - `!populated && !history`: `flyway.migrate()`, then `ManagedSchema.validate(source)`.
  - `populated && !history` (e.g., Broker-initialized catalog or foreign/partial catalog): validate full target schema via `ManagedSchema.validate(source)` **before** touching Flyway (preserving refusal of foreign/partial catalogs with zero Flyway interaction), then `baseline(latestVersion)`, `flyway.migrate()`, and final `ManagedSchema.validate(source)`.
  - `populated && history` (existing Flyway-managed catalog):
    1. Pre-migration catalog gate: inspect existing tables/views before invoking Flyway. Refuse immediately if any `VIEW` exists or if any table outside the target schema table set exists (blocks foreign catalogs with a forged `flyway_schema_history`).
    2. Validate applied migrations using Flyway's validator with `ignoreMigrationPatterns("*:pending")` so any in-place edit to an already-applied migration (`V1` checksum mismatch) fails immediately with Flyway's exact diagnostic before any pending `V2+` DDL runs.
    3. When pending migrations exist, validate that the current database matches the canonical `ParsedDdl` derived from the **already-applied** migration prefix (`V1..V_applied`), ensuring a manually broken/partial `V1` catalog cannot run `V2` DDL.
    4. Run `flyway.migrate()`, then run final `ManagedSchema.validate(source)` against the full target chain (`V1..V_latest`).

### 2. CLI Pre-Upgrade Snapshots, Mismatch Diagnostics, and Controlled Recovery

- **Metadata isolation (`<dataDir>/storage-meta.json`, mode `0600`)**:
  - Keeping upgrade tracking in `storage-meta.json` leaves `state.json` (which holds installation identity and private secrets) untouched and preserves existing immutability guarantees.
  - Schema:
    ```json
    {
      "schemaVersion": 1,
      "lastSuccessfulCliVersion": "0.30.0",
      "lastSuccessfulRuntimeFingerprint": "sha256:...",
      "lastSuccessfulStartupAt": "2026-12-15T00:00:00.000Z",
      "lastBackupPath": ".../backups/pre-upgrade-...",
      "lastBackupAt": "2026-12-15T00:00:00.000Z",
      "lastBackupReason": "version-upgrade"
    }
    ```
- **Atomic pre-upgrade snapshot (`prepareManagedLocalStorageForStartup`)**:
  - Runs inside `openManagedLocalState` after acquiring `.launcher.lock` and before Java starts (guaranteeing H2 is quiescent with no active file lock or in-flight writes).
  - Triggered only when `database/` already contains H2 database files (`*.mv.db` or `*.trace.db` / database regular files) AND either:
    - `storage-meta.json` is absent (`untracked-existing-database` — protects developers upgrading from versions prior to P2-2 on the very first run),
    - `lastSuccessfulCliVersion !== currentCliVersion` (`version-upgrade`), or
    - a runtime fingerprint (e.g., SHA-256 of `server.jar`) is supplied and differs from `lastSuccessfulRuntimeFingerprint` (`runtime-change`, protecting local dogfooding rebuilds within the same semver version).
  - Snapshot creation writes into `<dataDir>/backups/.tmp-pre-upgrade-<uuid>/` (`0700`), verifies every source entry via `lstat` (refusing symlinks and unexpected nested directories), copies regular files from `database/`, `state.json`, and optional `storage-meta.json` with mode `0600`, writes `backup-manifest.json` (`0600`) containing per-file byte sizes and SHA-256 hashes, and atomically `rename`s the directory to `<dataDir>/backups/pre-upgrade-<timestamp>-<shortId>`.
  - Bounded retention keeps the newest `maxBackups` (default `5`) manifest-verified `pre-upgrade-*` snapshots, pruning only older `pre-upgrade-*` snapshots (never removing the freshly created snapshot, user-created directories, `pre-restore-*`, or `archived-reset-*` archives) and cleaning abandoned `.tmp-pre-upgrade-*` staging directories.
  - Idempotent retry protection: when a failed upgrade is retried without modifying `database/` or `state.json`, the launcher verifies that the latest `pre-upgrade-*` snapshot for the same target CLI version and runtime fingerprint already matches every live file byte-for-byte (SHA-256) and reuses it instead of churning identical copies that would evict older pre-upgrade snapshots.
- **Readiness recording (`recordManagedLocalStorageReady`)**:
  - Called only after Java passes its `/readyz` probe (which guarantees Flyway migration and `ManagedSchema.validate` succeeded). Failed upgrades therefore never overwrite `lastSuccessfulCliVersion` / `lastSuccessfulRuntimeFingerprint`.
- **Actionable startup failure diagnosis (`diagnoseManagedLocalStartupFailure`)**:
  - `managed-local-serve.ts` captures the byte size of `logs/server.log` immediately before spawning Java. If Java exits or fails readiness, `diagnoseJavaFailure` reads only the newly appended tail (bounded to 64 KiB) and classifies known storage/schema failure signatures:
    - `flyway-checksum-mismatch`
    - `schema-version-newer`
    - `history-only-catalog`
    - `schema-validation-failed`
    - `flyway-migration-failed`
    - `database-locked`
    - `h2-file-incompatible`
  - Formats an actionable error message containing the diagnosed failure kind, concise log excerpt, concrete pre-upgrade or latest verified backup directory path, and explicit non-destructive recovery steps that a developer can run today: manual filesystem rollback from the snapshot directory (or moving `database/` aside into `backups/` for a fresh start) while keeping `state.json` installation identity and ports intact.
- **Explicit non-destructive recovery helpers**:
  - CLI command/subcommand wiring for the recovery helpers below is a follow-up slice; in this P2-2 slice the helpers are exported TypeScript functions and the startup diagnosis prints reachable manual steps rather than unreachable function names.
  - `listManagedLocalBackups(dataDirectory)`: lists verified backup snapshots newest-first with manifest metadata, refusing symlinks.
  - `restoreManagedLocalBackup(dataDirectory, backupNameOrPath)`: acquires `.launcher.lock`, verifies the target backup path stays inside `<dataDir>/backups` and every file matches its manifest SHA-256, archives the current `database/` + `state.json` to `backups/pre-restore-<ts>-<id>/`, stages restored files in a temporary directory, and replaces `database/`, `state.json`, and `storage-meta.json` with `0700`/`0600` permissions.
  - `archiveAndResetManagedLocalDatabase(dataDirectory, reason?)`: acquires `.launcher.lock`, archives `database/` (plus reference copies of `state.json` and `storage-meta.json`) into `backups/archived-reset-<ts>-<id>/` with a SHA-256 manifest, verifies the archive before replacing `database/` with an empty `0700` directory, preserves `state.json` installation identity/ports, and never deletes files without archiving first.

## Constraints and Security Invariants

- All paths inside `<dataDir>` and `<dataDir>/backups` reject symbolic links and path traversal outside `<dataDir>`.
- Directory permissions stay `0700` and file permissions `0600`; secrets in `state.json` are never logged in diagnostic messages or manifests (manifests store file paths, byte lengths, and SHA-256 digests only).
- `managed-local-storage-doctor.ts` does not access `process.env` directly, honoring the CLI `process-env-guard` invariant.
- No automatic/silent destructive database deletion or Flyway history rewriting ever happens during startup or recovery.
- The frozen `V1__managed_schema.sql` retains its historical pre-release header comments because Flyway checksums cover the entire file including comments; do not edit the baseline for comment-only changes. `README.md` and `AGENTS.md` carry the current policy.

## Validation and Acceptance Criteria

1. **Java verification** (using JDK 21 and an isolated Maven local repository populated with this worktree's `packages/sdk-java/qwencode`):
   - `ManagedSchemaTest`, `ManagedSchemaCatalogTest`, `ManagedSchemaConfigurationTest`, `ManagedLocalConfigurationTest`, `RuntimeBrokerFlywaySchemaTest`, `ManagedOperationSchemaUpgradeTest`, and the new `ManagedLocalH2MigrationTest` all pass.
   - Checkstyle and SpotBugs pass on `persistence`, `server`, and `verification`.
   - `ManagedLocalH2MigrationTest` witnesses:
     - Frozen `V1__managed_schema.sql` SHA-256 guard;
     - Real disk-backed H2 `V1` → `V1 + V2` incremental migration preserving `ma_workspace`, `ma_session`, `ma_turn`, `ma_message`, and `ma_request_receipt` rows, passing `ManagedSchema.validate`, and staying idempotent across restarts;
     - Real disk-backed H2 refusal on tampered `V1` (Flyway checksum mismatch) without corrupting stored rows;
     - Refusal of broken `V1` (dropped column) before running `V2` DDL;
     - Refusal of foreign catalog with forged `flyway_schema_history` before invoking Flyway.
2. **TypeScript & CLI verification**:
   - `npm run build && npm run typecheck` pass cleanly from the worktree root.
   - `managed-local-storage-doctor.test.ts`, `managed-local-state.test.ts`, `managed-local-serve.test.ts`, `process-env-guard.test.ts`, and `scripts/tests/check-flyway-migrations.test.js` pass cleanly.
   - Real H2 file-database + CLI storage doctor integration witness demonstrating: `V1` H2 database creation → automatic `pre-upgrade-*` snapshot on version/runtime change with SHA-256 manifest verification and bounded retention → `V1 + V2` smooth upgrade preserving rows → simulated checksum mismatch diagnosis pointing to the exact backup path → non-destructive `restoreManagedLocalBackup` and `archiveAndResetManagedLocalDatabase` round trips.

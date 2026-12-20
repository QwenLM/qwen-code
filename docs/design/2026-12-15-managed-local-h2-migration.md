# Managed Local H2 Schema Upgrade Strategy, Pre-Upgrade Backups, and Controlled Recovery

[English](2026-12-15-managed-local-h2-migration.md) | [简体中文](2026-12-15-managed-local-h2-migration.zh-CN.md)

Status: Implemented in this slice (`P2-2`); merge acceptance requires full CI verification. Date: 2026-12-15.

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
   - Keep `V1__managed_schema.sql` byte-identical (zero checksum churn for existing local H2 catalogs) and freeze it in production via `ManagedSchema.requireFrozenBaseline` (`ManagedSchema.FROZEN_V1_SHA256`) at migration discovery before fresh initialization or Flyway baseline, plus a deterministic SHA-256 guard test, so accidental in-place V1 edits fail fast with actionable instructions to add a `V2__*.sql` migration (without pinning chain cardinality to 1, so adding `V2__*.sql` stays green).
   - Extend `ManagedSchema`, `ManagedSchemaDdlParser` (+ `ManagedSchemaDdlAlterFolder`), `ManagedSchemaCatalog`, and `ManagedSchemaConfiguration` so Flyway can smoothly apply incremental `V2+` SQL migrations on top of an already-migrated `V1` H2 (or MySQL) catalog while strictly preserving all fail-closed refusals.
   - Prove end-to-end persistence continuity with real file-backed H2 upgrade tests (`V1` snapshot on disk → `V1 + V2` upgrade → rows preserved, structural validation passes, restart idempotent; tampered `V1` refused before writes; corrupted `V1` refused before `V2` DDL; foreign/view/extra-table/invalid-history catalogs refused before Flyway runs; Broker-initialized `V2` catalog baselined at `latestVersion`).
   - Update `packages/managed-agent-server/AGENTS.md` and `packages/managed-agent-server/README.md` schema policy to document the frozen V1 baseline and incremental `V2+` migration rule.
2. **CLI pre-upgrade atomic snapshots, failure diagnosis, and controlled recovery**:
   - Add `packages/cli/src/serve/managed-local-storage-doctor.ts` and minimally wire it into `managed-local-state.ts` (and minimal non-overlapping startup hooks in `managed-local-serve.ts` strictly before `tenantId` initialization).
   - Track the last successful startup CLI version and runtime fingerprint in a dedicated owner-only metadata file (`<dataDir>/storage-meta.json`, mode `0600`), keeping `state.json` immutable and untouched.
   - Automatically take a bounded, atomic, read-only-source snapshot (`<dataDir>/backups/pre-upgrade-<timestamp>-<shortId>/`, directory `0700`, files `0600`, SHA-256 manifest, default retention of latest 5 pre-upgrade snapshots) before launching Java whenever an existing H2 database is opened under a new CLI version, changed runtime fingerprint, untracked legacy state, or corrupt metadata.
   - Parse only the incremental `server.log` slice emitted by the current Java startup attempt to classify Flyway checksum mismatches, newer schema versions, history-only catalogs, `ManagedSchema` validation failures, migration execution errors, H2 file lock conflicts, and H2 file format incompatibilities, surfacing actionable recovery instructions pointing to the concrete verified `pre-upgrade` backup path.
   - Provide explicit, non-destructive recovery helpers (`listManagedLocalBackups`, `restoreManagedLocalBackup`, `archiveAndResetManagedLocalDatabase`) that hold `.launcher.lock`, verify SHA-256 manifests, archive current state before any mutation, roll back paired database + metadata on partial failure, and never silently delete database files.

### Out of Scope / Strict Slice Boundaries

- No edits to `V1__managed_schema.sql` bytes (preserves compatibility with existing local H2 databases).
- No speculative production `V2__*.sql` file without an actual production schema change (the current shipped schema version stays `1`; `V2+` mechanics are exercised via isolated test migration chains).
- No Flyway `repair`, `outOfOrder`, or history-table mutation; fail-closed refusal of legacy, partial, foreign, history-only, and tampered catalogs remains intact.
- Strict slice isolation from parallel dogfooding slices: do not modify `tenantId` handling in `managed-local-serve.ts` (P1-1), `--managed` flag gating in `commands/serve.ts` (P1-2), `managed-local-runtime.ts` (P1-3), `managed-local-models.ts` (P2-1), or `packages/web-shell/**` (P1-4 / P2-3).

## Architecture and Decisions

### 1. Java Multi-Version Migration Chain and Canonical Target Derivation

- **Migration discovery (`ManagedSchema`)**:
  - `ManagedSchema.migrations()` scans `classpath*:db/managed-schema/**` recursively via Spring's `PathMatchingResourcePatternResolver`, matching versioned SQL files with case-insensitive `.sql` suffixes (`^V(\d+(?:[._]\d+)*)__.+\.[sS][qQ][lL]$`) to align with Flyway's own scanner and `scripts/flyway-migration-utils.js`. It sorts numerically (so `V2` precedes `V10`) and rejects duplicate normalized versions.
  - `ManagedSchema.requireFrozenBaseline` verifies the discovered V1 script digest against `FROZEN_V1_SHA256` before fresh initialization, validation, or Flyway baseline; in-place V1 edits fail closed even in custom builds instead of silently forking new databases.
  - `ManagedSchema.latestVersion()` returns the highest numeric migration version (currently `"1"`). `ManagedSchema.canonicalTargetTables(scripts)` keeps `ManagedSchemaContract.TABLES` as the frozen V1 baseline tripwire on the first script while deriving the full target table set across `V1 + V2+` so table-creating `V2+` migrations work cleanly through `freshManagedSchema`.
  - `ManagedSchema.schemaVersion(DataSource)` validates the schema and returns the highest applied major version from `flyway_schema_history` (falling back to the highest migration chain major version when initialized directly without Flyway). For the current single-file V1 baseline, it still returns `1`.
  - Overloads accepting `List<MigrationScript>` (and package-private `freshManagedSchema(DataSource, List<MigrationScript>)` / `discoverMigrations(ClassLoader)`) allow verification suites to drive the production `ManagedSchemaConfiguration` and `ManagedSchemaCatalog` logic over real `V1 → V2` H2 file-database migrations without adding a dummy `V2` script to production resources.
- **Incremental DDL folding (`ManagedSchemaDdlParser` + `ManagedSchemaDdlAlterFolder`)**:
  - `ManagedSchemaDdlParser.parse(List<String> migrationDdls)` replays ordered migration scripts into a single canonical `ParsedDdl`, delegating `ALTER TABLE` and `DROP INDEX` folding to package-private `ManagedSchemaDdlAlterFolder` (keeping both classes well below the 800-line class-size ratchet):
    - `CREATE TABLE [IF NOT EXISTS]` registers a new table specification (retaining named `UNIQUE` constraints in `UniqueKeySpec` for later drops; unnamed `CHECK (...)` fails closed because catalog validation matches checks by declared name).
    - `CREATE [UNIQUE] INDEX [IF NOT EXISTS]` attaches an index to its target table (a duplicate index name without `IF NOT EXISTS` fails closed with `Canonical DDL repeats index`, mirroring duplicate `CREATE TABLE`); `DROP INDEX [IF EXISTS]` removes an index or named unique constraint.
    - `ALTER TABLE <name> <action> [, <action> ...]` supports `ADD [COLUMN] [IF NOT EXISTS]`, `DROP [COLUMN] [IF EXISTS]` (cascading column removal across `primaryKey`, `uniqueKeys`, `inlineIndexes`, external `indexes`, and referencing `checks`), `MODIFY [COLUMN]`, `CHANGE [COLUMN]` (renaming column references across `primaryKey`, `uniqueKeys`, `inlineIndexes`, external `indexes`, `checks`, and generated expressions; note H2 MySQL mode ignores type/nullability changes inside `CHANGE COLUMN`, so portable migrations use `MODIFY COLUMN` for type edits), `ADD CONSTRAINT ... PRIMARY KEY / UNIQUE / CHECK`, `ADD PRIMARY KEY`, `ADD [UNIQUE] [INDEX|KEY]`, `DROP PRIMARY KEY`, `DROP CONSTRAINT [IF EXISTS]` (named `CHECK` and named `UNIQUE` constraints), and `DROP [INDEX|KEY] [IF EXISTS]`. Unnamed `ADD CHECK (...)` fails closed.
  - Both Flyway and `ManagedSchemaCatalog` therefore continue to share a single SQL source of truth with zero duplicated schema definitions.
- **Fail-closed Flyway upgrade strategy (`ManagedSchemaConfiguration`)**:
  - `!populated && history`: refuse (`A history-only catalog is not a fresh Managed database`) without touching Flyway.
  - `!populated && !history`: `flyway.migrate()`, then `ManagedSchema.validate(source)`.
  - `populated && !history` (e.g., Broker-initialized catalog or foreign/partial catalog): validate full target schema via `ManagedSchema.validate(source, scripts, expectedTables)` **before** touching Flyway (preserving refusal of foreign/partial catalogs with zero Flyway interaction), then `baseline(latestVersion)`, `flyway.migrate()`, and final `ManagedSchema.validate(...)`.
  - `populated && history` (existing Flyway-managed catalog):
    1. Pre-migration catalog gate: inspect existing tables/views and `flyway_schema_history` before invoking Flyway. Refuse immediately if any `VIEW`, non-`ma_` foreign table, unexpected `ma_` table, empty/invalid history version, or newer/unsupported applied schema version exists (blocking forged-history foreign catalogs and downgrades with zero Flyway interaction).
    2. Validate applied migrations using Flyway's validator with `ignoreMigrationPatterns("*:pending")` so any in-place edit to an already-applied migration (`V1` checksum mismatch) fails immediately with Flyway's exact diagnostic before any pending `V2+` DDL runs.
    3. When pending migrations exist, validate that the current database matches the canonical `ParsedDdl` derived from the **already-applied** migration prefix (`V1..V_applied`), ensuring a manually broken/partial `V1` catalog cannot run `V2` DDL.
    4. Run `flyway.migrate()`, then run final `ManagedSchema.validate(...)` against the full target chain (`V1..V_latest`).

### 2. CLI Pre-Upgrade Snapshots, Mismatch Diagnostics, and Controlled Recovery

- **Metadata isolation (`<dataDir>/storage-meta.json`, mode `0600`)**:
  - Keeping upgrade tracking in `storage-meta.json` leaves `state.json` (which holds installation identity and private secrets) untouched and preserves existing immutability guarantees.
  - Schema (all 8 fields):
    ```json
    {
      "schemaVersion": 1,
      "lastSuccessfulCliVersion": "0.30.0",
      "lastSuccessfulRuntimeFingerprint": "sha256:...",
      "lastSuccessfulStartupAt": "2026-12-15T00:00:00.000Z",
      "lastBackupPath": ".../backups/pre-upgrade-...",
      "lastBackupAt": "2026-12-15T00:00:00.000Z",
      "lastBackupReason": "version-upgrade",
      "lastArchiveResetPath": ".../backups/archived-reset-..."
    }
    ```
- **Atomic pre-upgrade snapshot (`prepareManagedLocalStorageForStartup`)**:
  - Runs inside `openManagedLocalState` after acquiring `.launcher.lock` and before Java starts (guaranteeing H2 is quiescent with no active file lock or in-flight writes).
  - First sweeps abandoned `backups/.tmp-*` directories across all snapshot kinds, reclaims orphaned `.tmp-displaced-db-*` swap directories when a live database is present (the swap evidently completed), and fails closed if `database/` is empty alongside a leftover `.tmp-displaced-db-*` swap directory (preventing Java from silently initializing a fresh empty catalog over an interrupted restore/reset).
  - Triggered only when `database/` already contains H2 database files AND any of these four conditions holds:
    - `storage-meta.json` is corrupt (`corrupt-metadata`),
    - `storage-meta.json` is absent or lacks `lastSuccessfulCliVersion` (`untracked-existing-database` — protects developers upgrading from versions prior to P2-2 on the very first run),
    - `lastSuccessfulCliVersion !== currentCliVersion` (`version-upgrade`), or
    - a runtime fingerprint (e.g., SHA-256 of `server.jar`, following external symlinks to match `resolveManagedLocalRuntime`) is supplied and differs from `lastSuccessfulRuntimeFingerprint` (`runtime-change`, protecting local dogfooding rebuilds within the same semver version).
  - Snapshot creation writes into `<dataDir>/backups/.tmp-pre-upgrade-<uuid>/` (`0700`), verifies every source entry via `lstat` (refusing symlinks and unexpected nested directories), copies regular files from `database/`, `state.json`, and optional `storage-meta.json` with mode `0600`, measures `bytes` and SHA-256 from the copied destination file itself, writes `backup-manifest.json` (`0600`), and atomically `rename`s the directory to `<dataDir>/backups/pre-upgrade-<timestamp>-<shortId>`.
  - Bounded retention keeps the newest `maxBackups` (default `5`) manifest-verified `pre-upgrade-*` snapshots, pruning only older `pre-upgrade-*` snapshots on a best-effort basis (never aborting startup if deleting an old entry fails; never removing the freshly created snapshot, user-created directories, `pre-restore-*`, or `archived-reset-*` archives) and surfacing pruned snapshot names in launcher stdout.
  - Failed-upgrade retry protection: when a failed upgrade is retried for the same target CLI version and runtime fingerprint (since the last successful startup), the launcher reuses the earliest verified `pre-upgrade-*` snapshot created for that in-progress upgrade instead of minting new snapshots on partially mutated files that would overwrite or evict the genuine pre-migration rollback point. This key-based reuse applies to `corrupt-metadata` retries too (`previous*` fields are absent on both the manifest and corrupt metadata, while a byte-identical legacy fallback remains).
- **Readiness recording (`recordManagedLocalStorageReady`)**:
  - Called on a best-effort basis only after Java passes its `/readyz` probe (which guarantees Flyway migration and `ManagedSchema.validate` succeeded). Failed upgrades never overwrite `lastSuccessfulCliVersion` / `lastSuccessfulRuntimeFingerprint`; a transient failure writing the bookmark logs a stderr warning instead of killing healthy running services; omitting `runtimeFingerprint` preserves any previously recorded `lastSuccessfulRuntimeFingerprint`.
- **Actionable startup failure diagnosis (`diagnoseManagedLocalStartupFailure`)**:
  - `managed-local-serve.ts` captures the byte size of `logs/server.log` immediately before spawning Java. If Java exits or fails readiness, `diagnoseJavaFailure` reads only the newly appended tail (bounded to 64 KiB) and classifies known storage/schema failure signatures:
    - `flyway-checksum-mismatch` (including the startup `Frozen V1 Managed schema baseline digest mismatch` pre-Flyway rejection)
    - `schema-version-newer`
    - `history-only-catalog`
    - `schema-validation-failed`
    - `flyway-migration-failed`
    - `database-locked`
    - `h2-file-incompatible`
  - Filters fallback rollback candidates strictly to manifest-verified `pre-upgrade` snapshots (never citing `archived-reset-*` or `pre-restore-*` archives as rollback targets), includes snapshot creation time and target CLI version in the message, warns when the snapshot predates `lastSuccessfulStartupAt` (rolling back would discard later data), and formats an actionable error message containing the diagnosed failure kind, concise log excerpt, concrete verified backup directory path (when present), and explicit non-destructive manual recovery steps (with specialized downgrade guidance for `schema-version-newer` that omits the rollback-replacement step).
- **Explicit non-destructive recovery helpers**:
  - CLI command/subcommand wiring for the recovery helpers below is a follow-up slice; in this P2-2 slice the helpers are exported TypeScript functions and the startup diagnosis prints reachable manual steps rather than unreachable function names.
  - `listManagedLocalBackups(dataDirectory)`: lists verified backup snapshots newest-first with manifest metadata, skipping invalid/symlink entries without blocking startup.
  - `restoreManagedLocalBackup(dataDirectory, backupNameOrPath)`: acquires `.launcher.lock` (distinguishing `ELOCKED` from filesystem errors, installing `onCompromised`, and re-checking `assertHeld()` inside the commit closure), refuses to proceed if a live database witness exists (`database/*.lock.db` or a TCP-listening recorded `javaPort`), verifies the target backup path stays inside `<dataDir>/backups` and every file matches its manifest SHA-256, stages restored database files through `copyFileSecure` and re-verifies copied bytes/SHA-256 against the manifest, archives and verifies the current `database/` + `state.json` into `backups/pre-restore-<ts>-<id>/`, and swaps `database/` together with `state.json` and `storage-meta.json` — rolling back `database/`, `state.json`, and `storage-meta.json` on partial metadata write failure or lock compromise before removing the displaced directory (post-rename chmod is best-effort).
  - `archiveAndResetManagedLocalDatabase(dataDirectory, reason?)`: acquires `.launcher.lock`, refuses when a live database witness exists (`database/*.lock.db` or listening recorded `javaPort`), archives `database/` (plus reference copies of `state.json` and `storage-meta.json`) into `backups/archived-reset-<ts>-<id>/` with a verified SHA-256 manifest, replaces `database/` with an empty `0700` directory and updates `storage-meta.json` (re-checking `assertHeld()`, and restoring the displaced `database/` plus previous `storage-meta.json` bytes if writing metadata fails or lock is compromised), preserves `state.json` installation identity/ports, and never deletes files without archiving first.

## Constraints and Security Invariants

- All paths inside `<dataDir>` and `<dataDir>/backups` reject symbolic links and path traversal outside `<dataDir>`.
- Directory permissions stay `0700` and file permissions `0600`; secrets in `state.json` are never logged in diagnostic messages or manifests (manifests store file paths, byte lengths, and SHA-256 digests only).
- `managed-local-storage-doctor.ts` does not access `process.env` directly, honoring the CLI `process-env-guard` invariant.
- No automatic/silent destructive database deletion or Flyway history rewriting ever happens during startup or recovery.
- The frozen `V1__managed_schema.sql` retains its historical pre-release header comments because Flyway checksums cover the entire file including comments; do not edit the baseline for comment-only changes. `README.md` and `AGENTS.md` carry the current policy.

## Validation and Acceptance Criteria

1. **Java automated verification** (using JDK 21 and an isolated Maven local repository populated with this worktree's `packages/sdk-java/qwencode`):
   - `ManagedSchemaTest`, `ManagedSchemaCatalogTest`, `ManagedSchemaConfigurationTest`, `ManagedLocalConfigurationTest`, `RuntimeBrokerFlywaySchemaTest`, `ManagedOperationSchemaUpgradeTest`, `ClassSizeRatchetTest`, `ModuleArchitectureTest`, `ManagedSchemaIncrementalDdlTest`, and `ManagedLocalH2MigrationTest` all pass.
   - Checkstyle and SpotBugs pass on `persistence`, `server`, and `verification`.
   - `ManagedLocalH2MigrationTest` and `ManagedSchemaIncrementalDdlTest` witness:
     - Frozen `V1__managed_schema.sql` SHA-256 guard (compatible with future `V2__*.sql` additions) and runtime `requireFrozenBaseline` rejection of tampered V1;
     - Recursive, case-insensitive `.sql` discovery matching Flyway and duplicate `CREATE INDEX` rejection;
     - Real disk-backed H2 `V1` → `V1 + V2` incremental migration driven through `freshManagedSchema`, preserving `ma_workspace`, `ma_session`, `ma_turn`, `ma_message`, and `ma_request_receipt` rows, enforcing the V2 `CHECK` constraint (`SQLState 23513` on a `VARCHAR(200)` column), passing `ManagedSchema.validate`, and staying idempotent across restarts;
     - Broker-initialized `V2` catalog without history baselined at version `"2"` without re-running `V2`;
     - Live H2 catalog validation matching `DROP CONSTRAINT uk_*`, `CHANGE COLUMN`, `MODIFY COLUMN`, `DROP COLUMN`, and `ADD CONSTRAINT ... CHECK`, plus `IF [NOT] EXISTS` idempotency;
     - Refusal of tampered `V1` (Flyway checksum mismatch), corrupted `V1` before `V2` DDL, foreign/view/extra-`ma_`/invalid-history catalogs with zero Flyway interaction, and downgrade to older distributions.
2. **TypeScript & CLI automated verification**:
   - `npm run build` and package typecheck for the affected packages pass cleanly from the worktree root.
   - `managed-local-storage-doctor.test.ts`, `managed-local-storage-doctor.recovery.test.ts`, `managed-local-state.test.ts`, `managed-local-serve.test.ts`, `process-env-guard.test.ts`, and `scripts/tests/check-flyway-migrations.test.js` pass cleanly, covering all 7 diagnosis kinds, `pre-upgrade`-only candidate filtering, retry rollback protection (including `corrupt-metadata` retries after DB mutation), default 5-snapshot retention, `.tmp-*` and orphaned `.tmp-displaced-db-*` cleanup, interrupted-swap refusal, paired DB+state+meta rollback on metadata write failure or lock compromise, lock liveness witness (`.lock.db` and recorded port), non-contention lock errors, snapshot freshness warnings, restore copy verification, best-effort prune and readiness persistence, and `serverJarPath`-driven `runtime-change` snapshots.
3. **Pre-merge local real-environment verification** (manual/harness verification outside mocked unit suites):
   - Boot the compiled Spring Boot executable JAR against a real file-backed H2 `managed.mv.db` driven by the compiled CLI storage-doctor/state modules across: fresh `V1` startup → `V1 → V2` upgrade with automatic `pre-upgrade-*` snapshot and row preservation → tampered migration checksum refusal and incremental log diagnosis → verified `restoreManagedLocalBackup` and `archiveAndResetManagedLocalDatabase` round trips.

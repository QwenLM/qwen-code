# Managed Runtime Distribution Decoupling and Local Upgrade Experience (P2)

[English](2026-12-21-managed-runtime-distribution-decoupling.md) | [简体中文](2026-12-21-managed-runtime-distribution-decoupling.zh-CN.md)

Status: Implemented, 2026-12-21.

## Problem Statement

`qwen serve --managed` previously hard-coupled the Java Managed Agent Server runtime artifact 1:1 to the CLI release version (`v${cliVersion}/qwen-managed-agent-server-${cliVersion}.jar`) and enforced `manifest.cliVersion === cliVersion` on every startup. That tight coupling created four recurring operational and user-experience failures:

1. **Redundant 53 MB downloads and lost caches on TS-only releases.** Even when a CLI release changed zero Java code, upgrading the CLI invalidated the local runtime directory (`~/.qwen/managed-runtime/<cliVersion>/<target>`) and forced users to re-download the full server JAR and re-run extraction and AppCDS training.
2. **Hard outage whenever a runtime asset lags behind npm publication.** If a CLI release shipped before its Java runtime finished publishing (or if the runtime workflow failed on a flaky check, or the user was offline), startup failed immediately even when an intact, protocol-compatible runtime was already cached on disk.
3. **Developer-only error messages shown to end users.** Mirror download failures and missing-payload errors instructed regular npm/standalone users to set `QWEN_MANAGED_LOCAL_RUNTIME_DIR` or run `npm run dev:managed-local` from a source checkout.
4. **Error-prone manual local H2 reset.** When a local H2 database hit a Flyway checksum mismatch or incompatible file state, users had to manually stop the service and move both `database` and `workspaces` into `<dataDir>/backups/archived-reset-<timestamp>/` (moving only `database` leaves stale `workspaces/**/.qwen-managed-storage.json` markers that trigger `409 workspace_unavailable` on the next boot).

## Goals and Non-Goals

### Goals

1. **Embedded CLI runtime manifest and version decoupling.** Embed a minimal manifest (`packages/cli/src/serve/managed-runtime-manifest.json`) declaring `runtimeVersion`, `protocolVersion`, and optional pinned `serverSha256`. Key cache directories and download URLs by `runtimeVersion`, while staying backward-compatible with `cliVersion` + remote `.sha256` when unpinned.
2. **Pinned SHA-256 trust root.** When `serverSha256` is pinned in the embedded manifest, verify both downloaded bytes and already-installed cached JARs directly against the pinned digest rather than trusting a remote `.sha256` file.
3. **Explicit, fail-closed compatible cache fallback.** When the target runtime is not installed locally and remote mirrors are unreachable or have not published the artifact yet, allow explicit fallback to the newest verified local cache matching `protocolVersion`. Keep fail-closed semantics for integrity failures, protocol mismatches, local filesystem errors, damaged target caches, explicit/colocated overrides, and strict mode.
4. **End-user-focused diagnostics.** Replace source-checkout tips in default download/runtime errors with actionable mirror-status, retry, upgrade/downgrade, and fallback guidance, while retaining environment-variable support and showing developer tips only in dev mode.
5. **One-command safe archive reset (`--reset-local-storage`).** Add `qwen serve --managed --reset-local-storage` to verify no live instance/lock/port conflict, atomically archive both `database` and `workspaces` into `<dataDir>/backups/archived-reset-<timestamp>-<shortId>/` while preserving `state.json`, and cleanly initialize on restart.
6. **Cross-version H2 upgrade smoke test.** Add a Java verification smoke test covering real production migration chains (`V1..VN`) from every historical version to the latest version, restart idempotency, and downgrade rejection.

### Non-Goals

- Modifying release workflows (`.github/workflows/release*.yml`, `.github/workflows/ci.yml`) or schema immutability scripts owned by P0/P1.
- Changing the managed server JAR filename convention (`qwen-managed-agent-server-<runtimeVersion>.jar`) or mirror URLs.
- Auto-resetting external MySQL databases or silently deleting local user data.
- Changing the cloud executable JAR or multi-node protocol semantics.

## Architecture and Design

### 1. Embedded Runtime Manifest Format

File: `packages/cli/src/serve/managed-runtime-manifest.json` (imported statically with `with { type: 'json' }`, copied to `packages/cli/dist/src/serve/` by `scripts/copy_files.js`, and inlined into the CLI bundle by `esbuild.config.js`).

```json
{
  "schemaVersion": 1,
  "protocolVersion": 1,
  "runtimeVersion": null,
  "serverSha256": null
}
```

| Field             | Type             | Contract                                                                                                                                                                                                                                              |
| ----------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`   | `1`              | Fixed integer schema version for the embedded manifest.                                                                                                                                                                                               |
| `protocolVersion` | positive integer | Compatibility contract between the CLI (signed headers, WebShell BFF, Hosted Harness long-poll, Broker API, local storage layout) and Managed Agent Server. Increment only on breaking CLI/server protocol changes. Current baseline: `1`.            |
| `runtimeVersion`  | `string \| null` | Exact release version (`^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`) or `null`. When `null`, resolves to the current `cliVersion` (full backward compatibility). When set (e.g. `"0.30.9"`), pure TS/CLI releases reuse that runtime key. |
| `serverSha256`    | `string \| null` | 64-character lowercase hex SHA-256 or `null`. **Invariant:** may only be non-null when `runtimeVersion` is also non-null; a manifest pinning `serverSha256` without `runtimeVersion` is rejected fail-closed.                                         |

### 2. Installed Runtime `manifest.json` and Cache Reuse

Installed runtimes remain stored at `~/.qwen/managed-runtime/<runtimeVersion>/<platform>-<arch>/`.

Newly downloaded or packaged `manifest.json` files retain `schemaVersion: 1` and `cliVersion` for backward compatibility, and record `runtimeVersion` and `protocolVersion`:

```json
{
  "schemaVersion": 1,
  "cliVersion": "0.30.9",
  "runtimeVersion": "0.30.9",
  "protocolVersion": 1,
  "target": "darwin-arm64",
  "javaMajor": 21,
  "javaSource": "system",
  "serverSha256": "<64-hex>"
}
```

Backward-compatible reading rules:

- `effectiveRuntimeVersion = manifest.runtimeVersion ?? manifest.cliVersion`.
- If `manifest.protocolVersion` is present, it must be a positive integer (any other value fails closed).
- If `manifest.protocolVersion` is omitted (legacy `schemaVersion: 1` payloads written prior to P2), it defaults to `1`. When the CLI remains on `protocolVersion: 1`, existing installed caches are seamlessly reused; once the CLI advances to `protocolVersion >= 2`, legacy caches automatically fail protocol validation.
- Because `managed-local-runtime-cache.ts` keys extracted layers and AppCDS archives by `serverSha256` + Java identity, two CLI versions sharing the same `runtimeVersion` reuse both `~/.qwen/managed-runtime/<runtimeVersion>/<target>/server.jar` and `<dataDir>/runtime-cache/` with zero re-download and zero re-extraction.

### 3. SHA-256 Trust Root and Resolution Order

Resolution precedence remains strictly ordered:

1. **Explicit override (`overrideDirectory` or `QWEN_MANAGED_LOCAL_RUNTIME_DIR`)**: Authoritative. Must pass `manifest.json`, `target`, `javaMajor === 21`, `protocolVersion`, version match (`effectiveRuntimeVersion === target.runtimeVersion` or `cliVersion`), `server.jar` SHA-256 against `manifest.serverSha256`, and Java 21 checks. Never downloads or falls back. Does not enforce embedded `pinnedServerSha256` so local developer builds continue to work.
2. **Colocated payload (`<cliEntryDir>/managed-runtime`)**: Authoritative whenever the directory exists. Must pass the same manifest, protocol, version, `manifest.serverSha256`, and Java 21 checks. If damaged or missing `manifest.json`, fails closed without downloading or falling back.
3. **Managed cache target (`~/.qwen/managed-runtime/<runtimeVersion>/<target>`)**:
   - **Symlink guards**: Reject any symlink at `~/.qwen/managed-runtime`, `~/.qwen/managed-runtime/<runtimeVersion>`, `<target>`, `manifest.json`, or `server.jar` before loading or downloading.
   - **If already present**: Verified strictly against `manifest.json`, `target`, `javaMajor === 21`, `runtimeVersion`, `protocolVersion`, and `server.jar` SHA-256. **When `pinnedServerSha256` is set in the embedded manifest**, both `manifest.serverSha256` and the actual `server.jar` digest must equal `pinnedServerSha256` — preventing simultaneous disk tampering of `manifest.json` + `server.jar`. If verification fails, startup fails closed without overwriting or falling back.
   - **If missing (`ENOENT`)**:
     - Verify local Java 21 before making any network request.
     - Download `v${runtimeVersion}/qwen-managed-agent-server-${runtimeVersion}.jar` from Aliyun OSS mirror, then GitHub Releases.
     - **Trust root**: When `pinnedServerSha256` is configured, download verifies the streamed JAR directly against `pinnedServerSha256` (no reliance on remote `.sha256`, closing synchronized mirror tampering). When unpinned (`serverSha256: null`), download keeps the existing remote `.sha256` + ZIP magic + size-bounded verification.

### 4. Compatible Cache Fallback Security Boundary

Fallback is considered **only** when all of the following hold:

- Resolution is on the default managed-cache path (not explicit override, not colocated).
- The preferred target directory `~/.qwen/managed-runtime/<runtimeVersion>/<target>` does not exist (`ENOENT`).
- Strict mode is not enabled (`QWEN_MANAGED_LOCAL_STRICT_RUNTIME` is unset or not truthy `1`/`true`).
- The remote download failed with an availability error category:
  - `'unpublished'` (e.g. OSS 403/404 + GitHub 404),
  - `'network'` (offline, DNS, timeout, 5xx, proxy 403 on all mirrors, or mid-body stream disconnects after HTTP 200 headers), or
  - `'mixed-not-found-network'`.

Fallback is **strictly forbidden (fail-closed)** when:

- The embedded manifest pins `serverSha256` (falling back to an unpinned cached version would bypass the SHA-256 trust root).
- Download failed with `'verification'` (tampered/corrupted remote payload or pinned SHA-256 mismatch) or `'filesystem'` (local disk/permission error).
- The preferred target directory exists on disk but fails integrity or protocol checks.
- `QWEN_MANAGED_LOCAL_STRICT_RUNTIME=1` (or `true`) is set.

Candidate selection rules when scanning `~/.qwen/managed-runtime/`:

- Ignore hidden entries, non-exact-semver directory names, and symlinks (`lstat` checks on version directory, `<target>` directory, `manifest.json`, and `server.jar`).
- Exclude candidates newer than the requested `runtimeVersion` (`semver.gt(candidate, target)`): shared caches may hold a newer prerelease or release carrying newer Flyway migrations that would forward-migrate the local database and block returning to the target version once mirrors recover.
- Require `schemaVersion === 1`, matching `<target>`, `javaMajor === 21`, `effectiveRuntimeVersion === <dirName>`, **`effectiveProtocolVersion === target.protocolVersion`**, `actualSha256 === manifest.serverSha256`, and valid Java 21 (bundled or verified system Java).
- Sort valid candidates `<= runtimeVersion` by preferring stable releases over prereleases when the target itself is stable, then descending by semantic version (`semver.rcompare`), and pick the newest verified runtime.
- **Explicit visibility**:
  - Emit a prominent warning on `stderr` naming the unavailable requested runtime version, the failure reason, the fallback cached runtime version, and `protocolVersion`.
  - Populate `ManagedLocalRuntime.fallbackFrom` and surface `runtimeVersion` and `protocolVersion` through `readManagedLocalRuntimeMetadata`.
- If candidate directories exist on disk for `<target>` but none pass verification (e.g. protocol mismatch or checksum corruption), fail closed and append a concise summary of why local caches were rejected to the download error.

### 5. End-User Error Message Policy

- **Default (regular installation)**: Never suggest `QWEN_MANAGED_LOCAL_RUNTIME_DIR` or `npm run dev:managed-local`. Present:
  1. Target `runtimeVersion` (and `cliVersion` when decoupled), platform target, and per-mirror status (Aliyun OSS / GitHub Releases).
  2. Category-specific next steps: wait & retry, check network/proxy, upgrade/downgrade CLI, or unset strict mode when compatible cache exists.
  3. Any rejected local cache reasons (protocol mismatch / corruption) when applicable.
- **Developer mode** (`DEV=true` or source-checkout CLI entry): Append the source-checkout guidance (`npm run dev:managed-local` / `QWEN_MANAGED_LOCAL_RUNTIME_DIR`).
- **Explicit `QWEN_MANAGED_LOCAL_RUNTIME_DIR` invalid**: Directly reference `QWEN_MANAGED_LOCAL_RUNTIME_DIR` because the user explicitly configured it, and tell them to fix or unset it.

### 6. One-Command Safe Local Storage Reset (`--reset-local-storage`)

Command: `qwen serve --managed --reset-local-storage` (compatible with `--managed-only` and `--managed-data-dir`).

#### Safety Guards (all fail-closed, zero silent deletion)

1. Requires `--managed`; passing `--reset-local-storage` alone fails before dispatch (`qwen serve: --reset-local-storage requires --managed.`).
2. Rejects external MySQL mode (whether configured via `--managed-db-*`, `QWEN_MANAGED_LOCAL_DB_*`, or persisted `storage-meta.json` `databaseEngine: "mysql"`).
3. Runs **after** front-door validation, database config resolution, runtime resolution, and WebShell asset verification, and **before** `openManagedLocalState` — ensuring no archive/reset occurs if startup prerequisites are broken.
4. Enforces data-directory safety (`canonicalizeBeforeCreate`, no symlink root, outside Git worktrees, refuses non-empty directory missing `state.json`).
5. Acquires `.launcher.lock` exclusively (`retries: 0`), validates existing `state.json` under the lock using the same file-type, `0600` permission, 16 KiB size, and `validateManagedLocalState` checks as normal startup (refusing corrupt/incomplete `state.json` before any snapshot or move), refuses if any `database/*.lock.db` exists, probes the validated `javaPort` and `harnessPort` on `127.0.0.1`, refuses if `database` or `workspaces` is a symlink, and refuses if `storage-meta.json` is corrupt while `database/` has no H2 files and `workspaces/` is non-empty (cannot prove workspaces belong to H2 rather than MySQL).

#### Atomic Archive, Crash-Safety Marker & Rollback Protocol

1. If an earlier reset crashed and left `.reset-in-progress.json`:
   - Normal startup (`prepareManagedLocalStorageForStartup`) and backup restore check `.reset-in-progress.json` before touching database/workspaces. If both directories and `storage-meta.json` (`lastArchiveResetPath`) were already committed and only marker cleanup was interrupted, the stale marker is removed; otherwise startup fails closed naming the archive path so an old database can never boot with an emptied `workspaces/`.
   - Re-running `qwen serve --managed --reset-local-storage` verifies the existing `archived-reset` archive referenced by `.reset-in-progress.json`, verifies that any remaining non-empty live `database/` and any pre-commit or foreign `.tmp-displaced-db-*` directory match the archive's `database/*` file set, sizes, and SHA-256 digests exactly (failing closed if modified or unarchived database files exist), and — only when the reset is already committed (`storage-meta.json.lastArchiveResetPath === archivePath`, empty live `database/` and `workspaces/`), the archive passes integrity verification, and the displaced directory name matches `displacedDbName` recorded in `.reset-in-progress.json` — allows a partially deleted displaced directory (a verified subset of the archive, including an empty directory) while still verifying every remaining entry's file type, name, size, and SHA-256. It then resumes without overwriting already-archived `workspaces/` and removes only verified displaced directories and the marker once committed.
2. Otherwise (no reset marker), refuse if any `.tmp-displaced-db-*` directory exists from an interrupted swap (never deleting unarchived displaced databases by prefix); if `database/` and `workspaces/` have no entries and `storage-meta.json` is not corrupt, perform a no-op reset.
3. Create and integrity-verify an atomic snapshot via `createAtomicSnapshot` under `<dataDir>/backups/archived-reset-<timestamp>-<shortId>/` (staged in `.tmp-archived-reset-<uuid>`, mode `0o700`), containing verified copies of `database/*`, `state.json`, `storage-meta.json`, and `backup-manifest.json` (`kind: 'archived-reset'`, `archivedWorkspaces: true/false`). Live `<dataDir>/state.json` is never modified or moved, preserving `installationId`, ports, signing keys, and access tokens.
4. Persist `<dataDir>/.reset-in-progress.json` atomically (`writeJsonAtomically`) recording the verified `archivePath` **before** moving `workspaces/` or `database/`.
5. If `workspaces/` is non-empty, atomically `rename` `workspaces/` → `<archivePath>/workspaces` and replace it with a fresh empty `workspaces/` (`0o700`). Directory `rename` is O(1) on the same filesystem and preserves nested user project files without copying or choking on large trees.
6. Atomically swap `database/` to a fresh empty `database/` (`0o700`) via `replaceDatabaseDirectoryWithRollback` (with deferred displaced-directory cleanup when `database/` was non-empty), updating live `storage-meta.json` (clearing stale `lastSuccessfulCliVersion` / `lastSuccessfulRuntimeFingerprint`, recording `lastArchiveResetPath`, `lastBackupPath`, `lastBackupAt`, and `lastBackupReason: 'manual-reset'`) and verifying `.launcher.lock` is still held before commit. Immediately mark `committed = true` once the swap and metadata commit succeed, then verify removal of the displaced old database directory before removing `.reset-in-progress.json`. Any post-commit cleanup failure (such as `EACCES`/`EIO` removing the displaced database or `.reset-in-progress.json`) preserves `archivePath`, leaves `workspaces/` emptied, and keeps `.reset-in-progress.json` so the next reset or startup can cleanly finish recovery.
7. **Rollback on pre-commit failure or lock compromise**: when `!committed`, restore original `database/` and `storage-meta.json`, atomically move `<archivePath>/workspaces` back to `workspaces/`, and remove the uncommitted archive and `.reset-in-progress.json` only when this attempt created the archive and both live directories are safely restored.

Startup failure diagnostics (`managed-local-storage-doctor.ts`) now recommend `qwen serve --managed --reset-local-storage` (including `--managed-data-dir <dir>` for custom directories) alongside the existing manual archive instructions.

### 7. Cross-Version H2 Upgrade Smoke Test

Added `packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/config/ManagedLocalH2CrossVersionUpgradeSmokeTest.java` (isolated from `ManagedAgentAcpIntegrationTest.java`):

- Dynamically loads `ManagedSchema.migrations()` (`V1..VN`, currently `V1..V7`).
- For every historical version `k` in `1..N-1`: initializes a fresh file-backed H2 database up to `Vk`, seeds representative workspace/session/turn/message/receipt rows, upgrades to `VN` through `ManagedSchemaConfiguration#freshManagedSchema`, verifies `flyway_schema_history` continuity, `ManagedSchema.schemaVersion === N`, historical data preservation, and restart idempotency.
- Verifies incremental step-by-step migration `V1 → V2 → ... → VN` on a single persistent H2 file without drift.
- Verifies downgrade refusal when an older `V1..Vk` migration chain boots against a `VN` H2 database.

## Constraints and Risks

- **Lock & port checks on reset**: Checking `.launcher.lock`, `database/*.lock.db`, and both persisted ports (`javaPort`, `harnessPort`) minimizes race windows against orphaned processes while remaining cross-platform.
- **Unpinned default in repo**: `managed-runtime-manifest.json` ships with `runtimeVersion: null, serverSha256: null` until release automation (P0/P1) opts into pinning a specific runtime version and digest for TS-only releases.
- **Protocol bump discipline**: Compatible cache fallback relies on `protocolVersion` being incremented whenever a breaking CLI/server contract change lands.

## Validation Plan and Acceptance Criteria

1. **CLI unit tests (`packages/cli/src/serve/managed-local-*.test.ts`, `packages/cli/src/commands/serve.test.ts`)**:
   - Embedded manifest parsing (pinned `runtimeVersion`, pinned `serverSha256`, unpinned fallback to `cliVersion`, invalid manifest fail-closed).
   - Cross-CLI-version reuse of cached runtime directory keyed by `runtimeVersion`.
   - Pinned `serverSha256` verification on download and installed cache, rejecting tampered JARs even if local `manifest.json` is also tampered.
   - Same-`protocolVersion` fallback when mirrors are unreachable/unpublished vs fail-closed on protocol mismatch, corrupt cache, verification failure, explicit/colocated failure, or strict mode.
   - End-user error messages free of `QWEN_MANAGED_LOCAL_RUNTIME_DIR` / `npm run dev:managed-local` by default, while retaining them in dev mode.
   - `--reset-local-storage` flag validation (`--managed` required, MySQL rejected), conflict guards (lock / `.lock.db` / active port / symlink), atomic archival of both `database` and `workspaces` preserving `state.json`, rollback on failure, and clean re-initialization.
2. **Script tests (`scripts/tests/managed-local-*.test.js`, `scripts/tests/managed-runtime-package.test.js`)**: Pass with `runtimeVersion` and `protocolVersion` manifest support.
3. **Java cross-version H2 upgrade smoke test**: `ManagedLocalH2CrossVersionUpgradeSmokeTest` plus Checkstyle (both executions) and SpotBugs pass under JDK 21 and Maven 3.9.11.
4. **Repo quality gates**: `npm run build`, `npm run typecheck`, `npm run check:serve-boundary`, and `eslint`/`oxlint` on changed files pass cleanly.

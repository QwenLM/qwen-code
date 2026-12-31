# Worktree Hibernate Read-Only Preview and Eligibility Diagnostics (H1)

[English](worktree-hibernate-preview-h1.md) | [简体中文](worktree-hibernate-preview-h1.zh-CN.md)

## Problem and Boundary

Linked Git worktrees in a pnpm workspace often retain large `node_modules` trees and ignored build outputs after active development pauses. Before any future slice introduces hibernate execution or UI controls, the daemon needs a strictly read-only diagnostic endpoint that determines whether a single linked worktree is safe to hibernate, explains every blocking condition with stable machine-readable reason codes, estimates bounded dependency/build/snapshot byte footprints, and declares what commands and metadata a later restore would require.

H1 is stacked on R1 (`POST /workspaces/:workspace/git/worktrees/artifacts/release/preview` and `/release`) and enforces these hard boundaries:

- **Strictly read-only**: never deletes `node_modules` or any other file, never runs `pnpm install` or `npm run build` against the target checkout, and never creates snapshot archives or metadata files on disk.
- **No regressions to adjacent surfaces**: leaves automatic retention, disk admission, C1 `GET /workspaces/:workspace/git/worktrees/storage-preview`, R1 `artifacts/release`, and `GET /workspaces/:workspace/git/worktrees` listing behavior untouched. Ordinary worktree listings never trigger recursive scans.
- **Serve and SDK** expose the preview. Core shares the existing metadata serializer with the preview and keeps the capture format unchanged. Web Shell UI is deferred to H4.

## Scope

H1 adds one read-only HTTP route and its typed SDK surface:

- Serve route: `POST /workspaces/:workspace/git/worktrees/hibernate/preview` accepting `{ path: string }`, implemented in `packages/serve/src/routes/workspace-git-worktrees-hibernate-preview.ts` and registered alongside existing Git worktree routes in `packages/serve/src/routes/workspace-git-worktrees.ts`.
- TypeScript SDK: H1 response types in `packages/sdk-typescript/src/daemon/git-worktree-types.ts` (re-exported through `src/daemon/types.ts`, `src/daemon/index.ts`, and `src/index.ts`) and `WorkspaceDaemonClient.workspaceGitWorktreeHibernatePreview(path: string)` in `packages/sdk-typescript/src/daemon/DaemonClient.ts`.

## Design

### Scope and Runtime Ownership

The route is `selected-runtime` scoped:

- Resolves the workspace via `resolveTrustedRuntime()`, failing closed on unknown (`400`), untrusted (`403`), or inactive (`503`) workspaces without falling back to the primary runtime.
- Checks `runtime.generationGuard?.assertOpen()` before work and before writing the response, returning `503 workspace_runtime_unavailable` via `sendGenerationClosedError()` if the runtime generation closes mid-request.
- Applies read headers (`applyReadHeaders()`) and binds an `AbortController` to premature response disconnects so streamed Git probes and filesystem walks stop promptly.
- Validates `{ path }` (`400 invalid_path` when missing/empty) and matches it strictly against `listGitWorktrees(runtime.workspaceCwd, runtime.env.effectiveEnv)` (`404 worktree_not_found` when unregistered).

### Cross-Platform Support Matrix

| Host Platform                      | Support Status | Process & Mount Safety Strategy                                                                                                                                                                          | Failure / Unsupported Semantics                                                                                                                                                                                                        |
| ---------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Linux (`linux`)**                | Supported      | `/proc/<pid>/cwd` for live process cwd occupancy; `/proc/self/mountinfo` + per-entry `stat.dev` for mount boundaries                                                                                     | Fails closed (`worktree_process_unknown` / `worktree_mount_unknown`) if `/proc` or `mountinfo` cannot be read                                                                                                                          |
| **macOS (`darwin`)**               | Supported      | `lsof -n -P -d cwd -F n` (falling back to `/usr/sbin/lsof` on `ENOENT`, bounded timeout/buffer, requiring non-empty parsed output) for live process occupancy; per-entry `stat.dev` for mount boundaries | Fails closed (`worktree_process_unknown`) when `lsof` is missing, restricted, times out, or returns empty output                                                                                                                       |
| **Windows (`win32`) & other OSes** | Unsupported    | Short-circuits immediately after route/worktree registration validation without reading target checkout contents                                                                                         | Returns HTTP `200` with `eligible: false`, `reasons: ['platform_unsupported']`, `null` byte estimates, and zero disk mutations (still enforcing `400 invalid_path`, `404 worktree_not_found`, and `503 workspace_runtime_unavailable`) |

H1 is strictly read-only and does not introduce a new daemon capability flag; it keeps its own Linux + macOS preview platform matrix (`isHibernatePreviewPlatformSupported`) and does **not** treat R1's Linux-only mutating `worktreeArtifactRelease` deletion capability (`isWorktreeArtifactReleaseSupported`) as authorization for hibernate preview.

### Eligibility and Fail-Closed Safety Gates

For a registered worktree, the route returns HTTP `200` with a structured `v: 1` diagnostic payload. Every condition that prevents safe hibernation appends a stable snake_case code to `reasons`, and `eligible` is `true` if and only if `reasons` is empty. Any unknown result on a required safety check fails closed.

1. **Structural and boundary gates (early exit without exposing target disk contents)**:
   - Main worktree (`worktree_is_main`), bare entry (`worktree_is_bare`), prunable registration (`worktree_prunable`).
   - Missing, non-directory, symlinked, or non-canonical worktree root (`worktree_path_missing`, `worktree_path_invalid`, `worktree_symlink_escape`, `worktree_path_unknown`).
   - Ownership and workspace containment via `resolveWorktreesOwnership()` and `workspaceRegistry.listAllEntries()`: refuses worktrees that are registered workspaces or contain one (`worktree_is_workspace`), worktrees owned by a sibling workspace (`worktree_owned_by_workspace`, without exposing sibling paths or scanning their contents), and unknown ownership/workspace checks (`worktree_ownership_unknown`, `worktree_workspace_check_unknown`).
   - Git identity verification via `lstat(<worktree>/.git)` (must be a same-device regular file) and `verifiedWorktreeGitDir()` (`worktree_git_identity_unknown`, `worktree_cross_mount`).
   - Mount boundaries via Linux `/proc/self/mountinfo` and per-entry `stat.dev` checks (`worktree_cross_mount`, `worktree_mount_unknown`): stops early before reading target dependency, build-output, or snapshot metadata and returns `null` for all byte estimates.
2. **Activity, lock, and nesting gates**:
   - Worktree lock (`worktree_locked`), active/running sessions via ownership summary and `countLiveSessionsIn()` across all managed runtimes (`worktree_session_active`, `worktree_session_unknown`), and live process working-directory probe (`worktree_process_running` via `/proc/<pid>/cwd` on Linux and `lsof` on macOS; fail-closed `worktree_process_unknown` when unavailable).
   - Nested worktrees from `listGitWorktrees()` or non-empty worktree roots under the checkout (`nested_worktree`, `nested_worktree_unknown`), plus populated submodules via `worktreeAdminHoldsModules()` and `worktreeHoldsSubmodules()` (`populated_submodule`, `submodule_status_unknown`).
   - Git index locks via `probeExistingGitIndexLock()` (`worktree_git_locked`) and unfinished Git operations via verified `gitDir` markers and `worktreeHasPendingGitOperation()` (`worktree_operation_in_progress`, `worktree_operation_unknown`).
3. **Read-only snapshot eligibility (`worktree-snapshot-service.ts` parity)**:
   - Inspects `--git-dir` / `--work-tree` status and streamed `git ls-files --stage -v -z` under `InventoryBudget` and `NO_EXEC_CONFIG` + `--no-optional-locks`.
   - Clean checkouts report `snapshot: { required: false, dirty: false, eligible: true, estimatedSourceBytes: 0 }`.
   - Dirty checkouts with untracked files, working-tree edits, deletions, or non-disposable ignored files are eligible (`snapshot.required: true`, `snapshot.eligible: true`) when they satisfy all snapshot capture invariants.
   - Rejects unborn HEAD (`worktree_head_missing`), hidden index bits (`assume-unchanged` or unauthorized `skip-worktree`, reusing `hasHiddenIndexBit()`, code `snapshot_hidden_index_bit`), staged vs worktree divergence (`snapshot_staged_worktree_mismatch`), staged changes on `skip-worktree` paths (`snapshot_staged_skip_worktree`), unmerged conflicts (`snapshot_unmerged_conflict`), non-UTF-8 deleted paths or symlink targets (`snapshot_non_utf8_path`), case-variant protected paths (`.GIT`, `.QWEN-SESSION`, code `snapshot_protected_path`), non-regular entries (`snapshot_non_regular_entry`), nested repositories (`nested_repository`), and delta capture bounds exceeding `DEFAULT_SNAPSHOT_MAX_FILES` / `DEFAULT_SNAPSHOT_MAX_BYTES` (`snapshot_bounds_exceeded`).
   - Snapshot filesystem invariants mirror `planDeltaSnapshotCapture`'s whole-tree walk (`walkWorktreeTree`): every non-excluded directory — including ordinary tracked directories and clean checkouts where no snapshot is strictly required — is walked under the single shared `InventoryBudget` to reject nested FIFOs/sockets/devices (`snapshot_non_regular_entry`) and non-UTF-8 symlink targets on clean tracked symlinks (`snapshot_non_utf8_path`). Disposable ignored trees (`node_modules`, `dist`, caches, nested worktrees) are skipped exactly as in the planner, and non-disposable ignored directories are covered by the existing delta-size walk; the validation walk intentionally has no separate depth cap (matching the planner), while total visited entries and elapsed time remain bounded by `DEFAULT_STORAGE_INVENTORY_MAX_ENTRIES` and `DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS`.
   - The full walk checks each subdirectory for a `.git` file or directory and for the combined bare-repository markers `HEAD`, `objects`, and `refs`. This covers repositories inside tracked directories and untracked bare repositories even when Git reports no directory entry.
   - Snapshot entries include regular files, symlinks and empty directories, including non-disposable ignored empty directories. Snapshot source bytes use logical file sizes, counting each inode once. The preview uses the capture serializer to check the 64 KiB UTF-8 metadata limit, including deletion paths and rename sources. It uses the registered HEAD for the size of both commit IDs, reserves a UUID when the session is unknown, and uses the worktree directory name when the managed slug is unavailable. Capture rechecks the actual header. Either an oversized header or a source bound violation yields `snapshot_bounds_exceeded` and unknown snapshot and restore estimates.
4. **Dependency and lockfile verification (`dependencies`)**:
   - Reads contained regular files (`openNoFollow`, same device, bounded sizes) for `package.json`, `.nvmrc`, `pnpm-lock.yaml`, `node_modules/.modules.yaml` (supporting both pnpm v11 JSON and pnpm v9/v10 YAML), and `node_modules/.pnpm/lock.yaml`.
   - Reports `present`, `rootKind` (`directory` | `symlink` | `missing` | `unsupported`), `packageManagerDeclared`, `packageManagerInstalled`, `lockfileMatchesInstalled` (`boolean | null`), and `estimatedBytes` (`number | null`).
   - Normalizes corepack integrity suffixes (e.g. `pnpm@11.24.0+sha512...` vs `pnpm@11.24.0`) before comparing declared and installed pnpm versions (`package_manager_mismatch`).
   - Verifies `node_modules` is a real same-device directory, Git-ignored and untracked, contains a real `.pnpm` virtual store matching `.modules.yaml#virtualStoreDir`, and matches `pnpm-lock.yaml` byte-for-byte with `node_modules/.pnpm/lock.yaml` (`lockfile_mismatch`). Internal pnpm symlinks inside `node_modules` are skipped without following.
5. **Bounded byte estimates, conservative partial diagnostics, and practical limits**:
   - Reuses a **single global `InventoryBudget`** (`DEFAULT_STORAGE_INVENTORY_MAX_ENTRIES = 100,000`, `DEFAULT_STORAGE_INVENTORY_MAX_DEPTH = 8`, `DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS = 3,000`) and `previewFileBytes()` from `daemon-storage-inventory.ts` — never accumulating separate per-phase budgets, never following symlinks, never crossing devices or nested repositories, and metering only single-link files (`stat.nlink === 1`) for `dependencies.estimatedBytes` and `buildOutputs.estimatedBytes` (`dist` and `packages/*/dist` when ignored and untracked).
   - **Diagnostic phase ordering (`snapshot → buildOutputs → dependencies`)**: after mount-boundary verification passes, H1 evaluates snapshot eligibility first, then build outputs, then dependency metadata and recursive `node_modules` sizing on the remaining global budget. Because `measureContainedDirectory()` also enforces `trackNestedRepoMarkers()`, an incomplete dependency scan can leave unchecked nested repositories behind and therefore **always** remains `eligible: false` with `inventory_budget_exhausted`, `dependencies.estimatedBytes: null`, and `restoreRequirements.estimatedRestoreFreeBytes: null`, while preserving independently completed `snapshot` and `buildOutputs` diagnostics.
   - **Conservative fail-closed boundaries**: unknown or violated mount boundaries (`worktree_mount_unknown` / `worktree_cross_mount`) stop immediately before any phase and return `null` for every estimate; global budget exhaustion before/during `snapshot`, request cancellation, or incomplete snapshot metadata remain fully conservative (`snapshot.eligible: null`, `buildOutputs.estimatedBytes: null`, `dependencies.estimatedBytes: null`, `estimatedRestoreFreeBytes: null`).
   - **Practical H1 limitation on large pnpm monorepos**: checkouts whose `node_modules` exceeds 8 directory levels, 100,000 total entries, or 3 seconds of traversal (such as large monorepos with nested `node_modules` or >100k dependency entries) deterministically return `eligible: false` with `inventory_budget_exhausted` and `null` dependency/restore byte estimates while still surfacing completed `snapshot` and `buildOutputs` diagnostics. Extending full eligibility to such large trees is deferred beyond H1.
   - `restoreRequirements` declares non-executed commands (such as `corepack pnpm install --frozen-lockfile`, plus `corepack pnpm run build` when a build script and ignored build outputs exist), `packageManager`, `lockfileDigest` (`sha256:<hex>`), `nodeVersion`, and `estimatedRestoreFreeBytes` (`number | null`, computed only when dependency, build-output, and snapshot diagnostics all completed). All byte counts are bounded read-only estimates and are explicitly not guaranteed reclaimable physical disk space due to hardlinks, copy-on-write reflinks, shared content-addressable stores, and filesystem block allocation.

### Response Schema (`v: 1`)

```ts
{
  v: 1,
  path: string,
  eligible: boolean,
  reasons: string[],
  dependencies: {
    present: boolean,
    rootKind: 'directory' | 'symlink' | 'missing' | 'unsupported',
    packageManagerDeclared?: string,
    packageManagerInstalled?: string,
    lockfileMatchesInstalled: boolean | null,
    estimatedBytes: number | null,
  },
  buildOutputs: {
    estimatedBytes: number | null,
  },
  snapshot: {
    required: boolean,
    dirty: boolean | null,
    eligible: boolean | null,
    estimatedSourceBytes: number | null,
  },
  restoreRequirements: {
    commands: string[],
    packageManager?: string,
    lockfileDigest?: string,
    nodeVersion?: string,
    estimatedRestoreFreeBytes: number | null,
  },
}
```

## Verification and Acceptance Criteria

- Serve unit tests in `packages/serve/src/routes/workspace-git-worktrees-hibernate-preview.test.ts` split cleanly across platform boundaries:
  - A platform-agnostic contract suite runs on every OS (Linux, macOS, and Windows) to verify `isHibernatePreviewPlatformSupported()`, `parseDarwinLsofCwds()`, `400 invalid_path` / `404 worktree_not_found` / `503 workspace_runtime_unavailable`, stable `platform_unsupported` fail-closed responses with `null` byte estimates and zero disk mutations, plus a macOS `lsof`-unavailable fail-closed check when applicable.
  - The full supported-platform diagnostic suite runs unconditionally on Linux (and on macOS whenever `lsof` can probe current-user cwds, while skipping via `describe.skipIf` on unsupported platforms such as Windows) to cover eligible clean checkouts, eligible dirty (untracked/modified) checkouts, missing/symlink `node_modules`, missing `.modules.yaml`, `packageManager` mismatch, lockfile mismatch, staged/worktree divergence, hidden index bits (`assume-unchanged` and `skip-worktree`), populated submodules, nested worktrees, active sessions, running processes, sibling workspaces, main worktree, locked/operation-in-progress/`index.lock`, closed generations, budget and depth exhaustion returning `null`, and before/after disk-immutability assertions.
- Snapshot filesystem tests cover nested repositories in tracked directories, bare repositories, empty directories after excluding disposable files, sparse hard links at and above 512 MiB, and deletions and renames that exceed 64 KiB after JSON serialization.
- SDK unit tests in `packages/sdk-typescript/test/unit/DaemonClient.worktree-hibernate-preview.test.ts` cover URL/body serialization, eligible and blocked payloads, type re-exports, and `404` errors from older daemons.
- Isolated HTTP smoke verification exercises the shipped route on a disposable Git repository and random localhost port without touching port `4170` or user worktrees.
- Acceptance criteria:
  1. The preview endpoint is registered alongside C1, R1, and remove without altering any existing endpoint behavior.
  2. All unknown critical checks fail closed and return stable machine-readable reason codes.
  3. Exhausted budgets and errors return `null` for byte estimates, never `0`.
  4. Preview performs zero disk mutations in the checkout or Git admin directory.
  5. `DaemonClient.ts` net additions remain ≤ 15 lines and all test/source size ratchet gates pass.

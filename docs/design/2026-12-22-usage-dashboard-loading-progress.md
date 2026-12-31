# Web Shell Daemon Status Usage Dashboard Loading Progress

[中文](2026-12-22-usage-dashboard-loading-progress.zh-CN.md)

## Background and Motivation

Opening the **Usage** tab inside the Web Shell **Daemon Status** dialog can take several seconds or longer on cold starts, after cache expiry, across midnight boundaries, when registered workspaces change, or on forced refresh (`?refresh=1`). Large histories (e.g. 10,000+ project directories, 10,000+ session transcripts, tens of megabytes of `usage_record.jsonl`) hit the native Rust `--projects-dir` discovery path.

Previously:

- Initial loading showed only a static `"Loading usage…"` line with no stage, scan count, progress bar, or elapsed time.
- Refreshing or switching ranges with an existing snapshot gave almost no visual feedback.
- Rust `summarize-usage --projects-dir` did not emit its post-discovery scan task count before parallel scanning began, so real large-history cold loads had no exact denominator for percentage progress.

## Goals and Non-Goals

### Goals

1. Provide real, accurate, monotonic loading progress — including exact `scanned / total (%)` on large-history Rust `--projects-dir` scans — from core through the daemon and SDK to Web Shell.
2. Keep the transport simple and zero-overhead on fast paths: keep `GET /usage/dashboard` as pure JSON and poll a lightweight in-memory `GET /usage/dashboard/progress` only when a load exceeds 300ms.
3. Prevent UI flicker / layout shift on fast cache hits and normal Today/7D/30D/day switches via a 300ms delay threshold for inline refresh banners.
4. Preserve 100% backward compatibility with older daemons (silent fallback on `404` from `/usage/dashboard/progress`) and older helper binaries (graceful indeterminate fallback if no `plan` frame arrives).

### Non-Goals

- Adding an SSE surface, stream admission caps, or custom frontend stream coalescing for usage loading.
- Adding progress reporting to Managed Web Shell diagnostics (which do not use `GET /usage/dashboard`).

## Architecture and Design

### 1. Native Rust Helper (`packages/core/vendor/session-scan/src/usage.rs`)

- In `cmd_summarize_usage_projects_dir_with_io`, right after emitting all `disc` frames and building `scan_tasks`, emit one `plan` frame and flush immediately before parallel file scanning starts:
  ```json
  { "type": "plan", "discovered": 13261, "toScan": 420 }
  ```
- Existing frame invariants (`header` → `dir_err`/`disc` → `plan` → `file` → `done`) remain strictly ordered, and persistent worker mode shares the exact same implementation.

### 2. Core Progress Reporting (`packages/core`)

- **`usage-scanner.ts`**:
  - `discoverAndSummarizeUsageWithRust` parses the `plan` frame (validated non-negative safe integers with `toScan <= discovered`, deduplicated via `seenKeys`), transitions phase from `'discovering'` to `'scanning'` with exact `totalFiles = toScan`, and separates `cachedFiles` (`unchanged`) from `skippedFiles` (`old` / `deferred`). Older binaries without `plan` remain fully supported (`totalFiles` stays `undefined`).
  - `summarizeUsageTranscriptsWithRust` reports `{ scannedFiles, totalFiles }` on each non-fallback `file` frame.
- **`usage-dashboard-progress.ts`**:
  - Exports `UsageDashboardProgressStage` (`'history' | 'ledgers' | 'discovering' | 'scanning' | 'aggregating'`) and `UsageDashboardProgress` (`stage`, `scannedFiles?`, `totalFiles?`, `cachedFiles?`, `skippedFiles?`, `completedRoots?`, `totalRoots?`).
  - Provides `createHistoryScanProgressTracker` (reconciling native discovery, Rust batch, and JS fallback without double-counting) and `createMultiRootScanProgressTracker` (withholding combined `totalFiles` until every root has reported a known total or finished).
- **`usage-dashboard-service.ts`**:
  - Reports `'history'` before `loadPersistedUsageHistory()` and multi-root ownership stat passes, `'ledgers'` per runtime root, and `'discovering'` → `'scanning'` across roots.

### 3. Daemon Progress Endpoint (`packages/serve`)

- **Route ownership**: Both `GET /usage/dashboard` and `GET /usage/dashboard/progress` are read-only process-global + registered-trusted-workspaces aggregate routes; trust filtering is unchanged.
- `packages/serve/src/server.ts` widens the lazy route matcher to `/^\/usage\/dashboard(?:\/progress)?\/?$/i`.
- `packages/serve/src/routes/usage-stats.ts`:
  - `GET /usage/dashboard` remains unchanged pure JSON, reusing existing coalescing, 60s memory cache, and 10m SWR.
  - `InFlightRefresh` stores `startedAt` and `progress` (updated in-place via `onProgress`), and `loadUsageHourly` tracks an `activeHourlyCount` / `activeHourlyStartedAt` counter.
  - `GET /usage/dashboard/progress` (`Cache-Control: no-store`) reads memory in O(1): returns `{ active: true, progress: { ...progress, elapsedMs } }` while a load or hourly aggregation is active, or `{ active: false }` when idle. Background Overview prefetches and visible Usage tab loads share the exact same `InFlightRefresh` automatically.

### 4. SDK (`packages/sdk-typescript`)

- Exports `DaemonUsageDashboardProgressStage`, `DaemonUsageDashboardProgress`, and `DaemonUsageDashboardProgressResponse`.
- Adds `DaemonClient.usageDashboardProgress({ signal?, timeoutMs? })` targeting `GET /usage/dashboard/progress` (default 5s timeout). `DaemonClient.usageDashboard` is untouched.

### 5. Web Shell (`packages/web-shell`)

- Adds optional `loadUsageDashboardProgress` action in `DaemonWorkspaceActions`.
- `useDaemonUsageDashboard`:
  - Keeps `loadUsageDashboard` calls and coalescing completely untouched.
  - When `loading` is true, waits **300ms** before starting serialized **500ms** polling of `loadUsageDashboardProgress`. Fast cache hits (<300ms) issue zero progress requests.
  - Records `workspaceActions` returning HTTP `404` in a `WeakSet` to stop polling silently against older daemons while re-enabling if the client switches daemons.
- `UsageDashboardTab` + `usage-dashboard-messages.ts` (6 locales: `en`, `zh-CN`, `zh-TW`, `ru`, `ar`, `ja`):
  - Initial load: renders a compact status card with localized stage label, determinate or indeterminate ARIA `progressbar`, scanned/total (%), separate cached vs skipped counts, workspace count, and elapsed seconds (`>= 1s`).
  - Refresh / range switch with existing data: delays rendering the slim inline progress banner by **300ms** (unless real progress has already arrived) to guarantee zero flicker and zero layout shift on fast switches.

## Cross-Platform Native Helper Note

`packages/core/vendor/session-scan/src/usage.rs` modifies the vendored Rust helper crate. `x64-linux` and `riscv64-linux` binaries are rebuilt locally via `scripts/build_session_scan.mjs`; `arm64-linux`, `arm64-darwin`, `x64-darwin`, and `x64-win32` require syncing from the `Verify Session Scan helper` workflow before merging a PR.

## Verification

- Rust crate unit tests (`181/181`, including `projects_dir_emits_plan_frame_before_scan_results`) and `verify-session-scan-helper-parity.cjs` on `x64-linux`.
- Core tests (`usage-dashboard-progress.test.ts`), explicitly crossing the 32-directory threshold (34 project dirs) to exercise the live Rust `--projects-dir` `plan` frame and verify exact `totalFiles`, `cachedFiles`, and `skippedFiles`.
- Serve (`usage-stats.progress.test.ts`), SDK (`DaemonClient.usage-dashboard-progress.test.ts`), and Web Shell (`useDaemonUsageDashboard.test.tsx`, `UsageDashboardTab.progress.test.tsx`) unit tests plus end-to-end live verification against an 80-project-directory / 20,000-transcript dataset.

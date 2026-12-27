# Daemon Disk Space Indicator in Web Shell

[English](daemon-disk-space-indicator.md) | [简体中文](daemon-disk-space-indicator.zh-CN.md)

Status: Landed in #19842 (2026-12-10); post-merge review hardening rounds 1–5 landed via #19927, rounds 6–10 via #20175, and rounds 11–14 via the carried-reading follow-up #20405 (squash `31ecc11ae6be`, merged 2026-12-14). Round 15 below is the one finding raised a minute before that merge and fixed in this follow-up.

## Problem

Web Shell currently alerts the user in the top-left sidebar when the daemon is CPU- or event-loop-overloaded (`runtime.loadAdmission`), pausing new session allocations until pressure subsides. Disk exhaustion (`ENOSPC`) is more destructive than transient CPU load: once a filesystem holding `~/.qwen`, a registered workspace, or `os.tmpdir()` runs out of bytes or inodes, transcript persistence, git worktrees, dependency installs, and daemon logging fail together. Today `qwen serve` performs no proactive disk-space monitoring, and Web Shell surfaces no warning in the sidebar or mobile header — at best a hidden `daemon_log_degraded` issue appears inside Daemon Status after file logging has already broken.

## Goals

- Monitor free bytes and free inodes asynchronously in `qwen serve` across `~/.qwen`, all registered local workspaces, and `os.tmpdir()`, deduplicated by filesystem device (`stat().dev`).
- Apply adaptive, monotonic two-tier thresholds with hysteresis so neither small container disks nor multi-terabyte development drives trigger false alarms or flicker at boundaries.
- Expose cached disk-space readings additively via `GET /daemon/status?detail=summary` (`runtime.diskSpace`) and corresponding `DaemonStatusReport.issues` entries (`daemon_disk_low` / `daemon_disk_critical`), reusing the existing 5-second summary poll with zero extra HTTP requests.
- Render a clickable disk-space warning/critical strip in the Web Shell top-left sidebar (coexisting with the overload strip up to two strips, plus a compact rail icon when collapsed) and a lightweight severity dot on the mobile top-bar menu button when the drawer is closed.
- Clicking the disk strip opens `DaemonStatusDialog` with a dedicated localized Disk Space Diagnostics card (affected mounts, roles, free/total bytes & inodes, thresholds, and one-click copy).
- Keep the indicator strictly advisory: neither warning nor critical state blocks creating new sessions, creating worktrees, restoring cold sessions, or sending prompts, so users can always open or use sessions to inspect and reclaim disk space.

## Scope Boundaries

- **No operation blocking or 503 refusals.** Unlike `loadAdmission`, disk alerts never disable "New session", never reject worktree creation, and need no reactive 503 cooldown state machine.
- **No extra polling loop.** Web Shell reads `runtime.diskSpace` from the existing `useDaemonOverloadPause` summary poll (which already stops on hidden tabs and guards in-flight requests).
- **Zero export-bundle growth.** All five-language disk-space copy (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) lives in an interactive-only module (`daemon-disk-copy.ts`), never imported by the HTML transcript export bundle.
- **Managed-mode exemption.** Consistent with `overloadPaused`, hosted `managedMode` hides local-daemon disk-space indicators and mobile menu alert badges.
- **Backward compatibility.** Older daemons omit `runtime.diskSpace`; Web Shell treats missing or `enabled: false` snapshots as inactive.
- **Fail-open probing.** Platforms or filesystems where `statfs` is unavailable, throws, or reports zero capacity (`totalBytes <= 0`) are skipped silently instead of inventing false alerts.

## Design

### Monitoring Scope & Sampling

`packages/cli/src/serve/disk-space-monitor.ts` implements `createDiskSpaceMonitor(...)`:

1. **Dynamic target collection.** Each tick collects targets via `getTargets()`:
   - Global Qwen data root (`Storage.getGlobalQwenDir()`, role `qwen_home`), covering transcripts, artifacts, logs, caches, and default worktrees.
   - Every non-internal registered local workspace `workspaceCwd` from `workspaceRegistry.listAll()` (role `workspace`); before the runtime registry is available (e.g. bootstrap phase or single-workspace direct embed), falls back to `boundWorkspace`.
   - `os.tmpdir()` (role `tmpdir`), where builds and installers frequently exhaust space first.
2. **Ancestor fallback & device deduplication.** For each normalized path, `fs.promises.stat` walks up to the nearest existing ancestor if the leaf does not exist yet. Targets sharing the same `String(stat.dev)` are merged into a single mount group recording the deduplicated `paths` and ordered `roles` (`qwen_home`, `workspace`, `tmpdir`), and `fs.promises.statfs` is called once per unique filesystem.
3. **Async interval & single-flight.** Sampling runs asynchronously on startup and every `DISK_SPACE_SAMPLE_MS = 30_000` ms on an `unref()`'d interval, with an `inFlight` guard so slow mounts cannot overlap ticks. `snapshot()` is synchronous and returns the latest cached `DiskSpaceSnapshot` (never doing disk I/O on `/daemon/status`). `dispose()` clears the timer and freezes the last snapshot so late in-flight completions cannot mutate disposed state.
4. **Lifecycle ownership.**
   - In `run-qwen-serve.ts`, one `diskSpaceMonitor` is created early before the bootstrap app and passed to both the bootstrap `/daemon/status` route and the runtime `createServeApp` deps; `getTargets` dynamically reads the active `workspaceRegistry` once built. It is disposed on shutdown/rebuild.
   - In direct `createServeApp` calls (`server.ts`) without an injected `getDiskSpaceSnapshot`, a default monitor is created alongside `loadAdmissionMonitor` (via a shared `server/health-monitors.ts` helper) and disposed on `serveAppLifecycle` drain.

### Thresholds & Hysteresis

Each mount independently tracks byte state and inode state (`ok` | `warning` | `critical`) using per-mount hysteresis stored by `deviceKey`. After each tick, only devices that left the current target set are pruned; a device whose path resolution fails, whose probe throws, or whose reading is rejected keeps its prior state, and its last mount reading is carried into that failed tick at its retained level. Never-seen devices do not fabricate a reading, and a reading without usable inode data cannot clear an established inode alert — it retains both the inode level and the last measured inode figures/thresholds so every renderer stays on inode wording instead of falling back to bytes. `sampledAtMs` advances only when every monitored device yields a real reading; a healthy sibling does not complete the sample:

- **Bytes** (`freeBytes = bavail * bsize`, `totalBytes = blocks * bsize`; skipped if `totalBytes <= 0` or non-finite):
  - `warnEnterBytes = Math.min(5 GiB, totalBytes * 0.10)`
  - `warnExitBytes  = Math.min(6 GiB, totalBytes * 0.12)`
  - `critEnterBytes = Math.min(1 GiB, totalBytes * 0.02)`
  - `critExitBytes  = Math.min(1.5 GiB, totalBytes * 0.03)`
  - Monotonicity `critEnter < critExit < warnEnter < warnExit` holds for all `totalBytes > 0`.
- **Inodes** (`freeInodes = ffree`, `totalInodes = files`; enabled only when `totalInodes >= 1_000` and `0 <= freeInodes <= totalInodes` so APFS/NTFS/FUSE/virtual filesystems reporting `files === 0` never false-alarm):
  - `warnEnterInodes = Math.min(50_000, Math.floor(totalInodes * 0.05))`
  - `warnExitInodes  = Math.min(60_000, Math.floor(totalInodes * 0.06))`
  - `critEnterInodes = Math.min(10_000, Math.floor(totalInodes * 0.01))`
  - `critExitInodes  = Math.min(15_000, Math.floor(totalInodes * 0.015))`
- **State transitions per metric**:
  - From `ok`: `< critEnter` -> `critical`; `< warnEnter` -> `warning`; else `ok`.
  - From `warning`: `< critEnter` -> `critical`; `>= warnExit` -> `ok`; else `warning`.
  - From `critical`: `>= warnExit` -> `ok`; `>= critExit` -> `warning`; else `critical`.
- **Mount & aggregate rollup**:
  - A mount's `level` is `max(bytesLevel, inodesLevel)` (`critical > warning > ok`); `reason` is `'both'` when both are non-`ok`, `'bytes'` or `'inodes'` when only one is non-`ok`, or `null` when `ok`.
  - `mounts` are sorted deterministically by severity descending (`critical` > `warning` > `ok`), then `freeBytes` ascending, then `probePath` ascending.
  - Snapshot `level` is the highest level across all measured mounts (`ok` when empty).

### Status Contract

- `GET /daemon/status?detail=summary` and `?detail=full` include optional `runtime.diskSpace?: DaemonDiskSpaceSnapshot` (types defined in `packages/sdk-typescript/src/daemon/disk-space-types.ts` and re-exported from `@qwen-code/sdk`, `@qwen-code/sdk/daemon`, and `@qwen-code/web-shell`).
- When `diskSpace.enabled && diskSpace.level !== 'ok'`, `buildDiskSpaceIssue` appends an issue to `report.issues`:
  - `warning`: `{ code: 'daemon_disk_low', severity: 'warning', message }`
  - `critical`: `{ code: 'daemon_disk_critical', severity: 'error', message }`

### Sidebar & Mobile Indicator

- `useDaemonOverloadPause` derives `diskSpace` from the same `summary` response (gated by `enabled && error === undefined && rawDiskSpace?.enabled === true`).
- `SidebarHealthStrips.tsx` encapsulates the top-left health indicators rendered in `WebShellSidebar`:
  - Expanded sidebar (above the "New session" row): renders up to two strips — the existing overload strip (`data-web-shell-overload-strip`) and/or the disk-space strip (`data-web-shell-disk-strip`, `data-level="warning"|"critical"`). Warning uses warning amber styling; critical uses error/destructive red styling.
  - Label summarizes the worst mount (e.g., `Low disk space · 2.1 GB free`, `Disk almost full · 420 MB free`, or `Low disk inodes · 12k free`), appending `(+N)` when additional mounts are also alerting.
  - Compact navigation rail (when home panel is hidden or collapsed): renders up to two compact icon buttons at the top of `railPrimary`, adjusting `railNavAvailableWithoutExtraMore` for both slots (`(overloadInRail ? 38 : 0) + (diskInRail ? 38 : 0)`), and suppressing duplicate hover tooltips while keeping keyboard focus hints.
  - Clicking the disk strip calls `onInspectDiskSpace` (opening `DaemonStatusDialog` on `overview` and closing the mobile drawer).
- **Mobile header alert badge.** When `!managedMode && !mobileDrawerOpen` and either `diskSpace` is `warning`/`critical` or `overloadPaused` is active, the non-managed compact hamburger buttons in `App.tsx` render a corner status dot (`data-web-shell-mobile-alert-badge="error"|"warning"`, red for critical disk, amber for disk warning or overload) and append the alert state to `aria-label`.
- **Live announcement.** `App.tsx`'s existing `aria-live="polite"` portal node announces a stable non-volatile onset string when disk space enters `warning` or `critical` (without fluctuating byte numbers).

### Diagnostics Card & Freshness Arbitration

- `DiskSpaceDiagnosticsCard.tsx` renders above the tabs in `DaemonStatusDialog` whenever `liveDiskSpace?.enabled && liveDiskSpace.level !== 'ok'`, displaying:
  - Header with severity badge (`Low` / `Critical`) and one-click `Copy diagnostics` (using `writeClipboardText` + `useCopiedFlash`).
  - Non-blocking note explaining sessions remain usable so users can reclaim space.
  - Per-mount breakdown listing roles (`~/.qwen`, `Workspace`, `Temp dir`), affected paths (isolated LTR via `<MachineText>` / `.diskMountPath` with `direction: ltr`), free/total bytes and percentage with trigger/recover thresholds, and inode figures/thresholds when reported.
- The Overview `Runtime` card adds a `Disk space` row showing `Healthy (min X free)`, `Low (X free)`, `Critical (X free)`, `Sampling…`, or `Disabled`.
- `SUMMARY_REDERIVED_ISSUE_CODES` adds `'daemon_disk_low'` and `'daemon_disk_critical'` so fresher summary polls cleanly replace/clear stale full-report disk issues; duplicate raw English `daemon_disk_*` rows are suppressed while `DiskSpaceDiagnosticsCard` is displayed, and `effectiveStatus` accounts for live disk severity (`critical` -> `'error'`, `warning` -> `'warning'`).

### Localization & Bundle Budget

- `daemon-disk-copy.ts` provides complete five-language copy (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with LTR isolation helpers (`LRI`…`PDI`) for Arabic strings and Traditional Chinese glyph hygiene.
- Because `daemon-disk-copy.ts` is imported only by interactive shell/dialog modules, the HTML export renderer bundle grows by 0 bytes.

## Design Decisions & Rationale

- **Adaptive capped thresholds (`min(absCap, ratio * total)`) instead of pure percentage or pure absolute.** Pure percentage alarms at 100 GiB free on a 2 TiB drive; pure absolute alarms at 50% full on a 10 GiB container. Taking `min` behaves sensibly across all disk sizes while keeping all four hysteresis points strictly monotonic.
- **Advisory-only even at critical.** Blocking new sessions when disk is full traps users who rely on a session to inspect disk usage and clean up worktrees or caches.
- **Shared summary poll and shared `SidebarHealthStrips` extraction.** Reusing the existing 5-second `summary` poll adds zero network overhead; extracting `SidebarHealthStrips.tsx` and `DiskSpaceDiagnosticsCard.tsx` keeps `WebShellSidebar.tsx`, `App.tsx`, and `DaemonStatusDialog.tsx` modular and safely below the TypeScript file-size ratchet.
- **Device deduplication with role aggregation.** On single-partition hosts `~/.qwen`, workspaces, and `/tmp` all live on `/`; deduplicating by `stat.dev` avoids three duplicate rows while still listing all affected roles/paths.

## Constraints & Risks

- **Network mounts / stale NFS.** `fs.promises.statfs` on a hung network mount could stall one sampling pass. Mitigated by async probing, single-flight guard, and never invoking `statfs` on HTTP request paths.
- **Cross-platform inode semantics.** Filesystems without fixed inode tables (`files === 0` or `< 1000`) skip inode evaluation to avoid false alerts.
- **TS file-size ratchet.** `server.ts`, `run-qwen-serve.ts`, `types.ts`, `App.tsx`, and `WebShellSidebar.tsx` sit near their ratchet ceilings; new logic must live in extracted modules.

## Validation Plan

- **Daemon monitor unit tests (`disk-space-monitor.test.ts`)**: byte & inode thresholds across small (10 GiB) and large (2 TiB) volumes, full hysteresis transitions (`ok -> warning -> critical -> warning -> ok`, direct `critical -> ok`, boundary hold), `dev` deduplication and role/path aggregation, ancestor fallback on missing leaf paths, fail-open on `statfs` failure and `totalBytes === 0` / `files === 0`, deterministic sorting, single-flight overlap prevention, stale device pruning, and `dispose()` freeze semantics.
- **Daemon status & wiring tests (`daemon-status.test.ts`, `server-default-bridge-wiring.test.ts`, `run-qwen-serve` bootstrap/runtime)**: `runtime.diskSpace` projection, `daemon_disk_low` (`warning`) and `daemon_disk_critical` (`error`) issue generation, bootstrap status inclusion, and monitor disposal.
- **SDK public surface test (`daemon-public-surface.test.ts`)**: compile-time type fence for `DaemonDiskSpaceSnapshot`, `DaemonDiskSpaceMountSnapshot`, `DaemonDiskSpaceLevel`, and `DaemonStatusReport['runtime']['diskSpace']`.
- **Web Shell unit tests**:
  - `useDaemonOverloadPause.test.ts`: exposes `diskSpace`, gates on `enabled && error === undefined`, clears on poll failure/disabled.
  - `daemon-disk-copy.test.ts`: all 5 locales complete, no simplified-only glyphs in `zh-TW`, strip label formatting (bytes/inodes/`+N`), plain-text diagnostic formatter.
  - `WebShellSidebar.overload-strip.test.tsx`: disk warning/critical strips, coexistence with overload strip (2 stacked strips), compact rail icons & hover/focus hint behavior, non-blocking ("New session" remains enabled when only disk alerts), click navigation.
  - `DaemonStatusDialog.test.tsx`: Disk Space Diagnostics card rendering, copy diagnostics, Runtime row states, `daemon_disk_*` suppression/dedup, freshness arbitration between summary and full reports, toolbar badge sync.
  - `AppPresentation.test.tsx`: mobile hamburger alert badge (hidden when drawer open or managed mode, amber for warning/overload, red for critical disk, accessible `aria-label`), live region onset announcement.
  - `rtl-code-direction.css.test.ts`: `.diskMountPath` pinned to `direction: ltr`.
- **Build & gate checks**: `npm run build`, `npm run typecheck`, `node scripts/ts-file-size-ratchet.mjs`, `packages/web-templates` export bundle check.

## Acceptance Criteria

- `qwen serve` asynchronously samples `~/.qwen`, registered local workspaces, and `os.tmpdir()` every 30 s, deduplicated by filesystem device, and exposes cached `runtime.diskSpace` on `GET /daemon/status`.
- When any monitored filesystem crosses the adaptive warning or critical threshold (bytes or inodes), Web Shell displays a clickable disk strip in the top-left sidebar (or compact rail icon when collapsed), stacking cleanly with the overload strip when both are active, without disabling new sessions or blocking work.
- When the mobile drawer is closed, the top-bar menu button displays an amber or red corner dot with an accessible alert label; opening the drawer reveals the full strip.
- Clicking the disk strip opens `DaemonStatusDialog` showing the localized Disk Space Diagnostics card with per-mount paths, roles, byte/inode figures, thresholds, and working plain-HTTP clipboard copy, while suppressing duplicate raw `daemon_disk_*` issue rows.
- Recovery past hysteresis exits clears the strip, badge, diagnostics card, and status issue automatically; older daemons omitting `runtime.diskSpace` remain unaffected.

## Post-merge Review Hardening (2026-12-11)

The original implementation landed in #19842. Its six approved non-blocking review items are addressed in this follow-up:

- Per-device hysteresis is now pruned only when a device leaves the target set; transient `statfs` exceptions and rejected bsize/block readings no longer reset established warning/critical state.
- The bootstrap `/daemon/status` error-severity rollup is covered directly by a dedicated bootstrap app test: a critical disk snapshot produces `status: 'error'` and `daemon_disk_critical`, while a healthy or missing snapshot preserves the existing warning-only startup state.
- A fresher summary whose disk snapshot has never completed its first sample (`sampledAtMs === 0`) can no longer clear a retained full-report disk issue or downgrade its badge; `hadStaleDiskIssue` and the summary re-derived row filter both require real sampling evidence.
- Disk alerting intentionally shares one compact formatter across the sidebar strip, diagnostics card, Runtime disk row, and copied text. Comments explicitly distinguish it from the memory chart's more precise `formatBytes`, avoiding accidental drift between the two distinct presentation contracts.
- Collection tests now exclude provenance-only `live-conversation` scratch workspaces and assert that the bound-workspace fallback still applies when such an internal runtime is the only registry candidate.
- The producer-side advisory contract is now exercised through an actual `POST /session` against a default admission app reporting critical disk pressure; creation succeeds and the bridge spawn is called.

### Follow-up validation counts

- `disk-space-monitor.test.ts`: 12 tests, including two transient-probe hysteresis cases and provenance-only internal workspace exclusion with fallback.
- `run-qwen-serve.bootstrap-disk-status.test.ts`: 2 bootstrap rollup tests (critical promotion and warning-only non-regression).
- `server-default-bridge-wiring.test.ts`: 21 tests, including actual session creation under a critical disk snapshot with load admission enabled on its default path.
- `daemon-disk-copy.test.ts`: 4 tests, including a shared-formatter consistency assertion across the strip, runtime value, and copied diagnostics.
- `DaemonStatusDialog.test.tsx`: 81 tests, including the never-sampled snapshot discriminator and a fresher, genuinely sampled recovery arm.
- Production mutation witnesses: restoring successful-sample-only pruning kills both hysteresis tests with `warning -> ok` and `critical -> warning`; collapsing bootstrap severity to runtime-failure alone kills the critical promotion test; removing the never-sampled protections produces the false all-clear; dropping the internal-provenance disjunct exposes the scratch workspace candidate.

## Verification Follow-up Hardening (2026-12-11, round 2)

Independent sandbox verification of the first follow-up head, plus a self-run drift matrix, produced three items addressed here:

- **Resolution-stage failures now preserve hysteresis too.** `stat()` errors other than `ENOENT`/`ENOTDIR` abort path resolution before any device group exists, so the `statfs`-stage guard alone still let such a tick prune the device. The monitor now remembers the last device each targeted path resolved to and marks it attempted when resolution fails, so a transient `EIO`/`EPERM` on a still-monitored path no longer clears its warning/critical state. Paths that leave the target set drop both their state and their remembered device.
- **Disk freshness coverage is exercised where it actually fires: a cached full report arbitrated against a fresher summary.** All fixtures keep the issue and its runtime snapshot reachable from one daemon payload (a report never carries a disk issue while its own snapshot reads `ok`, because the producer builds both from the same snapshot). Two round-2 identity-fallback arms were later removed as synthetic shapes no daemon could emit; the never-sampled and completed-sample arms described here are the real coverage.
- **Disk freshness tests moved to a focused sibling file** `DaemonStatusDialog.disk-freshness.test.tsx`, leaving the large dialog suite at its upstream size under the diff-scoped test-size gate.

Known limitation at round 2 (superseded in round 3): a tick whose probe fails then omitted that filesystem from `mounts`, so the strip and card could be absent for one 30 s interval. Round 3 removes this gap — see the next section.

### Round-2 validation counts

- `disk-space-monitor.test.ts`: 17 tests (adds `EIO`-warning and `EPERM`-critical resolution-stage arms, plus consecutive-failure persistence, departed-target pruning while another path fails, and re-mount onto a different device).
- `DaemonStatusDialog.disk-freshness.test.tsx`: 5 tests (new sibling file, including an arm proving disk recovery does not launder an unrelated retained full-report error).
- `DaemonStatusDialog.test.tsx`: no net growth from this PR; the follow-up's dialog assertions live in the sibling file.
- Mutation witnesses: dropping the remembered-device marking fails both resolution arms (`ok` vs `warning`, `warning` vs `critical`); requiring parseable timestamps inside `hadStaleDiskIssue` fails exactly the identity-fallback completed-sample arm and no other.

## Reviewer Follow-up Hardening (2026-12-11, round 3)

The third review round (on `98941cc11d`) raised one Critical and six Suggestions; all are addressed here:

- **Critical, fixed: a tick whose probes fail no longer publishes an `ok` snapshot.** At round 3, `sampledAtMs` was still stamped per tick (superseded in round 4) and the level used to be derived from `mounts` alone, so a failed probe could silently downgrade or clear a real critical device both in `/daemon/status` and in the dialog. The monitor now carries each attempted device's retained level AND its last mount reading into the published snapshot (pruning `lastMounts` by attempted devices, same as state). A device that has never been sampled carries nothing. The failing tick therefore still reports its retained level and still names the device, and `sampledAtMs === 0` keeps its documented "first sample not completed yet" meaning.
- **Load admission now honors the same unsampled rule as disk.** `hadStaleOverloadIssue` additionally requires `enabled === false || sampledAtMs > 0`, so a restarted daemon's first summary cannot erase a retained `system_overloaded` row, while `DISABLED_LOAD_ADMISSION_SNAPSHOT` still clears (three arms cover unsampled-keeps, sampled-clears, disabled-clears).
- **Bootstrap coverage now separates healthy from absent snapshots**: an explicit healthy snapshot must be echoed and must NOT promote severity, and the absent case is its own arm.
- **The producer-side advisory test now proves its premise.** The same app is asked for `GET /daemon/status?detail=summary` first and must show `runtime.diskSpace.level === 'critical'` plus a `daemon_disk_critical` issue (and `loadAdmission.enabled === true` from the injected non-overloaded snapshot) before `POST /session` returns 200. Dropping the snapshot passthrough therefore turns the case red.
- **CLI byte formatting gained the TB tier**, so daemon issue text and Web Shell surfaces agree above 1 TiB too; a `buildDiskSpaceIssue` case with a 20 TiB total asserts `20.0 TB`.
- **The departed-target arm now discriminates correctly** by re-adding at 5.5 GiB (inside `[warnEnter, warnExit)`) and asserting `ok`: 2 GiB was below warnEnter and proved nothing.
- **The remembered-device cleanup (revisited in round 5).** At round 3, `lastDeviceByPath` pruning appeared behavior-inert on single-device full departure because `deviceStates` and `lastMounts` were already pruned by `attemptedDevices`; round 5 later showed that on a shared device with partial departure followed by a failing re-entry, pruning `lastDeviceByPath` is independently load-bearing.
- **Unreachable synthetic freshness payloads were dropped**; see the round-2 correction above.

### Round-3 validation counts

- `disk-space-monitor.test.ts`: 20 tests (adds the two-device partial-probe-failure arm, the remembered-device cleanup arm, a 20 TiB issue-format case, and asserts the failing tick itself).
- `run-qwen-serve.bootstrap-disk-status.test.ts`: 3 tests (critical promotion, healthy echo, absent snapshot).
- `server-default-bridge-wiring.test.ts`: 21 tests, now asserting the critical premise on status before session creation with an enabled, non-overloaded load snapshot.
- `DaemonStatusDialog.freshness.test.tsx`: 6 tests (renamed sibling; three disk arms plus three load-admission arms).
- Production mutation witnesses: removing the carry-forward fold turns the failing-tick arms red (`ok` vs `warning`, `ok` vs `critical`); removing the overload unsampled conjunct fails exactly the unsampled arm. On this round's single-device fixture the `lastDeviceByPath` prune looked behavior-inert; round 5's shared-device re-entry arm later proved it independently load-bearing, so that reading applies only to the round-3 fixture.

## Fourth Review Hardening (2026-12-12)

The fourth review round (on `e0282236580`) found one Critical and six Suggestions. This round closes them across the producer, SDK, diagnostics and test fixtures:

- **The timestamp sentinel now means a complete sample.** `sampledAtMs` advances only when every monitored device yielded a real reading; a tick whose only successful probe is a healthy sibling or whose entire probe fails cannot advance time and certify recovery. Never-seen devices keep sentinel `0` with no mount entry, including across a daemon restart. A new partial-sample arm and a nothing-read arm pin both directions, plus a previously-critical device whose `stat()` fails before a group exists: even when its sibling reads healthy, the sentinel cannot advance.
- **Carried mounts now identify their actual reading correctly and their current targets.** Each mount has an optional `sampledAtMs`, so carried entries preserve their original reading time. Their `probePath` still names the device while `paths` and `roles` are rebuilt from this tick's targeted paths; a departed workspace path no longer appears in the attribution. Copied diagnostics initially compared `mount.sampledAtMs < snapshot.sampledAtMs` (superseded in round 5, which compares against the newest mount reading in the snapshot so the `last real reading: <ISO timestamp>` marker actually fires on incomplete ticks). The optional field is additive in the TypeScript SDK public-surface fence.
- **A lack of usable inode data does not lower an established inode alert.** Unreadable `files`/`ffree` retains the prior inode level rather than writing `ok`, while a valid healthy inode reading can still recover normally.
- **Normative docs and the PR body's risk note no longer claim that a failed tick omits the last reading.** The actual rules are: retain and republish the level and last known reading, rebuild target attribution, advance time only for a complete sample. They also retain the distinction between that semantic behavior and the remembered-device map's memory-hygiene pruning.
- **Dialog freshness tests now share typed base fixtures and badge helpers.** `daemon-status-test-fixtures.ts` provides the `DaemonStatusReport` runtime/report shape and an overrides factory, migrated into the large dialog suite, the metrics-sync suite, and the freshness suite; the `unknown`-shaped hook payload is used only at the existing compatibility boundary. This replaces the third copy instead of adding another one.

### Round-4 validation counts

- `disk-space-monitor.test.ts`: 25 tests (adds complete-sample sentinel, nothing-read sentinel, carried attribution and carried reading time, inode preservation, and the adversarial pre-group `stat()`-failure case found during this audit).
- `daemon-disk-copy.test.ts`: 5 tests (adds the carried reading's original timestamp marker).
- `DaemonStatusDialog.freshness.test.tsx`: 6 tests (three disk arms and three load-admission arms), using the shared typed fixtures.
- Bootstrap disk status: 3 tests. Producer-side session creation wiring: 21 tests. Two fixture-migrated dialog suites: 138 tests. SDK public-surface fences: 35 tests, including the carried-mount optional timestamp type assertion.
- Production mutation checks: always advancing tick time fails both unsampled-sentinel arms; carrying the old path/role while re-stamping reading time fails the departed-path arm; resetting inode state on unusable data returns `critical -> ok` and fails its dedicated arm. All three were restored immediately and re-verified.

## Fifth Review Hardening & `#19883` Export Alignment (2026-12-12)

The fifth review round (on `31092d3f39a`), sandboxed verification findings F-1…F-4, and the merge with `#19883` (unified daemon status polling and clipboard diagnostics export) closed seven remaining contract and fixture gaps:

- **Carried-reading age markers now actually fire on real monitor payloads (R5-1 / F-1).** Because `snapshot.sampledAtMs` advances only on complete samples, comparing `mount.sampledAtMs < snapshot.sampledAtMs` was unsatisfiable on a monotonic clock. `formatDiskDiagnosticsText` now computes `newestReading = Math.max(snapshot.sampledAtMs, ...mounts.map(m => m.sampledAtMs ?? 0))`, marks carried mounts where `mount.sampledAtMs < newestReading` (round-5 rule, superseded in round 6 by the attempt clock `tickAtMs`, which is the only comparison that can fire when every device was carried), and annotates the `Sampled at:` header when a tick is partial (`(last complete: ...)` or `(partial sample)`).
- **Retained inode alerts now carry their last measured inode figures and thresholds (R5-3).** When a previously inode-alerting device yields a valid byte reading without usable inode data — `hasInodes` requires `files` and `ffree` finite, `files >= 1_000` and `0 <= ffree <= files`, so a non-finite reading or `ffree > files` takes this branch too — the monitor carries forward the previously measured `freeInodes`/`totalInodes`/`freeInodeRatio` and inode thresholds alongside `state.inodes`, keeping daemon issues, sidebar strips, runtime rows, and diagnostics on inode wording instead of misreporting a half-empty disk as a byte shortage. Healthy (`ok`) mounts with unusable inode data continue to publish `null`.
- **Runtime overview row no longer claims "Healthy" on a partial cold-start `ok` snapshot (F-4).** `formatDiskRuntimeValue` now returns `Sampling…` whenever `level === 'ok'` and `sampledAtMs === 0 || mounts.length === 0`, removing the contradiction next to a retained critical issue row and Error badge while still rendering `Critical` / `Low` on partial alert snapshots.
- **Clipboard diagnostics export (`#19883`) honors the same unsampled and partial-sample rules.** `DaemonStatusDialog`'s `exportIssues` retains cached full-report `daemon_disk_*` and `system_overloaded` rows while the fresher summary has not completed this tick (round 5 used `enabled === true && sampledAtMs === 0`; rounds 6–7 replaced the removed `!showDiskSpaceCard` conjunct with a severity comparison and made the gate tick-aware), and `daemon-status-export.ts` renders partial cold-start mounts (`sampledAtMs === 0 && mounts.length > 0`) with `(partial sample)` instead of hiding them under `Level: not yet sampled` (rounds 11–12 replaced that bare qualifier with the classified state: a tick-stamped partial tick now also prints `sampled <iso>`, and only the untimed legacy shape keeps the bare `(partial sample)`).
- **Both prune loops (`lastDeviceByPath` and `lastMounts`) are independently observed and load-bearing (R6-2).** Removing `lastDeviceByPath` pruning alone resurrects a critical device when one path departs a shared device and later re-enters while failing `stat()` after its sibling departs; removing `lastMounts` pruning alone resurrects a stale mount when a new path resolves onto a departed device and fails `statfs()`.
- **Fixture fidelity and assertion cleanup (R5-2, R5-4, R5-5 / F-2, R4-7 / F-3).** Removed the shadowed local `topBadgeText` from `DaemonStatusDialog.test.tsx`, tightened the rate-limit rejects assertion to inspect the row's own value span (`'29'`, eliminating false matches against `http://localhost:4170`), replaced relabelled recovery fixtures in `DaemonStatusDialog.freshness.test.tsx` with a real 20 GiB post-recovery mount guarded by a `warnExitBytes <= freeBytes` assertion, added a disk-monitor clearing arm (its `enabled: false` payload was superseded in round 6 by the omitted-`diskSpace` shape the producer actually emits), and marked round 3's superseded `sampledAtMs` statement in both languages.

### Round-5 validation counts

- `disk-space-monitor.test.ts`: 26 tests (adds carried-inode figure/wording/non-carry assertions, tick-3 non-resurrection check, and independent `lastDeviceByPath` + `lastMounts` prune killers).
- `daemon-disk-copy.test.ts`: 5 tests (monitor-shaped two-mount incomplete tick for `[last real reading: ...]` and partial-sample headers, plus partial-sample `formatDiskRuntimeValue` arms).
- `DaemonStatusDialog.freshness.test.tsx`: 8 tests (real 20 GiB recovery fixtures + threshold invariant, a disk-monitor clearing arm — reshaped in round 6 — and `#19883` clipboard-export unsampled retention + partial-critical dedupe arm).
- `daemon-status-export.test.ts`: 12 tests (adds partial cold-start critical disk snapshot arm).
- `DaemonStatusDialog.test.tsx`: 128 tests (live shared `topBadgeText` import and row-scoped rate-limit sum assertion).
- Production mutation matrix: 13/13 guards killed with byte-exact file restoration (R5-1 `newestReading`, R5-2 single-tier rate limit, R5-3 `carryInodes`, R6-2 `lastDeviceByPath`-only / `lastMounts`-only / joint prune, F-4 partial `ok` runtime wording, the disk-monitor clearing arm, `#19883` export unsampled disk / unsampled load / partial dedupe / partial mount rendering, and partial-sample diagnostics header).

## Sixth Review Hardening: Carried Identity & Staleness (2026-12-12)

The sixth review round (on `8ca90d2d0c7`) reported seven Suggestions that share one root cause: a carried reading reused the previous tick's _identity_ and _freshness_ fields, and the dialog's suppression rule keyed only on level. Each was reproduced against the real producer before fixing:

- **A carried mount no longer names a departed path (R5-1).** `probePath` is what issue text and copied diagnostics print, so the fold now rebuilds it from the paths this tick still monitors. Reproduced: with `/data/old` and `/data/keep` on one device, `/data/old` leaving while `/data/keep`'s `statfs` fails published `Disk space critically low on /data/old` for an unmonitored path on every failing tick.
- **Role attribution no longer narrows on a carried tick (R5-1).** `rolesByPath` keeps a set per path instead of last-write-wins, so one path targeted under two roles (`--workspace /tmp`) reports both roles on sampled _and_ carried ticks. Reproduced: `['workspace','tmpdir']` collapsed to `['workspace']`.
- **Carried inode figures carry their own reading time (R5-2).** A new optional `inodesSampledAtMs` stays at the original inode reading when a tick re-reads bytes but carries inode counts, and both copied surfaces annotate it. The warning half of the carry is now witnessed too: narrowing `carryInodes` to `critical` reds the warning row.
- **A tick that carried every device is distinguishable from a fresh sample (R5-3).** A new optional `tickSampledAtMs` records the latest attempt even when every probe fails; the card's copied text and the toolbar export both print `no reading since … last attempt …` and mark carried rows against that clock (round 7 gave the rendered card and the Runtime row the same evidence). Reproduced: six hours after total probe failure the copied text was byte-identical to a fresh complete sample.
- **An incomplete alert-level tick cannot displace an unverified critical row (R5-4).** Suppression is now severity-aware: a complete sample re-derives every disk row, while an incomplete one only displaces cached rows it is at least as severe as. Reproduced: a partial `warning` reading used to drop a cached `daemon_disk_critical` and downgrade the badge from Error to Warning. The `isDiskIssueCode` and load `enabled === true` conjuncts now have dedicated arms.
- **Fixtures match what the producer emits (R5-5).** The stale full report paired with a `daemon_disk_low` row now carries a warning-level snapshot; the "no disk monitor" arm omits `runtime.diskSpace` entirely instead of inventing `enabled: false`; two monitor-suite comments were reworded to match their fixtures.
- **Formatter claims narrowed and pinned (R5-6).** The compact formatter covers the strip, card, Runtime row and card copy — not the toolbar export, which deliberately prints IEC binary units. A cross-surface arm pins that divergence, and reverting the export to compact units reds it.
- **Documented evidence made consistent (R5-7).** The round-3 mutation note is scoped to its own fixture, the status line covers rounds 2–6, the inode-carry predicate is stated as `hasInodes` actually applies it, the round-4 deferral claim is removed, and the Chinese mechanism clause is restored.
- **Deferred probe closed.** The injected-bridge arm no longer claims the admission load check executes (an injected bridge bypasses total admission); a new arm captures the predicate `createServeApp` installs on the internally-created bridge and runs it under the same critical disk snapshot.

### Round-6 validation counts

- `disk-space-monitor.test.ts`: 30 tests (adds carried `probePath` rename, multi-role retention, inode stamp at warning and critical, and the attempt clock on a fully failing tick).
- `daemon-disk-copy.test.ts`: 7 tests (adds the all-carried header/row marker and the carried-inode marker).
- `daemon-status-export.test.ts`: 14 tests (adds carried/stalled annotations and the IEC-vs-compact cross-surface pin).
- `DaemonStatusDialog.freshness.test.tsx`: 11 tests (adds incomplete-warning retention, non-disk dedupe, and the disabled-load export drop).
- `server-default-bridge-wiring.test.ts`: 22 tests (adds the real admission-predicate arm).
- CLI totals 132 tests across 5 files; Web Shell 236 tests across 10 files; SDK public-surface 35 tests. Full workspace build, full monorepo typecheck, Prettier, ESLint, oxlint and the TS file-size ratchet all pass; the diff-scoped test-size gate reports no RED.
- Production mutation matrix: 15/15 guards killed with byte-exact restoration (carried `probePath`, role accumulation, inode stamp, `carryInodes` warning half, attempt-clock publication, card header/row/inode markers, export carried/stalled/inode markers, export IEC units, severity-aware retention, `isDiskIssueCode` conjunct, export retention severity, load `enabled` conjunct).

## Seventh Review Hardening: One Freshness Rule Across Every Surface (2026-12-13)

The seventh review round (on `280e1fd29a9`) posted ten suggestions plus two sandboxed-verification findings. They share one shape: round 6 added the attempt clock and the severity rule, but only some consumers read them, and the two builders of `probePath` still disagreed. Each was reproduced before fixing.

- **The carried and sampled ticks name the same path (R1-1).** `resolveStatTarget` ascends past a missing leaf, so the sampled tick publishes the resolved parent while round 6's carried fold published the raw target — the alert name flipped every poll and could name a path that does not exist. A new `probePathByPath` memory records the path `stat()` succeeded on, and the fold names that same resolved probe.
- **A still-monitored sibling keeps its attribution on a fresh mount too (verify F1).** When one target's `stat()` fails but its remembered device is read through a sibling, the fresh mount used to drop that path and its role. Unresolved-but-remembered targets are now folded into their device's group, so both builders agree.
- **The rendered surfaces read the attempt clock (R1-2).** `formatDiskRuntimeValue` returns a stalled value instead of `Healthy` when the attempt clock is ahead of every reading, and `DiskSpaceDiagnosticsCard` renders the same `Sampled at:` line and a per-row last-reading marker that its copied text already had. Alert levels still win over the stall wording.
- **Header branches keep the evidence they were added for (R1-3).** A monitor broken since boot now prints `pending (last attempt …)` instead of a bare `pending`, and a host that never completed a sample keeps its `partial sample` qualifier when it stalls, so it no longer reads like one that completed and later went stale. Both copied surfaces mirror this.
- **One paste cannot contradict itself (R1-4).** When the export retains a cached critical row, the fresher summary's weaker disk row for the same filesystem is dropped, matching what the on-screen list already does behind the card.
- **"Complete" means this tick (R1-8).** `sampledAtMs` is a lifetime sentinel, so from the second tick onward the round-6 gate read as permanently complete and the severity rule never decided. All three gates now compare the attempt clock with the complete-sample stamp, with an older-daemon fallback.
- **Superseded statements scoped in both languages (R1-5).** The round-5 `< newestReading` predicate, the removed `!showDiskSpaceCard` conjunct and the "card prints" claim are marked with the round that replaced them.
- **Coverage gaps closed (R1-6, R1-7, verify F2).** The export's `(last complete …)` branch, the equality side of the severity boundary, and the export's own retention clause now have arms that red when the guard is removed.
- **Test files split instead of grown (R1-9).** The carried-reading arms moved to `disk-space-monitor.carried.test.ts`, the export freshness arms to `daemon-status-export.freshness.test.ts`, and the disk-admission arms to `server-default-bridge-wiring.disk-admission.test.ts` (with `makeBridge` extracted to a shared test helper), clearing the repository's large-test-file advisory.
- **A comment now describes its fixture (R1-10).** The incomplete-warning arm pins "a fresher, less-severe reading of the same mount cannot displace the cached critical row", not mount-ordering independence.

### Round-7 validation counts

- CLI: 135 tests across 7 files (`disk-space-monitor` 26, `disk-space-monitor.carried` 6, `daemon-status` 72, `run-qwen-serve.bootstrap-disk-status` 3, `daemon-status-metrics-query` 5, `server-default-bridge-wiring` 21, `server-default-bridge-wiring.disk-admission` 2).
- Web Shell: 383 tests across 13 files. (Round 7 claimed the i18n suite covered the three new copy keys; it does not — `i18n.test.ts` covers the `Messages` catalog. Round 8 added that pin to `daemon-disk-copy.test.ts`.)
- SDK public-surface fence: 35 tests.
- Full workspace build and full monorepo typecheck pass; Prettier, ESLint, oxlint and the TS file-size ratchet pass; the diff-scoped test-size gate reports no RED and no YELLOW.
- Production mutation matrix: 15/15 guards killed with byte-exact restoration (resolved-probe lookup, fresh sibling fold, runtime stall branch, pending attempt clock, the stalled-partial qualifier, card freshness line and per-row marker, export pending/stalled-partial/last-complete branches, severity equality, complete-this-tick, export summary dedupe, export retention severity, and the tick-aware unsampled gate). Two rows initially survived or missed their anchor and were closed by adding the missing card arm and re-pointing the driver at the split files.
- Independent real environment: 20/20 checks passed on the rebuilt artifacts — real byte exhaustion, real OS inode exhaustion, both recoveries, session creation HTTP 200 under critical pressure, a real `ELOOP` probe failure, and the rendered card exposing `data-disk-freshness` plus a carried-row marker in real Chromium.

## Eighth Round: RTL Timestamp Isolation and Two Description Corrections (2026-12-13)

The eighth sandboxed verification (on `d99a78435c4`, a mechanical merge of `main`) reported one PR-attributed finding and two corrections to this PR's own descriptions.

- **The Arabic card-freshness line split its reading timestamp.** `freshnessLine` interpolated `state.at` bare in five of its six states, while every other timestamp this file emits is wrapped in U+2066/U+2069 for Arabic. The shell lays the dialog out with `dir="rtl"` for that locale, so the bidi algorithm re-laid the bare stamp out and put the date half to the right of the time half. `FreshnessLabels` now carries an `at` projection (identity for the four LTR locales, `ltr` for Arabic) and all five interpolations route through it.
- **The missing multilingual pin was the reason it escaped.** Round 7's counts claimed the i18n suite covered the three new copy keys; it does not. A new arm in `daemon-disk-copy.test.ts` walks all five languages over `runtimeStalled`, `mountLastReading` and every freshness state of `cardFreshness`, asserting that every ISO stamp in Arabic output is isolate-wrapped, that LTR output carries no isolate characters, and that the three keys are actually localized. Reverting the Arabic projection to identity reds it.
- **Correction: the inherited-red disclosure no longer reproduces.** Run the way CI runs it (`npx vitest run --config ./scripts/tests/vitest.config.ts scripts/tests/hosted-process-ci.test.js`), `hosted-process-ci` passes 103/103 at this head. The earlier local failure came from invoking that suite with the wrong config path, and the merge has since moved the file it asserts on. The PR description is corrected accordingly.
- **CI attribution: the Managed Agent gate red is an upstream flake, already fixed.** `EventTransportBrokerGate.thePostCommitPathDoesNotRegress` failed on this branch and on many unrelated branches in the same window; this PR touches zero Java files. Upstream #20255 (`a5b2faf1a35a`, "isolate journal traffic and cap OS preemption stalls in post-commit gate") is the deflake fix and is included by this round's merge of `main`.

- **The card now marks carried inode figures too (R2-2).** Its per-row marker only compared byte stamps, so a tick that re-read bytes while carrying inode counts showed hour-old inode numbers under a fresh header while the same card's Copy text annotated them. A separate `data-disk-mount-inodes-stale` line uses the copies' own predicate.
- **The issue message carries the inode reading time (R2-3).** `buildDiskSpaceIssue` is what the SDK, polling scripts and the dialog's issue list read; it now appends `inodes last read <iso>` on a carry-inodes tick, so the stamp has a consumer outside the two copied-text producers.
- **The Runtime row classifies before the unsampled return and qualifies a carried minimum (R2-4).** A stalled-partial host no longer reads `Sampling…`, and when the lowest filesystem's reading was carried inside an otherwise fresh tick the row names that reading's age instead of printing it as the live minimum.
- **The carried probe name no longer flips between siblings (R2-5).** The fold prefers the probe the previous mount used while a monitored path still resolves to it, instead of the first surviving probe.
- **The tick-aware clearing rule is pinned and widened (R2-6, R2-10).** A new arm reds when the sentinel test reverts to the lifetime form; and because the aggregate sentinel also requires every _target_ to resolve, a permanently unresolvable target used to strand a cached alert forever — a tick that freshly stamped every mount now counts as re-verification, while a carried mount still does not.
- **The all-language sweep reaches the new copy (R2-7).** The hand-picked string list now includes `runtimeStalled`, `mountLastReading`, `mountInodesLastReading` and every `cardFreshness` state, so an untranslated or Simplified-glyph entry reds it.
- **The shared fixture guard uses the producer's entry thresholds (R2-8).** `ok` is returned once a never-warned mount clears `warnEnter`, so demanding `warnExit` rejected real readings; an inode-bearing healthy mount makes the guard's inode half reachable.
- **The English stall clause names its referent (R2-11).** `no reading since` was a bare fragment while the export printed the time; all five locales now render a self-contained clause.
- **Both status lines cover rounds 2–8 (R2-9).**

### Round-8 validation counts

- CLI: 137 tests across 7 files; Web Shell: 392 tests across 13 files; SDK public-surface: 35 tests.
- Production mutation matrix: 12/12 guards killed with byte-exact restoration (Arabic isolation, card inode marker, issue inode age, runtime stall-before-return, runtime carried minimum, carried probe stability, the tick-aware sentinel, the tick-fresh disjunct, the stall clause referent, the fixture entry threshold, plus two reverse checks proving the language sweep really reaches `ru.runtimeStalled` and `zh-TW.mountLastReading`).
- Independent real environment: 23/23 checks passed, now including a real-Chromium measurement of the rendered freshness line in both `en-US` and `ar`. Arabic reports `direction: rtl` with the reading stamp contiguous (`date.right === time.left === 1035`), where the shipped-before-fix line split it.
- Build note: `npm run build` for `packages/cli` is red at this head on `src/serve/routes/session.ts` (`Cannot find name 'errorMessage'`). That file is byte-identical to `origin/main` and untouched by this PR; the value is exported from `../server/error-response.js` but not imported. The web-shell build and the three affected packages' tests are green, and the daemon used for the real-environment run was built from this PR's producer code (the rig asserts `probePathByPath` and `tickSampledAtMs` are present in the binary).

## Ninth Round: The Issue Message Names a Fully Carried Reading (2026-12-13)

This round merged `main` again — which brought #20290, the upstream fix for the missing error-text import — and re-ran an undirected plus adversarial audit over the whole diff. One new defect was found and fixed; three other candidates were investigated and rejected with measurements rather than reasoning.

- **A fully carried alert was byte-identical to a live one in the issue message.** `buildDiskSpaceIssue` appended an age only when the inode figures were older than the byte figures. When a tick carried the _whole_ mount both stamps moved together, the differential stayed silent, and the message was identical to a live alert — although the comment above it declares that clients reading only this message must see the same age the copied diagnostics print. Measured against the real producer: a live critical and a six-hour-carried critical produced the same string. The message now appends `last real reading <iso>` whenever the primary mount's reading predates the latest attempt, in the same wording the card and the export use. The two clauses compose rather than shadow each other: a carried mount whose inodes are older than its own byte reading names both ages.
- **Rejected: an epoch-zero "last reading" in the Runtime row.** Moving the stall classification above the unsampled return looked able to print `Stale (last reading 1970-01-01…)` for a monitor broken since boot. Measured against the real classifier it cannot reach that branch: an earlier `sampledAtMs === 0 && mounts.length === 0` return shadows the shape, and the row reads `Sampling…`.
- **Rejected: a partial sample reading `Sampling…` indefinitely.** A permanently unresolvable target keeps the sentinel at 0, so the Runtime row stays on `Sampling…` while the card shows a real partial reading. An existing arm deliberately pins this ("must stay on Sampling… rather than claiming Healthy beside a retained critical issue"); the card and the copied text still carry the reading and its timestamp, so no information is lost.
- **Rejected: an on-screen/export dedupe asymmetry.** The export drops the summary's disk row when a cached row is retained, while the on-screen list drops it behind the card. They differ only when the live level is `ok` and the same report still carries a disk row; the producer derives both from one snapshot, so that shape is not emittable.
- **The inherited build break is gone.** `packages/cli/src/serve/routes/session.ts` now imports the error-text helper (#20290), so the full build and typecheck pass at this head with no temporary patch of any kind. The round-8 build note above describes that earlier head and is kept as history.

### Round-9 validation counts

- CLI: 138 tests across 7 files; Web Shell: 583 tests across 15 files; SDK public-surface: 35 tests; TS line-count ratchet: 9 tests.
- Full `npm run build` and full `npm run typecheck` green with no source patch; Prettier, ESLint and oxlint clean on every changed file.
- Production mutation matrix: 3/3 killed with byte-exact restoration — dropping the carried-age clause, a reverse control that makes it fire on a live tick too (`<` → `<=`), and shadowing the inode clause with the carried one (which also reds the round-8 inode-age arm).
- Real Chromium on the bundled production component: 6/6 checks passed. The carried snapshot renders `data-disk-freshness="stalled"`, both the byte and inode age markers render, and the reading stamp stays contiguous in both locales (`ar`: `direction: rtl`, `date.right === time.left === 568`; `en`: `ltr`, `166`). This also confirms the merged upstream sidebar/i18n work did not disturb the disk card.
- Independent real environment: 12/12 checks passed against the rebuilt daemon in a private user and mount namespace over three real tmpfs devices. Real byte exhaustion drove the workspace device to 9 MB free and raised critical; `POST /session` returned HTTP 200 under that pressure; replacing the monitored path with a self-referential symlink produced a genuine `ELOOP` probe failure that carried the whole mount, and the issue message then named `last real reading <the previous reading's ISO>` while differing from the live message; both recoveries returned to `ok`; and real OS inode exhaustion reached `ffree=0` with bytes still healthy. A negative control confirms the broken workspace's session rejection is `ELOOP` path validation rather than disk admission, so the non-blocking claim is carried by the byte-exhaustion arm alone.

## Tenth Round: The Approver's Three Notes and the Inherited E2E Red (2026-12-13)

The expert review that approved this PR left three non-blocking notes. All three are addressed here, and `main` was merged again (zero file overlap; the PR's net delta is unchanged).

- **The inode half of the tick-fresh conjunct had no test (R3-1).** Replacing it with `true` left every dialog suite green. The reachable producer shape is `carryInodes`: bytes re-read this tick, inode figures retained with an older stamp, and an unresolved sibling freezing the aggregate sentinel — so only that conjunct stands between a bytes-only re-read and clearing a cached inode-critical row. Two arbitration arms now pin it in both directions: the carried-inode tick keeps the cached critical row and the Error badge, and moving the inode stamp onto the tick clears them.
- **The two paste surfaces spelled the same age differently (R3-2).** The export printed `[inodes last read X]` while the card's copied text printed `[inodes last read: X]`. Both clauses now come from one shared helper in the copy module, so the wording and the predicates live in one place; the spelling is the one the export and the cli-side issue message already used. A cross-surface arm extracts the bracketed clauses from both renderings of one snapshot and requires them to be equal.
- **An untimed legacy cold-start tick read `pending` on the card but `partial sample` in the export (R3-3).** Mounts carrying figures mean a sample did happen, so the classifier now returns an untimed `partial` for that shape and both surfaces agree by construction. The all-language sweep covers the new state.

### Round-10 validation counts

- CLI: 138 tests across 7 files; Web Shell: 588 tests across 15 files (the merge of `main` brought one more upstream case into these files); SDK public-surface: 35 tests; TS line-count ratchet: 9 tests.
- Full `npm run build` and full `npm run typecheck` green after the merge; Prettier, ESLint and oxlint clean on every changed file.
- Production mutation matrix: 3/3 killed with byte-exact restoration — the inode conjunct replaced by `true`, the export hand-writing the colon spelling again, and dropping the untimed-partial classification.
- Independent real environment re-run on the rebuilt daemon: 12/12 checks passed (real byte exhaustion to 9 MB free, session admission HTTP 200 under that critical pressure, a genuine `ELOOP` probe failure carrying the whole alerting mount and making the issue message name its reading age, both recoveries, and real OS inode exhaustion to `ffree=0`).
- Real Chromium on the bundled production components: 7/7 checks passed, now including a cross-surface check that renders one snapshot through both the card's copied text and the toolbar export and requires the bracketed reading-age clauses to be identical — witnessing the unified spelling in the shipped code, not only in unit fixtures.

### CI attribution at this head

- **`web-shell E2E Smoke` is an inherited red, not a regression.** Its four failures are all in one spec about transcript/composer alignment and timeline centering, and the assertion fails with a strict-mode violation: the navigation rail's `action` prop is a fragment of two titled buttons ("Conversation outline" and "Search this conversation"), so `:scope > button[title]` matches two. Three pieces of evidence: the spec, the navigation component, the viewport that passes the fragment, the app shell and its stylesheet are all byte-identical between this PR's base and head; a local two-arm run of that spec reproduces the identical strict-mode violation both at head and with every file this PR touches reverted to the base commit, where the base arm fails the same four tests CI fails; and nothing in this PR's diff is in that render path. The first local attempt was discarded rather than counted: both arms failed to launch the browser for a missing shared library, which is an environment failure and not a reproduction.
- **The Java lane's failures are infrastructure, tracked upstream.** Two different signatures appeared on different runs: `Hosted failover E2E` reporting that the Spring server never became ready although its own log shows it started and bound its port (alongside Maven checksum-validation failures), and `HostedProcessCrashIT.harnessIngestResumesPublicSseAfterAdmittingJavaDiesAndAckIsLostOnMySql` expecting `["RESTART_", "OK"]` but receiving only `["RESTART_"]`. The second is tracked by issue #20213, which was opened from a **main** CI run, and the failing test file's blob is byte-identical between this PR's base and head. This PR changes no Java or managed-agent file, and the whole module has an empty diff.
- **Three rows a watcher may count as red are cancelled, not failed.** `PR lifecycle review / publish-review`, `PR lifecycle review / review-pr` and `pr-self-report-label / label` were superseded by newer runs in the same concurrency group. Only `check-runs` filtered by conclusion distinguishes them from real failures.

## Eleventh Round: The Export Keeps a Reading Time It Already Has (2026-12-13)

A fresh critical-only re-review at this head **approved** the increment with no merge-blocking defect, and independently reached the same conclusion about the E2E smoke red, naming the open issue that tracks that spec. The latest sandboxed verification also passed and recorded three non-blocking observations. One of them is a real information loss on a shape a current daemon produces, and is fixed here; the other two are disclosed below rather than expanded into new surface.

- **Fixed: the export dropped a known reading time for a timed first partial tick.** When no complete sample has landed yet the aggregate sentinel is 0, but a mount stamped on the current tick carries a reading time the client holds. The card printed `Sampled at: <iso> (partial sample)` while the export's `sampledAtMs === 0` fallback ran before the classifier's timestamp and printed a bare `(partial sample)`. The suffix now derives from the classified state and keeps the timestamp when there is one, so the untimed legacy shape keeps the bare qualifier and the timed shape no longer loses evidence.
- **Disclosed: the Runtime row reads `Sampling…` for every partial sample at level `ok`, not only the legacy one.** `formatDiskRuntimeValue` returns `runtimeSampling` whenever `sampledAtMs === 0 || mounts.length === 0`, after the critical/warning and stalled branches, so the divergence covers both the tick-stamped partial tick a current daemon produces and the untimed shape an older daemon produces. Measured: for the timed shape the card reads `Sampled at: <iso> (partial sample)` and the export `(partial sample; sampled <iso>)`, while the Runtime row reads `Sampling…` for both shapes. This is the third disk surface, it was already divergent before this PR, and it prints no timestamp and no stale figure. An existing arm deliberately pins that a partial cold-start sample must not claim `Healthy` beside a retained critical issue, so the critical/warning branches must keep winning; aligning the row needs a new copy key in five languages plus a qualifier that does not claim health, and is left as a known boundary rather than expanded here.
- **Disclosed: a `reason: 'both'` issue message names no inode age, and the `(+N more)` collapse names no secondary mount's age.** Both are completeness gaps rather than misstatements — the `both` message prints byte figures only, so it never presents a stale inode figure as fresh.

### Round-11 validation counts

- Measured at `fda251fef2b9`, the pre-cherry-pick base of this change: CLI 138 tests across 7 files; Web Shell 589 tests; SDK public-surface 35 tests. Full `npm run build` and full `npm run typecheck` green. The Web Shell figure is the 15-file daemon-status/overload selection, not the package total: the eleven `client/components/dialogs` suites `daemon-disk-copy`, `DaemonStatusDialog.freshness`, `DaemonStatusDialog.freshness.export`, `daemon-status-export.freshness`, `daemon-status-export`, `daemon-status-format`, `DaemonStatusDialog`, `DaemonStatusDialog.toolbar`, `DaemonStatusDialog.metrics-sync`, `daemon-status-contracts`, `daemon-overload-copy`, plus `client/components/sidebar/WebShellSidebar.overload-strip`, `client/i18n`, `client/AppPresentation` and `client/daemon/workspace/hooks/useDaemonOverloadPause`. Round 12 re-measures the same selection at the cherry-picked head.
- The production mutation that drops the timestamp again is killed by the new arm, with byte-exact restoration.
- Independent real environment re-run: 12/12 checks passed. Real Chromium on the bundled production components: 7/7, including the cross-surface clause comparison.
- Prettier, ESLint and oxlint clean on every changed file.

## Twelfth Round: The Same Evidence Rule for a Re-read After a Complete Sample (2026-12-14)

The first review of the cherry-picked branch found that the branch immediately below the one round 11 fixed still dropped the newest reading time, and that two cross-references in the round-11 record no longer matched the shipped code. All three are addressed here.

- **Fixed: `partialAfterComplete` dropped the newest reading time.** When a complete sample landed at T1 and a later tick re-read one mount at T2 while the aggregate sentinel stayed at T1, the classifier returns `partialAfterComplete { at: T2, lastComplete: T1 }`. The card printed `Sampled at: <T2> (last complete: <T1>)`, but the export printed only `(last complete <T1>)`, and the re-read mount's own row carried no age clause because its stamp equals the tick — so T2 appeared on no export line at all. Measured before the fix: header `Level: warning | mounts=2 (last complete 2026-12-10T09:59:59.000Z)` with the re-read row `- /tmp [ok]: free=2.00 GiB / 100.00 GiB`. The suffix now reads `(sampled <T2>; last complete <T1>)`, taking both values from the classified state exactly as the card does. The arm that pinned the old header now pins the new one and additionally asserts the newest reading appears.
- **Corrected: the Runtime-row disclosure was scoped too narrowly.** It named only the untimed legacy shape and called alignment a legacy-only gain, while `formatDiskRuntimeValue` returns `Sampling…` for every partial sample at level `ok` — including the tick-stamped current-daemon tick. The disclosure now states the real predicate and the measured outputs for both shapes, so it no longer contradicts the round-5 rule recorded earlier in this file.
- **Corrected: the round-5 export rule is marked superseded, and the round-11 counts are labelled with the head and the selection behind them.** The round-11 figure was measured on the pre-cherry-pick base; round 12 re-measures the same named 15-file selection at the cherry-picked head, so the design record and the PR description can be reconciled instead of quoting two unlabelled numbers.

### Round-12 validation counts

- Measured at the cherry-picked head with the round-11 selection named above: Web Shell 591 tests across those 15 files; CLI 138 tests across 7 files; SDK public-surface 35 tests; the four export/copy suites directly touched by this change — `daemon-disk-copy`, `daemon-status-export`, `daemon-status-export.freshness`, `DaemonStatusDialog.freshness.export` — pass 37 tests (substituting `daemon-status-format` for one of them gives 38, so the selection is named rather than described).
- Full `npm run build` and full `npm run typecheck` green; Prettier, ESLint and oxlint clean on every changed file.
- Two production mutations killed with byte-exact restoration: dropping the new `partialAfterComplete` clause, and a reverse control dropping the round-11 `partial` clause — each branch is pinned by its own arm.
- Independent real environment re-run on the rebuilt daemon: 12/12 checks passed. Real Chromium on the bundled production components: 8/8, now including a check that a re-read after a complete sample keeps its reading time on both the card and the export while the re-read row itself carries no age clause.

## Thirteenth Round: The Export's Freshness Rendering Becomes Exhaustive (2026-12-14)

`main` was merged into this branch, bringing #20394, which closes the #20220 cache-build follow-ups — the inherited `TS5055` break that reddened this PR's build lane is gone, and the merge left all four of this PR's files byte-identical. The second review round then raised one structural suggestion, addressed here.

- **Fixed structurally: the export's freshness suffix is now exhaustive over the state union.** The suffix was a ternary chain ending in `: ''`, so a `DiskFreshnessState` kind it did not name compiled clean and exported `Level: … | mounts=N` with no freshness qualifier at all — silently. The card's `freshnessLine` switches over the same union with no `default`, so a new kind was already a compile error there but not here. That asymmetry is why this chain had to be patched by hand in rounds 5–7, 11 and 12. The chain is now a `diskFreshnessSuffix` helper with an exhaustive `switch` and no `default`, keeping `complete` and `pending` as explicit no-suffix arms.
- **Acceptance check, run as a compiler oracle rather than by reading.** Intact tree: `tsc -p packages/web-shell/tsconfig.json --noEmit` clean, zero `TS2366`. Adding a seventh kind to the union: **two** `TS2366` diagnostics, one at the card's `freshnessLine` and one at the new `diskFreshnessSuffix` — before this change only the card site errored. Restoring the union to six kinds typechecks clean again, and both files were restored byte-exact. The four export/copy suites still pass 37 tests, so the refactor is behaviour-preserving.
- **Disclosed: a `complete` snapshot still prints no reading time in the export** while the card prints one. This is pre-existing and identical at base. The bound is conditional, not universal: it holds only for payloads that carry `tickSampledAtMs`, where `complete` means the attempt clock did not pass the newest reading and the monitor samples every 30 s, so the reading is at most one interval older than the export's own `Generated at:` line. A payload that **omits** the attempt clock makes `tickAtMs` fall back to the newest reading, so `stalled` is false however old the reading and the state stays `complete`. Measured: a 347-day-old reading with no attempt clock classifies `complete` and exports `Level: ok | mounts=1` with no reading time anywhere. The review's own suggested shape keeps `complete` an explicit no-suffix arm, and an existing pin asserts that bare header, so it is left as a known boundary rather than closed here.
- **Disclosed: one equivalence-class mutant survives, on two shapes the producer cannot emit.** Replacing `state.at` with the attempt clock's ISO string in the `partial` arm changes only a snapshot with an explicit `tickSampledAtMs: 0` and one whose mount stamp is later than the attempt clock. The monitor takes the attempt clock at the start of a tick and stamps every mount with that same value, so on every production shape the two are equal; older daemons omit the field rather than sending 0. Pinning it would mean asserting a contradictory fixture, so it is recorded as a coverage gap rather than closed with a synthetic arm.
- **Corrected: the round-12 "four export/copy suites" label is now named.** Substituting `daemon-status-format` for one of the four gives 38 rather than 37, so the record names the selection instead of describing it.

### Round-13 validation counts

- The four named export/copy suites pass 37 tests after the refactor; the compiler oracle above is the acceptance evidence for exhaustiveness.
- Full `npm run build` and full `npm run typecheck` green at the merged head; Prettier, ESLint and oxlint clean on every changed file.
- The named 15-file filter list selects **16** files at this head and passes **598** tests: vitest positional filters are substring matches, so `client/i18n.test.ts` also selects `client/components/overview/overview-i18n.test.ts` (3 tests). The 15 intended files account for 595. CLI 138 tests across 7 files; SDK public-surface 35 tests.
- Independent real environment re-run on the rebuilt daemon: 12/12 checks passed. Real Chromium on the bundled production components: 8/8.

## Fourteenth Round: One Authority for the Classification, One Source for the Wording (2026-12-14)

The next review round raised two structural suggestions about the helper the previous round introduced, plus two deferred items. All four are addressed here.

- **Fixed: the export now renders from the classifier's instants and the shared phrases.** `diskFreshnessSuffix` re-derived `new Date(newestReading|tickAtMs).toISOString()` even though `state.at` / `state.attempt` already carry those instants, and re-composed wording that already exists in the card's label table. The drift was visible: the export printed `last complete <iso>` while the shared label prints `last complete: <iso>`, each pinned in a separate suite. The helper now takes `state` alone and sources every phrase from `ENGLISH_FRESHNESS_LABELS`, which is exported for that purpose; only ordering and punctuation stay in the export. The one deliberate spelling change is `last complete:` gaining the colon, and its pin moved with it. Witness: changing the shared `lastComplete` phrase reds **both** surfaces' suites, which is what a single source means.
- **Fixed: the `pending` decision has one authority.** The export intercepted `sampledAtMs === 0 && mounts.length === 0` into `Level: not yet sampled` before calling the helper — exactly the classifier's own `pending` predicate — so the decision lived in two places and the helper's `pending` arm was unreachable, outside the exhaustiveness guarantee. The branch is now gated on `getDiskFreshness(...).state.kind === 'pending'` and composes its text from `state.attempt`, keeping the pinned wording. The helper's `pending` arm documents that this caller intercepts it. Witness: shifting the classifier's pending attempt instant by one second reds the export's pending pin, proving the export follows the classifier instead of keeping its own copy.
- **Fixed (deferred item): the `stalledPartial` arm's two instants are now pinned.** The arm only asserted the `(partial sample; no reading since` prefix, so swapping the reading and attempt interpolations shipped green across all four suites. The pin now names both distinct instants, and that swap is killed.
- **Corrected (deferred item): the `complete` age bound is conditional, not universal.** The previous round's disclosure claimed the reading is at most one sampling interval old. That holds only for payloads carrying `tickSampledAtMs`; a payload omitting it falls back to the newest reading, so `stalled` is false however old the reading. Measured with a 347-day-old reading and no attempt clock: state `complete`, export `Level: ok | mounts=1`, no reading time anywhere. The disclosure now states the condition and the measurement.

### Round-14 validation counts

- The four named export/copy suites pass 37 tests after the change.
- Three production mutations killed with byte-exact restoration: swapping the `stalledPartial` instants; changing the shared `lastComplete` phrase (reds both surfaces, proving one source); shifting the classifier's pending attempt instant (reds the export's pending pin, proving one authority).
- Full `npm run build` and full `npm run typecheck` green with zero TS errors; Prettier, ESLint and oxlint clean on every changed file. The named 15-path filter list selects 16 files and passes 598 tests; CLI 138 across 7 files; SDK public-surface 35.
- Independent real environment re-run on the rebuilt daemon: 12/12 checks passed. Real Chromium on the bundled production components: 8/8.
- One suite run was discarded rather than counted: it ran while the full build was rewriting `packages/core/dist`, so six files failed to resolve `@qwen-code/qwen-code-core/utils/input-history.js`. Re-running after the build finished passes all 16 files.

## Fifteenth Round: The Last Hand-Copied Shared Phrase (2026-12-14)

The approving review landed one P2 a minute before #20405 merged, so it entered `main` with the rest of the change. Verified still standing on the current `main` tip: the export's `not yet sampled` line hand-composed `last attempt ${state.attempt}` while the same file's `stalled` / `stalledPartial` arms source `ENGLISH_FRESHNESS_LABELS.lastAttempt` and the card's pending arm sources the active locale's `lastAttempt` — that same table in English. Byte-identical output today, but a future edit to the shared phrase would update the other English sites and silently leave this one behind — the exact drift class round 14 closed.

- **Fixed: that line now sources the shared phrase too.** Sweeping `packages/**` for the table's phrases leaves no other disk-freshness site hand-copying one; the load-admission section's own `Sampled at:` line is a separate pre-existing domain that does not read this table. Two export-only literals deliberately stay literal: `not yet sampled`, because the card spells that state `pending` by design, and `sampled <iso>` in the `partial` / `partialAfterComplete` arms, because the card prints that same evidence as its `Sampled at:` head — neither has a shared counterpart to source.
- **Witness, measured on two arms rather than inferred.** Mutating the shared `lastAttempt` phrase reds the same **four tests** in `daemon-status-export.freshness` and `daemon-disk-copy` on both arms; what differs is _which assertion_ fails. At this head the pending test fails on its export assertion, receiving `Level: not yet sampled (LASTATTEMPT ...)`. With the export reverted to its pre-fix version under the same mutation, that test instead fails on its `stalledPartial` assertion while the pending export assertion passes — so before the fix nothing caught the export's own copy. Both files restored byte-exact, and the four named suites were green again afterwards (37 at that point, before the wiring pin below was added).
- **Corrected the status line's provenance (review R1-1).** It credited rounds 11–14 to #19927/#20175, but `git show <squash> -- <this file>` shows those four headings were added by `31ecc11ae6be` (#20405); rounds 1–5 came with `c99523fa3a` (#19927) and rounds 6–10 with `da6c8287cb` (#20175). Its round-15 clause also said the finding "landed after that merge" while the body above records it as raised a minute before. Both languages now say raised before that merge, fixed in this follow-up. A later review pass caught that the first correction still started at round 2, leaving the unnumbered `Post-merge Review Hardening` section — round 1, added by `c99523fa3a` — without an origin; the map now starts at 1.
- **Added the CI guard the wiring lacked (verification S1), then widened it twice (reviews R2-1 and R3-1/R3-2).** An independent sandboxed verification observed that reverting the one production line left the four named suites at 37/37 and the whole `dialogs` directory green: the output is identical either way, so no existing assertion could see a re-inline. `reads every shared freshness phrase in the export from the table, not a local literal` temporarily replaces **all four** phrases the export reads — `lastAttempt`, `noReadingSince`, `partial`, `lastComplete` — renders six snapshots inside that one mutation window (pending, stalled, stalled-partial, timed partial, bare partial, partial-after-complete), asserts each rendered line carries the replacement, and restores all four in `finally`. The first version covered only the pending arm; the next review pass measured that the two sibling `lastAttempt` arms were still unguarded, and the one after that measured the same for the other three phrases. The render input is typed as `DaemonDiskSpaceSnapshot` and the mount comes from the typed shared `healthyMount` fixture rather than a hand-written literal; `tsconfig.type-tests.json` compiles this test alongside the existing type-drift guard, so a renamed or newly required snapshot field fails `npm run typecheck` here too. Re-inlining **any of the nine table reads** in the export reds exactly that one test while the other 37 stay green.
- The four named export/copy suites pass 38 tests — the 37 existing ones unchanged plus the wiring pin above — so the production fix itself is output-preserving. Full `npm run build` and full `npm run typecheck` green with zero TS errors; Prettier and oxlint clean, and ESLint exits 0 (this repo delegates `no-any` / `no-require` to oxlint, so ESLint alone is not evidence for those rules). The named 15-path filter list selects 17 files and passes 613 tests at this head (`main`'s new event-inbox i18n suite now also matches the `client/i18n.test.ts` substring filter). CLI 138 across 7 files and SDK public-surface 35 were measured at `39a6ec26f199`, where `daemon-status-export.ts` has the same bytes as at this head.
- Independent real environment re-run on the rebuilt daemon: 12/12 checks passed. Real Chromium on the bundled production components: 8/8.

## Open Questions

- None. All threshold, non-blocking, monitoring-scope, and mobile-badge policy choices are finalized.

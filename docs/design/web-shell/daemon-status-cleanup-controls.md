# Web Shell Daemon Status: Cleanup Controls and Log Freshness

[English](daemon-status-cleanup-controls.md) | [简体中文](daemon-status-cleanup-controls.zh-CN.md)

Status: implemented (S1 of the Daemon Status cleanup and freshness follow-ups).

## Problem

The daemon already exposes an automatic cleanup controller and manual cleanup routes (`GET /daemon/cleanup`, `POST /daemon/cleanup`), and `GET /daemon/status` carries `runtime.cleanup`, but the Web Shell could not surface or drive either:

1. **No cleanup visibility or controls.** Operators could see disk-space alerts but not whether automatic cleanup was enabled, running, how often it ran, or what the last pass removed. They also had no way to preview or execute a targeted cleanup pass from the status surface.
2. **Cached `detail=full` masked fresher log health.** The Diagnostics tab passed `(fullReport ?? report).daemon` into the logging card. Once opened, a cached full report could keep showing `logHealth: 'ok'` while the 5 s summary poller had already observed `degraded`, `logMode`, or startup timings.
3. **Missing locale coverage.** `daemon.transport.sseAdmission` was translated in `zh-CN` and `ru` only; `zh-TW` and `ar` silently fell back to English.

## Goals

- Add SDK types and client methods for `GET /daemon/cleanup` and `POST /daemon/cleanup`, preserving HTTP error bodies (`403 cleanup_connection_unsupported`, `409 cleanup_in_progress`) so the UI can phrase exact recovery guidance.
- Add a dedicated cleanup section to the Overview tab and a compact cleanup status summary (plus an optional worktree-cleanup shortcut) to the disk-space diagnostics card, with graceful degradation when older daemons omit `runtime.cleanup`.
- Provide a manual cleanup loop with server-declared category checkboxes, dry-run preview, explicit confirmation that shows the latest dry-run estimate, per-category results, in-flight re-entry protection, and `refreshAll()` after a real run.
- Include the cleanup summary in copied diagnostics exports and keep it redacted.
- Restore log freshness on the Diagnostics tab by splitting live vs detail-only daemon fields, and fill the missing `zh-TW` and `ar` SSE admission translations.

## Scope boundaries

- No backend protocol changes: this PR consumes the existing cleanup routes and `runtime.cleanup` field.
- Explicitly reserved for parallel follow-ups: `workspace` query handling on `/daemon/status`, quarantined channel and ACP mount cards (S2); cross-tab issue navigation and metrics chart changes (S3).
- No relative state is persisted in the browser: cleanup status comes from the daemon snapshot and `GET /daemon/cleanup`.

## Design

### SDK types and client

- `packages/sdk-typescript/src/daemon/cleanup-types.ts` defines and exports:
  - `DaemonCleanupCategory` (`'tool-results' | 'updates' | 'agent-worktrees'`), `DaemonCleanupReason` (`'scheduled' | 'pressure' | 'manual'`), `DaemonCleanupCategoryReport`, `DaemonCleanupReport`.
  - `DaemonCleanupStatusResponse` (`{ categories, cleanupStatus }`), `DaemonCleanupRunRequest` (`{ dryRun?: boolean; categories?: DaemonCleanupCategory[] }`), and `DaemonCleanupRunResponse` (`{ cleanup, cleanupStatus }`).
- The types are re-exported from `packages/sdk-typescript/src/daemon/index.ts`, `packages/sdk-typescript/src/index.ts`, `packages/web-shell/client/daemon/index.ts`, and `packages/web-shell/client/daemon-react-sdk.ts`.
- `DaemonClient.getDaemonCleanupStatus(signal?)` issues an authenticated REST `GET /daemon/cleanup`; `DaemonClient.runDaemonCleanup(request = {}, signal?)` posts JSON (`{}` when no parameters) to `POST /daemon/cleanup`. Both go through the existing REST/JSON error path so `DaemonHttpError.status` and `body.code` reach callers unchanged.

### Web Shell UI

- `packages/web-shell/client/components/dialogs/DaemonCleanupSection.tsx` owns the Overview card and the compact status block rendered by `DiskSpaceDiagnosticsCard`.
  - **Status display**: shows enabled/disabled, running/idle, formatted `intervalMs`, and the latest `lastRun` (localized trigger reason, finish time, removed count, reclaimed bytes, errors). When `runtime.cleanup` is absent, the section renders nothing.
  - **Manual controls**: fetch `GET /daemon/cleanup` on mount to read the daemon-declared categories and default to selecting all of them. Category checkboxes, a dry-run preview button, and a run button are disabled whenever a request is in flight or the daemon snapshot reports `running: true`; a synchronous in-flight guard prevents duplicate submissions before React re-renders.
  - **Confirm step**: clicking Run cleanup first opens an explicit confirmation bar. It shows the destructive-action warning and, when a dry run exists for the current selection, the latest dry-run estimate (reclaimed bytes and item count) before the Confirm cleanup button can invoke the real POST.
  - **Results**: dry-run and real-cleanup results render a summary plus per-category rows showing removed count, reclaimed bytes, errors, and `Skipped: <skipReason>` when skipped. A successful real run clears the stale dry-run preview so only the result remains and calls `onCleanupComplete`, which the dialog wires to `refreshAll()`; changing categories clears any stale preview/confirmation.
  - **Errors**: `cleanup_connection_unsupported` (or HTTP 403) explains that cleanup requires the primary daemon connection and runtime credential; `cleanup_in_progress` (or HTTP 409) explains that a cleanup pass is already running; other failures show a generic message with the error text.
- `DiskSpaceDiagnosticsCard` renders the compact cleanup status block when `cleanup` is provided and renders a "Clean up worktrees" shortcut only when the parent supplies an `onOpenWorktrees` callback (wired from `App.tsx`'s existing worktree dialog handler).
- Localization: all new labels live in `daemon-cleanup-messages.ts` with `EN`/`ZH`/`ZH_TW`/`RU`/`AR` packs, mirrored by `daemon-cleanup-messages.transcript-stub.ts` and registered in `TRANSCRIPT_STUBS` so exported session HTML does not carry the interactive catalog.

### Diagnostics export

- `formatDaemonDiagnosticsSummary` adds a `Cleanup:` line (`enabled`, `running`, `intervalMs`) and a `Cleanup last run:` line (`reason`, `finishedAt`, formatted duration, removed, reclaimed bytes, errors) from the fresher report, or `Cleanup last run: none`. Older daemons that omit `runtime.cleanup` produce no cleanup lines.

### Log freshness and translations

- `LogsAndStartupCard` now takes `daemon` (freshness-arbitrated side: the same overload report as the Overview card when it carries `logHealth`/`logMode`/`startup`, otherwise falling back to `fullReport?.daemon`) and `detailDaemon` (`fullReport?.daemon`, owning `logPath`/`logIssues`/`logDroppedRecords`/`logDroppedBytes`). This prevents a cached full report from shadowing a newer degraded summary and avoids blanking the card when an equal-timestamp summary lacks log fields.
- `daemon.transport.sseAdmission` is added to `i18n-zh-tw.ts` (`SSE 准入（佔用 / 上限）`) and `i18n/ar-interactive.ts` (`قبول SSE (المستخدم / الحد)`), and the catalog test covers all shipped locales.

## Validation

- SDK unit tests cover authenticated GET/POST requests, default `{}` body, signal forwarding, and 403/409 error-code preservation.
- Web Shell unit tests cover cleanup status display, missing `runtime.cleanup` degradation, server-category defaults, checkbox filtering, dry-run preview, confirmation gating with the latest estimate, result details, in-flight re-entry protection, 403/409 messaging, the disk-card shortcut callback gating, catalog parity/stub parity, diagnostic export cleanup lines, and the log freshness regression in both directions.
- Real Chromium screenshots verify desktop and mobile layouts for the cleanup card, disk-space card shortcut, and Diagnostics log card states; `npm run build`, typecheck, and the repository's lint/test-size gates run before submission.

## Acceptance criteria

- `GET /daemon/cleanup` and `POST /daemon/cleanup` are callable through `DaemonClient` and their public types are exported from the SDK and Web Shell daemon entry points.
- Operators can see automatic cleanup state in Overview and in the disk-space alert card, preview a dry run, confirm and execute cleanup, inspect per-category results, and see refreshed status/disk data afterward.
- Older daemons without `runtime.cleanup` render cleanly without errors or dead controls.
- Diagnostics log health reflects the fresher summary while retaining full-report log details, and all shipped locales include the SSE admission label and new cleanup copy.

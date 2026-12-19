# Session PR Unbind

[English](2026-12-15-session-pr-unbind.md) | [简体中文](2026-12-15-session-pr-unbind.zh-CN.md)

Date: 2026-12-15
Status: Implemented

## Problem

Web Shell and CLI allow users to manually bind pull requests to a session through `BindSessionPrDialog` and `/pr <number | url>`. Every write path performs an upsert only; there is no API, command, or UI control to remove a mistaken binding.

A mistaken PR binding creates real downstream side effects beyond a cluttered sidebar badge:

- **PR Watch and Autofix**: `pr-watch-observation` and `pr-watch-drain` route CI failures, review updates, and conflict transitions from the wrong PR into the session and can wake dormant sessions.
- **GitHub Channel delivery**: `GET /sessions/pr-bindings` uses the sidecar bindings to route PR events to bound sessions.
- **Search and Stack PR display**: Sidebar search and stack relationships keep matching the wrong PR number.

## Goals

- Provide a low-frequency, explicit way to remove a bound PR from a session without adding a new top-level sidebar menu item.
- Support both explicit and shorthand command forms in Web Shell and CLI: `/pr ~<number | #number | url>`, `/pr unbind <number | url>`, and `/pr remove <number | url>`.
- Persist an empty-list tombstone (`{"prs": []}`) when the last PR is removed so downstream PR Watch and GitHub Channel consumers immediately observe the unbind.
- Keep live bridge memory, session catalog, SSE events, and persisted sidecars synchronized for active, inactive, and archived sessions.
- Gate client unbind UI and commands on a dedicated capability (`session_pr_unbind`) so newer clients never issue silent no-op unbind requests against older daemons.

## Scope Boundaries

- **No permanent blocklist / suppression schema**: Manually bound PRs stay removed permanently, and live prompt admission (`/review <other>` / `/verify-pr <other>`) skips worktree-convention (`pr-<N>`) re-discovery so an explicitly unbound convention PR is not silently resurrected. Bindings inferred from a worktree convention (`pr-<N>`) or `/review <N>` transcript mentions can still be re-discovered if an operator explicitly triggers the on-demand `POST /sessions/backfill-prs` route. Adding a separate suppression table is out of scope.
- **No hover-tooltip delete button**: `SessionDetailsTooltip` remains read-only to avoid accidental clicks during hover preview.
- **No Managed Agent equivalent**: `session_pr_unbind` is a daemon-local capability (`NO_MANAGED_EQUIVALENT`), matching `workspace_session_metadata` and `session_pr_refresh`.

## Design

### Sidecar Persistence (`packages/core`)

Add `removeSessionPr(filePath, target)` in `packages/core/src/services/session-pr-service.ts`, where `target` is `{ number: number; url?: string }`:

- Runs inside the existing `enqueuePrMutation` in-process queue and cross-process file lock.
- Reads the sidecar with `readSessionPrsDetailed`. If the sidecar is `absent` or `invalid`, makes no write and returns `{ prs: [], removed: false }` (fail-closed, never creates an empty file for an unbound session and never clobbers corrupt JSON).
- Matches by `entry.number === target.number`, and also requires `canonicalSessionPrUrl(entry.url) === canonicalSessionPrUrl(target.url)` when `target.url` is supplied.
- When no entry matches, skips the disk write and returns `{ prs: existing, removed: false }`.
- When an entry is removed, writes the filtered list with `writeSessionPrs(filePath, next)` — including `{"prs": []}` when `next` is empty so `session-pr-bindings.ts` and `pr-watch-drain.ts` receive the observed-unbind tombstone.

Extend `SessionService.emitSessionPrBound` to accept an optional `action?: 'bind' | 'unbind'` flag so child-side CLI `/pr` unbinds notify the daemon without breaking existing callers.

### Protocol, Capability, and Bridge (`packages/sdk-protocol`, `packages/sdk-typescript`, `packages/acp-bridge`)

- **Capability**: Register `session_pr_unbind: { since: 'v1' }` in `SERVE_CAPABILITY_REGISTRY` as an always-on local daemon baseline capability (omitted from hosted persona, marked `NO_MANAGED_EQUIVALENT` in `capability-parity.ts`, mapped to `[]` in `chat-capabilities.ts`).
- **Metadata input**: Add `SessionPrUnbindInput = { number: number; url?: string }` and optional `unbindPr?: SessionPrUnbindInput` to `SessionMetadataInput` and `SessionMetadataUpdate`.
- **Mutual exclusion**: Combining `pr` and `unbindPr` in the same request is rejected with `400 invalid_metadata` (`field: 'unbindPr'`).
- **Empty `prs` and `unboundPr` preservation**: Update `DaemonClient.updateSessionMetadata` so an explicit empty `body.prs: []` returns `result.prs = []` (while still omitting `result.prs` if a non-empty array had every entry rejected by `isDaemonSessionPrInfo`), and preserve a validated `unboundPr` entry when a binding was removed.
- **Bridge**:
  - `updateSessionMetadata` validates `unbindPr` upfront before any mutation, removes the matching entry from `entry.prs`, marks the session catalog changed, writes a stderr audit line, publishes `session_metadata_updated` with the remaining `prs` array (including `[]`) while echoing the current `displayName`, and returns `unboundPr` when a live entry was removed.
  - `bridgeClient` keeps `entry.displayName` synchronized on `qwen/notify/session/title-update` (and `initializeSessionTitle`) so unbind events on auto-titled sessions never blank the title in SDK reducers, and handles `action: 'unbind'` on `qwen/notify/session/pr-binding` by removing the matching entry from `entry.prs`, marking the catalog changed, and publishing `session_metadata_updated`.

### Daemon Routes (`packages/cli`)

- `PATCH /session/:id/metadata` (live-session-owner scoped): Parses `unbindPr`, rejects `pr` + `unbindPr`, does not short-circuit into `initialDisplayName`, pre-checks that the PR sidecar is readable (rejecting corrupt sidecars with `400 invalid_metadata` before mutating bridge memory), hydrates persisted `prs`, calls `bridge.updateSessionMetadata`, persists via `removeSessionPr` on the active sidecar, reconciles `bridge.setSessionPrs` (forcing notification based on whether this session's live entry removed the target rather than global catalog revision), invalidates active session lists, and returns `{ sessionId, ...effective, prs: persistedPrs, unboundPr? }`.
- `PATCH /workspaces/:workspace/session/:id/metadata` (selected-runtime / persisted-workspace scoped): Same validation, corrupt-sidecar rejection, and live handling, plus persisted fallback for non-live active and archived sessions (removes from the located archive state's sidecar, bumps catalog revision, and invalidates active + archived session lists). Acquires `archiveCoordinator.runSharedMany` (not `runExclusiveMany`) because metadata/PR mutations do not move session files, avoiding spurious 409 conflicts with concurrent live readers while remaining mutually excluded from archive/unarchive/delete.
- `GET /session/:id/status`: Merges persisted sidecar PR bindings with live-only bindings so out-of-band bindings (`gh pr create`, child CLI `/pr`) appear immediately without clobbering just-bound live entries.
- ACP `_qwen/session/update_metadata` (`acp-http/dispatch.ts`): Applies the same corrupt-sidecar pre-check, persists `unbindPr` via `removeSessionPr`, reconciles `bridge.setSessionPrs`, and returns the authoritative `prs` and `unboundPr`.

### Web Shell UI (`packages/web-shell`)

- Reuse `BindSessionPrDialog` (opened from the existing sidebar session menu and `SessionOverviewPanel` "Bind PR" actions) without adding any new top-level menu item.
- When `boundPrs` is non-empty and `onUnbind` is supplied (gated on `session_pr_unbind`), render a compact list of bound PRs (newest first) below the input field so initial keyboard focus remains on the input instead of a remove button. Each row shows the PR state icon, `#number`, repository path hint (from the PR URL), and a low-emphasis remove button (`aria-label` names the PR number).
- Clicking remove unbinds that PR via `{ number, url }`, updates the open dialog's bound list immediately from the daemon response, refreshes the workspace catalog, and keeps the dialog open so the user can bind a replacement PR or close.
- When `boundPrs` is empty or `session_pr_unbind` is absent, `BindSessionPrDialog` renders unchanged.
- Live-only Web Shell i18n strings in `i18n.tsx` and `i18n-zh-cn.ts` are guarded with `import.meta.env.MODE === 'transcript'` so the export renderer bundle does not grow.

### `/pr` Command (`packages/web-shell` and `packages/cli`)

- Parse unbind inputs in both Web Shell's direct `/pr` fast path (`utils/pr-command.ts`) and CLI's `/pr` command (`ui/commands/pr-command.ts`):
  - Shorthand: `/pr ~123`, `/pr ~#123`, `/pr ~ 123`, `/pr ~https://...`
  - Verb form: `/pr unbind 123`, `/pr unbind #123`, `/pr unbind https://...`, and `remove` alias.
- Unbinding never invokes `gh` — bare numbers match directly against the session's bound PRs (working offline and for closed/merged PRs), while URL inputs additionally verify canonical URL equality.
- Web Shell checks `session_pr_unbind` before calling the daemon, sends `unbindPr` directly without gating on potentially stale live status lists, relies on the returned `unboundPr`/`prs` for authoritative outcome reporting, and returns a clear unsupported message against older daemons.
- Both Web Shell and CLI report distinct messages for unbound success, same-number URL mismatch (naming the bound URL), not-bound target, unreadable sidecar, invalid syntax, and write errors.

## Validation Plan and Acceptance Criteria

1. **Core unit tests**: Verify `removeSessionPr` on single-PR removal (writes `{"prs": []}` tombstone), multi-PR removal, URL mismatch preservation, missing target no-op (no file created on absent), and corrupt sidecar fail-closed.
2. **SDK & Bridge unit tests**: Verify `DaemonClient.updateSessionMetadata` preserves `prs: []`, rejects malformed entries, and sends `unbindPr`; verify bridge validation, mutual exclusion (`pr` + `unbindPr`), SSE `session_metadata_updated` with `prs: []`, and `qwen/notify/session/pr-binding` `action: 'unbind'`.
3. **CLI daemon & command unit tests**: Verify both REST metadata routes (live, inactive persisted, archived, error cases), ACP `_qwen/session/update_metadata`, capability registry parity, and CLI `/pr ~N` / `/pr unbind N` / `/pr ~url` / i18n parity.
4. **Web Shell unit tests**: Verify `BindSessionPrDialog` bound-list rendering and removal flow, `utils/pr-command.ts` parsing and execution, `actions.unbindSessionPr`, `WebShellSidebar` and `SessionOverviewPanel` wiring, and 5-locale i18n parity.
5. **Local live verification**: Run real bundled `qwen serve` with isolated `HOME`, verify REST + ACP unbind and `{"prs": []}` tombstone on disk, verify PR Watch / `/sessions/pr-bindings` observes the tombstone, and verify `BindSessionPrDialog` + `/pr ~N` in Playwright across Desktop, iPad, and iPhone viewports.
6. **Build, typecheck, and file-size ratchet**: `npm run build && npm run typecheck`, `node scripts/ts-file-size-ratchet.mjs`, and targeted lint/vitest suites pass.

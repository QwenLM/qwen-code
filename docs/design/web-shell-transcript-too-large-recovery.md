# Web Shell Transcript-Too-Large (413) Recovery UI

[English](web-shell-transcript-too-large-recovery.md) | [简体中文](web-shell-transcript-too-large-recovery.zh-CN.md)

- Status: implemented (this PR), pending review
- Date: 2026-12-14
- Scope: `packages/web-shell/**` only (plus this design pair). No backend change.

## Problem

When a daemon session's persisted history exceeds the daemon's indexing ceiling,
the transcript load/events route answers `HTTP 413` with
`code: 'transcript_too_large'`. Today `DaemonSessionProvider.tsx` treats that as a
terminal error: it stops reconnecting and surfaces the raw English daemon string,
e.g.

```
Transcript snapshot for session ... is too large to index (1358873327 bytes, max 1073741824 bytes)
```

The user — especially on a phone-sized Web Shell — sees an untranslated technical
sentence with no way to recover or reopen the session from the page. The session
is effectively bricked from the UI.

## Current state

- `DaemonSessionProvider.tsx` parks a terminal 413 with `status: 'disconnected'`,
  `error: <raw daemon message>`, `errorStatus: 413`, and clears `sessionId`.
  Retryable (memory-pressure) 413s are retried up to a capped number of attempts.
- The error string is rendered verbatim by the chat surfaces; there is no
  structured metadata, no byte formatting, and no recovery action.
- The backend compact route and the `session_transcript_compact` capability are
  delivered by a sibling PR (PR 1). This PR is decoupled from it and must compile
  and pass CI on its own.

## Goals

- Turn the terminal 413 into a structured, localized diagnostic card with a
  one-click recovery path, readable on desktop and at a 390px mobile width.
- Offer lossless compaction + reopen when the daemon advertises
  `session_transcript_compact`; degrade gracefully to an upgrade hint + copyable
  offline command on older daemons.
- Keep the change minimal and inside the file-size ratchet.

## Non-goals / scope boundaries

- No change to `packages/core/**`, `packages/cli/**`, `packages/acp-bridge/**`,
  or the SDK capability registry. The compact REST contract is consumed as-is.
- No new per-session polling and no extra GitHub API calls.
- No change to the retryable-413 retry policy; this PR only adds the terminal
  recovery surface.

## Shared contract (must match PR 1 verbatim)

- Capability feature tag: `session_transcript_compact`, checked via
  `connection.capabilities?.features.includes('session_transcript_compact')`.
- 413 payload:
  `{ error: string, code: 'transcript_too_large', sessionId?: string, snapshotSize?: number, maxBytes?: number, dimension?: 'snapshot' | 'line' | 'index' | 'replay' | 'artifact_library', measuredBytes?: number, retryable?: boolean }`.
- Compact routes:
  - workspace-scoped:
    `POST /workspaces/${encodeURIComponent(workspaceCwd)}/session/${encodeURIComponent(sessionId)}/compact`
    (the existing workspace-qualified construction uses the workspace cwd as the
    selector);
  - primary/fallback: `POST /session/${encodeURIComponent(sessionId)}/compact`
    with optional body `{ dryRun?: boolean, workspace?: string }`.
- `200 OK` body:
  `{ v: 1, sessionId, status: 'compacted' | 'already_compact' | 'dry_run', beforeBytes, afterBytes, savedBytes, removedRecords: { attributionSnapshots, redundantReanchors }, rewiredParentUuids, migratedAttributionSidecar }`.
- `409 Conflict`: `{ error, code: 'session_busy', sessionId }`.
- `404 Not Found`: `{ error, code: 'session_not_found', sessionId }`.

## Proposed solution

### Structured error state + client API (new module)

`packages/web-shell/client/daemon/session/transcript-too-large.ts`:

- `parseTranscriptTooLargeError(error)` extracts the structured metadata
  (`sessionId`, `snapshotSize`, `maxBytes`, `measuredBytes`, `dimension`,
  `retryable`) from a `DaemonHttpError` whose status is 413 and whose body code is
  `transcript_too_large`; returns `undefined` for anything else.
- `formatTranscriptBytes(bytes)` renders binary units (`1.27 GiB`, `153.1 MiB`,
  `1.00 GiB`).
- `requestSessionTranscriptCompact(opts)` reuses `createDaemonRestRequest`
  (auth/availability/base-path guards), builds the workspace-qualified route when
  a workspace cwd is known and the primary route otherwise, and returns a typed
  discriminated outcome: `success` (the 200 body), `busy` (409 `session_busy`),
  `not_found` (404), or `error` (other HTTP / network failure with a message).
- `compactAndReloadSession(opts)` orchestrates compact-then-reopen: on
  `compacted` it invokes the supplied reload callback; other outcomes are returned
  to the caller untouched.

### Provider wiring (minimal)

`DaemonConnectionState` gains `transcriptTooLarge?: TranscriptTooLargeInfo`.
`DaemonSessionProvider.tsx` sets it in the existing terminal-413 `setConnection`
and clears it where the analogous `sessionArchived` flag is cleared (session
load/switch start, session clear, retriable disconnect). The provider stays within
its `scripts/ts-file-size-ratchet.json` ceiling (7647 lines). The recovery action is
exposed to the view through the module + the notice component rather than a new
method on the already-near-threshold `actions.ts`, to respect the ratchet.

### Recovery component

`packages/web-shell/client/components/TranscriptTooLargeNotice.tsx` reuses the
shared `ui` primitives (`Alert`, `Button`, `Spinner`) and semantic color tokens,
is React 18/19 compatible, and keeps touch targets >= 44px. It renders only when
`connection.transcriptTooLarge` is present. Behavior:

1. Title + description showing current size vs the ceiling (`1.27 GiB / 1.00 GiB`).
2. When the daemon supports `session_transcript_compact` and the error is not
   `retryable` and the dimension is not `replay`:
   - Primary action "Compact losslessly & reopen" with an in-flight spinner and
     disabled state to prevent double submits.
   - `compacted`: show `before -> after` feedback and automatically reload the
     session.
   - `already_compact`: explain that no automatically reclaimable redundant
     snapshots exist and the session still exceeds the ceiling; stop offering
     compaction.
   - `409 session_busy`: explain another client is writing; offer retry.
   - other errors: show the failure reason and keep a retry button.
3. When the daemon does not support the capability: upgrade hint + a one-click
   copyable offline command `qwen sessions compact <sessionId>` + a "Try reopening"
   button.
4. Retryable / `replay`-dimension cases offer reopening rather than compaction.

### i18n

All new user-visible strings (including parameterized templates) live in a modular
catalog `components/transcript-too-large-messages.ts` with EN / zh-CN / zh-TW / ru /
ar packs and an empty `.transcript-stub.ts`, spread into every locale catalog and
registered in `vite.lib.config.ts`. A per-locale parity test asserts each pack
defines every key directly (no English fallback), and the component test renders a
non-English (zh-CN) locale.

## Design decisions and rationale

- **Structured state on the connection, action in the module.** `actions.ts` is
  within a few lines of the 5000-line pin threshold and the provider has only a
  few lines of ratchet headroom, so the recovery action is composed in the new
  module/component instead of growing either hot file.
- **Mirror `sessionArchived`.** It is the existing terminal-error flag with the
  same lifecycle; clearing `transcriptTooLarge` at the same sites keeps the state
  machine consistent without new clearing logic.
- **Forward-declared capability constant.** `session_transcript_compact` is not yet
  in the SDK `SERVE_CAPABILITY_REGISTRY` at this baseline, so it cannot be added to
  the exhaustive `DAEMON_CHAT_CAPABILITY_MAP` without breaking independent
  compilation. A named constant + helper is exported from `chat-capabilities.ts`;
  the map entry lands with the backend registry tag.

## Constraints

- File-size ratchet: `DaemonSessionProvider.tsx` <= 7647 lines; new production
  modules stay below the 5000-line pin threshold.
- Diff-scoped test-size gate: new tests go in new `.test.ts(x)` files, not into the
  oversized existing suites.
- Web Shell UI conventions: shared `ui` primitives, semantic tokens, React 18/19
  ref compatibility, >= 44px touch targets, 390px readability.

## Risks

- The compact route/capability ship in PR 1; until then the notice exercises the
  no-capability fallback. The contract is pinned here to stay verbatim-aligned.
- A successful compact followed by a failed reopen re-surfaces the notice; the
  reload path clears the state only when a load actually starts.

## Validation plan

- `npm run build && npm run typecheck`; targeted web-shell unit/component tests;
  file-size ratchet, lint, and format checks.
- Real-browser (Playwright Chromium) visual verification at 1280px and 390px with
  the production theme root attributes: before (raw English 413) vs after
  (localized diagnostic card, compacting, compacted auto-reopen), plus the
  no-capability, `already_compact`, and `409 session_busy` states. Before/after
  screenshots are attached to the PR.

## Acceptance criteria

- A terminal 413 renders a localized diagnostic card with size vs ceiling on
  desktop and mobile, instead of the raw English string.
- With the capability present and a non-retryable, non-replay error, the primary
  action compacts and reopens; `already_compact`, `session_busy`, and generic
  failures each render their distinct copy and do not loop.
- Without the capability, the upgrade hint + copyable offline command + reopen
  action render.
- All new strings exist in every locale catalog with per-locale parity and a
  non-English component rendering case; the provider stays within the ratchet.

## Open questions

- None blocking. The exact map entry for `session_transcript_compact` in
  `DAEMON_CHAT_CAPABILITY_MAP` is deferred to the backend registry landing (PR 1).

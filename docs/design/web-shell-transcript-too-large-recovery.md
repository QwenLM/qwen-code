# Web Shell Transcript-Too-Large (413) Recovery UI

[English](web-shell-transcript-too-large-recovery.md) | [简体中文](web-shell-transcript-too-large-recovery.zh-CN.md)

- Status: implemented (this PR), pending review
- Date: 2026-12-15
- Scope: `packages/web-shell/**`, this design pair, and the web-shell visuals
  base-capture allowlist entry. No backend change.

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
  `session_transcript_compact`; degrade gracefully to an upgrade hint plus a
  working download/export action and reopen on older daemons.
- Keep the change minimal and within the diff-scoped file-size ratchets.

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
- `404 Not Found`: `{ error, code: 'session_not_found', sessionId }`. Only this
  code is terminal for the card; other 404 bodies (e.g. a proxy that does not
  route the new endpoint, or a draining workspace) remain retryable errors.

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
  a workspace cwd is known and the primary route otherwise, validates the 200 body
  against the declared contract (`v === 1`, known `status`, finite byte/counter
  fields, boolean sidecar) and returns a typed discriminated outcome: `success`
  (the validated 200 body), `busy` (only 409 `session_busy`), `not_found` (only
  404 `session_not_found`), or `error` (everything else, including a generic 404,
  an unrecognised 2xx body, other HTTP failures, and network failures, with a
  message).
- `compactAndReloadSession(opts)` orchestrates compact-then-reopen: on
  `compacted` it invokes the supplied reload callback; other outcomes are returned
  to the caller untouched.

### Provider wiring (minimal)

`DaemonConnectionState` gains `transcriptTooLarge?: TranscriptTooLargeInfo`.
`DaemonSessionProvider.tsx` sets it in the existing terminal-413 `setConnection`.
It is cleared on a fulfilled load, session clear, new session, workspace session
creation, and every later error branch recomputes or clears it so the flag always
describes the current error. A load _attempt_ is not a clear: both the action's
switch start and the provider's load start retain the flag while the target is the
session it describes (`retainTranscriptTooLarge`), and the non-terminal load-error
branches retain it too. Otherwise a failed reopen unmounts the card that owns its
only inline error surface, leaving the user on a blank chat with no diagnostic.
The provider mirrors the `sessionArchived` lifecycle and stays within the diff-scoped
production ratchet (an existing file above 5,000 lines may grow by at most +30 net
lines); the recovery action lives in the new module/component rather than growing
the already-near-ceiling `actions.ts`, and the added clears there keep it
below 5,000 lines.

### Recovery component

`packages/web-shell/client/components/TranscriptTooLargeNotice.tsx` reuses the
shared `ui` primitives (`Alert`, `Button`, `Spinner`) and semantic color tokens,
is React 18/19 compatible, and keeps touch targets >= 44px. It renders only when
`connection.transcriptTooLarge` is present. Behavior:

1. Title + description showing current size vs the ceiling (`1.27 GiB / 1.00 GiB`).
   For non-`snapshot` dimensions the figure prefers `measuredBytes` (the axis
   measurement `maxBytes` caps) and uses a measured-size caption.
2. When the daemon supports `session_transcript_compact` and the error is not
   `retryable` and the dimension is not `replay`:
   - A read-only pane never offers compaction: it rewrites the persisted
     transcript. The card still renders with its export and reopen actions.
   - The compact POST carries a caller-owned 120 s deadline signal, so the REST
     bridge's 30 s default does not cut off a lossless rewrite of a >1 GiB
     transcript.
   - When the 413 payload has no `sessionId`, no action can target the session:
     Reopen is rendered disabled and compaction/export are not offered instead
     of showing buttons that resolve silently.
   - A standalone/Live connection never borrows the provider workspace cwd, so
     reopen does not pass a workspace cwd alongside its `sessionContext` and
     compact uses the primary route; workspace-scoped sessions still use the
     workspace-qualified route.
   - Primary action "Compact losslessly & reopen" with an in-flight spinner and
     disabled state to prevent double submits.
   - `compacted`: show `before -> after` feedback and automatically reload the
     session. A failed reopen surfaces a reopen-failure message instead of
     swallowing the rejection.
   - `already_compact`: explain that no automatically reclaimable redundant
     snapshots exist and the session still exceeds the ceiling; stop offering
     compaction and offer the export instead, because reopening lands on the same
     413 forever and the card would otherwise have no way out.
   - `409 session_busy`: explain another client is writing; offer retry.
   - other errors: show the failure reason and keep a retry button.
3. When the daemon does not support the capability: upgrade hint + a
   "Download transcript" action (the existing session export returns the active
   transcript as an HTML attachment with no active-session size cap, so it works
   against today's daemon) + a "Try reopening" button. Export failures surface
   inline. No non-existent offline CLI command is printed. The download itself
   goes through the shared `triggerBlobDownload` helper, which defers the object-URL
   revoke and stops click propagation so embedding hosts cannot turn the download
   into a navigation.
4. Retryable / `replay`-dimension cases offer reopening (and the download action
   when available) rather than compaction.

The pane banner suppression is narrowed to the 413 error itself: a later
unrelated connection error on the same pane still renders the banner and its
reconnect action.

### i18n

All new user-visible strings (including parameterized templates) live in a modular
catalog `components/transcript-too-large-messages.ts` with EN / zh-CN / zh-TW / ru /
ar packs and an empty `.transcript-stub.ts`, spread into every locale catalog and
registered in `vite.lib.config.ts`. A per-locale parity test asserts each pack
defines every key directly (no English fallback), and the component test renders a
non-English (zh-CN) locale.

## Design decisions and rationale

- **Structured state on the connection, action in the module.** `actions.ts` sits
  just below the 5000-line hard ceiling and the provider is already over it, so the
  recovery action is composed in the new module/component instead of growing
  either hot file; the actions clear edits stay under the ceiling.
- **Mirror `sessionArchived`, except across the attempt.** It is the existing
  terminal-error flag and the clear sites (plus session create/clear) are shared,
  which keeps the state machine consistent. The one deliberate divergence is the
  load attempt: `sessionArchived` is dropped when a load starts, while
  `transcriptTooLarge` is retained for the same session so the card that owns the
  reopen-failure message is still mounted to show it. The pane banner condition
  only hides the 413 itself.
- **Working fallback over a future command.** The sibling backend PR owns the CLI
  subcommand, so the no-capability branch offers export/download that exists today
  instead of telling users to run an unregistered command.
- **Validate the wire at the boundary.** The compact 2xx body and 404 code are
  checked before driving UI phases so an unforeseen response cannot park the card
  on a spinner or permanently hide the retry action.
- **Forward-declared capability constant.** `session_transcript_compact` is not yet
  in the SDK `SERVE_CAPABILITY_REGISTRY` at this baseline, so it cannot be added to
  the exhaustive `DAEMON_CHAT_CAPABILITY_MAP` without breaking independent
  compilation. A named constant + helper is exported from `chat-capabilities.ts`;
  the map entry lands with the backend registry tag.

## Constraints

- Diff-scoped production ratchet: the provider stays within its allowed small net
  growth; new production modules stay below the 5000-line hard ceiling; `actions.ts`
  remains below 5000 lines.
- Diff-scoped test-size gate: new tests go in new `.test.ts(x)` files, not into the
  oversized existing suites.
- Web Shell UI conventions: shared `ui` primitives, semantic tokens, React 18/19
  ref compatibility, >= 44px touch targets, 390px readability.
- New screenshot spec registered in the visuals base-capture allowlist **and in
  `web-shell-visuals-cache-key.sh`**: the before-cache key must describe the same
  spec set the base arm renders, or a stale baseline is reused as the "before"
  panel. A workflow meta-test pins that equality, another pins the allowlist
  membership and the existence of every listed spec.
- Capture names end in `-light`/`-dark`: the compositor's `parseShot` only accepts
  that shape, and an unparsable name is silently _unpublished_ (compose exits 0
  and the workflow then deletes the raw after-shots). A compose meta-test scans
  every `captureScreenshot` literal in the visuals specs against `parseShot`.

## Risks

- The compact route/capability ship in PR 1; until then the notice exercises the
  no-capability download/reopen fallback. The contract is pinned here to stay
  verbatim-aligned.
- A successful compact followed by a failed reopen keeps the notice mounted with a
  reopen-failure message; the state is retired by a fulfilled load, not by the
  attempt. Retention is keyed on the session id, so switching to a different
  session still drops the card immediately.
- An export route that is unavailable (older daemon/proxy) surfaces an inline
  failure while leaving reopen available.

## Validation plan

- `npm run build && npm run typecheck`; targeted web-shell unit/component tests;
  file-size ratchets, lint, and format checks.
- Unit/component coverage for standalone/Live reopen context, generic 404 and
  invalid 2xx handling, measured-size rendering, export fallback and failure,
  provider population and clearing lifecycle, and the pane banner split.
- Real-browser (Playwright Chromium) visual verification at 1280px and 390px with
  the production theme root attributes: before (raw English 413) vs after
  (localized diagnostic card, compacting, compacted auto-reopen), plus the
  no-capability download path, `already_compact`, `409 session_busy`, and a failed
  reopen (HTTP 500) that must keep the card and name the reason. Before/after
  screenshots are attached to the PR.
- A workflow meta-test for the base-capture allowlist membership and file existence.

## Acceptance criteria

- A terminal 413 renders a localized diagnostic card with size vs ceiling on
  desktop and mobile, instead of the raw English string.
- With the capability present and a non-retryable, non-replay error, the primary
  action compacts and reopens; `already_compact`, `session_busy`, and generic
  failures each render their distinct copy and do not loop or stick on a spinner.
- Without the capability, the upgrade hint + working download/export action +
  reopen action render. `already_compact` also offers the export, so the card is
  never a dead end.
- A failed reopen keeps the card mounted and shows the reopen-failure reason
  instead of leaving a blank chat.
- Standalone/Live sessions keep `workspaceCwd` unset on reopen/compact; a generic
  404 keeps the retry action; later unrelated connection errors remain visible; and
  the flag is cleared on a fulfilled load, session clear/new, and a switch to a
  different session.
- All new strings exist in every locale catalog with per-locale parity and a
  non-English component rendering case; the provider stays within the ratchet.

## Open questions

- None blocking. The exact map entry for `session_transcript_compact` in
  `DAEMON_CHAT_CAPABILITY_MAP` is deferred to the backend registry landing (PR 1).

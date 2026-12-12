# Web Shell Send Latency (P0 + P1): Incremental Projection, Startup Config Merge & Optimistic Rendering

[English](2026-12-12-web-shell-send-p1.md) | [简体中文](2026-12-12-web-shell-send-p1.zh-CN.md)

## Problem

Sending a message in Web Shell incurs two classes of perceived latency:

1. **Existing sessions (P0)**: Structural transcript updates wait behind the
   100 ms input-quiet and 50 ms frame-throttle window, re-project the entire
   transcript on every send, smooth-scroll to the bottom, and wait for the HTTP
   round-trip before rendering plain-text mid-turn queued rows.
2. **New sessions & attachments (P1)**: The first message on the Welcome page
   waits 1.5–6 s for session creation before any user bubble appears. Model,
   reasoning effort, and plan mode are applied via 1–3 serial post-create RPCs.
   Messages with attachments and Managed-mode submissions show no optimistic
   bubble until the server responds.

## Goals

1. Bypass input-quiet/throttle waits for structural transcript changes, project
   appended user tails incrementally while preserving reference identity for
   history rows, render plain-text mid-turn rows optimistically, and snap to
   bottom with `'auto'`.
2. Merge non-default model, reasoning effort, and plan mode into `POST /session`
   while preserving workspace default-model persistence, best-effort fallback,
   and fail-closed plan-mode confirmation.
3. Render an optimistic user message immediately on Welcome-page submit before
   session creation completes.
4. Enable optimistic rendering for attachment-bearing messages and Managed mode.

## Scope Boundaries

- `sessionAdapter` hosts keep their existing non-optimistic path: adapter event
  streams lack `originatorClientId`, so safe deduplication is not possible.
- Slash commands (`/`) and shell commands (`!`), retries, and overload-paused
  states are excluded from Welcome optimistic rendering.
- The PR #19998 touch blur contract is unchanged: composer commit timing, focus
  arrival counting, and `readOnly` vs `disabled` behavior are preserved.
- Old daemons without `session_startup_config` or `planModeApplied` fall back
  transparently to post-create setters.

## Proposed Solution

### P0: Structural Notify, Tail-Append Projection & Mid-Turn Optimistic Row

- `useAnimationFrameTranscriptBlocks.ts`: When `store.getBlockChangeSummary()`
  reports a structural change, cancel any queued animation frame and notify
  synchronously instead of waiting out the input-quiet window; pure streaming
  text deltas keep the throttled/deferred path.
- `useMessages.ts`: Add `projectAppendedTailMessages` to project only newly
  appended standalone user blocks while reusing prior message references, and
  rewrite `reuseUnchangedProjectedPrefix` to retain equal prefix items on full
  re-projection.
- `useQueuedPrompts.ts`: Insert a `midTurnState: 'submitting'` row immediately
  for plain-text mid-turn submissions and upgrade/remove it on server response.
- `MessageList.tsx`: Use `'auto'` scroll behavior when snapping to the bottom on
  user submit.

### P1: Startup Config Merge & Plan Mode at Create

- `sessionPreparation.ts`:
  - When explicit `startupConfig` is provided (e.g. subscription draft model),
    merge `reasoningEffort` into `startupConfig` if supported.
  - For workspace sessions selecting only a model (no `reasoningEffort`), send
    top-level `modelServiceId` on `POST /session` (when
    `supportsSessionStartupConfig` is true) so the daemon applies it via
    `unstable_setSessionModel` in the same request—preserving default-model
    persistence and best-effort `modelApplied` semantics without a post-create
    round-trip.
  - When `modelId` and `reasoningEffort` are both selected and the daemon
    advertises `session_startup_config`, send `startupConfig: { modelServiceId,
reasoningEffort }` so both apply fail-closed in `POST /session`.
  - For workspace Plan mode, send `planMode: true` alongside the non-plan
    `approvalMode`.
- `packages/acp-bridge` & `packages/cli`: Validate `planMode` at both route
  (`parseOptionalPlanMode`) and bridge (`parseStartupOptions` /
  `validateStartupPlanMode`) boundaries. `assertStartupPlanModeApplied` attests
  both halves before emitting `planModeApplied: true`: the agent returned
  `mode === 'plan'` AND kept the requested execution policy. An unconfirmed plan
  closes the fresh session and throws `SessionStartupConfigError` with
  `startup_config_rejected` carrying the session id, so both the REST route and
  the ACP dispatch roll the persisted recording back instead of leaving a
  409-conflicting or listed phantom session.
- `session-create-requests.ts` owns create-request construction (shared override
  omission rules, the thread-scoped detached request, and the standalone subset).
  The standalone builder drops workspace-only keys at runtime because
  `POST /standalone/sessions` validates an exact body.

### P1: Welcome, Attachment & Managed Optimistic Rendering

- `pending-welcome-prompt.ts` & `App.tsx`: Render `PendingWelcomePrompt` in
  `LiveMessageList` while `messages.length === 0`. Token-based cleanup ensures
  stale prompts cannot clear newer state; mismatches in `sourceVersion`,
  `workspaceCwd`, `allocatedSessionId`, `managedMode`, or non-empty messages
  hide it immediately.
- `prompt-optimistic.ts`, `actions.ts`, and `sdk-typescript`: Append the local
  user block with local file `Blob` data before upload starts. An accepted
  upload always carries one reference per file, so `syncOptimisticPromptFiles`
  patches those `attachmentId` references without `includeData`, which releases
  the local `Blob` through `updateLocalUserTranscriptMessage` (adjusting
  `retainedBytes`). With no reference the prompt never left the client, so the
  patch is skipped and local preview data stays intact for retry.
- `optimistic-managed-messages.ts`, `ManagedSessionsPage.tsx`, and
  `use-managed-chat-controller.ts`: Track optimistic Managed user messages,
  reconcile by `turnId` (falling back to `afterEventId` while in flight), and
  clear stale optimistic entries on session switch, abort, discard, or error.

## Design Decisions

- **Top-level `modelServiceId` vs `startupConfig`**: Using `modelServiceId` for
  workspace model-only selections preserves `persistDefault: true` and
  best-effort fallback while still eliminating the post-create `setModel` RPC;
  `startupConfig` remains reserved for fail-closed pairs (explicit
  `startupConfig` or model + `reasoningEffort`).
- **Fail-closed `planModeApplied`**: Verifying `applied.mode === 'plan'` in the
  bridge ensures an older agent ignoring `planMode: true` never runs a Plan
  request in a permissive approval mode.
- **Token-based cleanup & tail comparison**: Prevents stale submissions from
  clearing newer pending prompts and avoids false block-id capture on mock
  stores.
- **Optional store method**: `updateLocalUserMessage` is optional on
  `DaemonTranscriptStore` to stay backward-compatible with existing test mocks.

## Constraints

- `App.tsx` ratchet ceiling: 31,354 lines.
- `session-control-plane.ts` ratchet ceiling: 18,383 lines.
- `actions.ts` threshold: 5,000 lines (helpers extracted to
  `prompt-optimistic.ts`).

## Validation Plan

- Unit tests across `acp-bridge`, `sdk-typescript`, `cli`, and `web-shell`
  covering startup-config/planMode validation & teardown,
  `updateLocalUserTranscriptMessage`, `sessionPreparation` merge/fallback paths,
  `pending-welcome-prompt`, `prompt-optimistic`, `optimistic-managed-messages`,
  `useMessages.tailAppend`, `useAnimationFrameTranscriptBlocks`,
  `useQueuedPrompts`, and mobile touch blur.
- Real-environment E2E against `qwen serve --web --enable-session-shell` with
  Playwright Chromium & WebKit (no mocks): Welcome first-message latency &
  single-POST startup config, 120-row history send latency, attachment
  optimistic preview & reconciliation, mid-turn optimistic row, and touch blur
  trace verification.

## Acceptance Criteria

- Welcome first message appears in DOM immediately before `POST /session`
  resolves, with zero duplicate bubbles after reconciliation.
- Model, reasoning effort, and plan mode apply inside `POST /session` with zero
  post-create RPCs when supported, while preserving workspace model persistence
  and old-daemon fallback.
- Unconfirmed `planMode: true` fails closed and tears down the fresh session.
- Attachment messages appear before upload finishes, strip local `Blob` data on
  accept, and preserve retry on failure.
- Managed optimistic messages reconcile without duplicates and never reappear
  after session switch or abort.
- Touch blur contract passes mobile-webkit E2E with zero non-empty `focusout`.
- All build, typecheck, lint/oxlint, and file-size ratchet gates pass.

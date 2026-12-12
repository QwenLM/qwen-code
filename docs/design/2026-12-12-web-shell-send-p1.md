# Web Shell Send Latency P1: Startup Config Merge & Optimistic Rendering

[English](2026-12-12-web-shell-send-p1.md) | [简体中文](2026-12-12-web-shell-send-p1.zh-CN.md)

## Problem

The first message on the Welcome page waits 1.5–6 s for session creation before
the user sees any feedback. Model, reasoning effort, and plan mode are applied
via serial post-create RPCs. Messages with attachments or in Managed mode show
no optimistic bubble until the server acknowledges the prompt.

## Goals

1. Merge non-default model, reasoning effort, and plan mode into `POST /session`
   to eliminate serial post-create RPCs.
2. Render an optimistic user message immediately on Welcome-page submit, before
   session creation completes.
3. Enable optimistic rendering for attachment-bearing messages and Managed mode.

## Scope Boundaries

- `sessionAdapter` hosts keep their existing non-optimistic path: adapter event
  streams lack `originatorClientId`, so safe deduplication is not possible.
- Slash commands (`/`) and shell commands (`!`) are excluded from Welcome
  optimistic rendering.
- The PR #19998 touch blur contract is unchanged: composer commit timing, focus
  arrival counting, and `readOnly` vs `disabled` behavior are preserved.
- Old daemons without `session_startup_config` capability fall back to
  post-create setters.

## Proposed Solution

### Startup Config Merge

`sessionPreparation.ts` resolves a unified `startupConfig` containing
`modelServiceId` and `reasoningEffort` when the daemon advertises
`session_startup_config`. For workspace sessions, `planMode: true` is sent
alongside `approvalMode` in the create request. The bridge validates the
combination via `validateStartupPlanMode` and reports `planModeApplied` on
success. When the daemon confirms application, post-create setters are skipped.

### Welcome Optimistic Rendering

A `PendingWelcomePrompt` state renders the user message in `LiveMessageList`
when `messages.length === 0`. Token-based cleanup ensures stale prompts cannot
clear newer state. The pending prompt is dropped when real messages arrive,
the source version changes, the workspace changes, or the allocated session
mismatches the current connection. Composer commit timing is unchanged.

### Attachment Optimistic Rendering

`appendLocalPromptMessage` inserts the user block with local file data before
upload starts. After upload, `syncOptimisticPromptFiles` patches the block with
server `attachmentId` references via `updateLocalUserTranscriptMessage`. Upload
failure preserves the local-data block; definite rejection strips file data.

### Managed Optimistic Rendering

`OptimisticManagedMessage` tracks the submitted turn. Reconciliation uses
`turnId` when available, falling back to `afterEventId` comparison. Session
switches and discard actions clear the optimistic state.

## Design Decisions

- **Token-based cleanup**: Prevents race conditions where a late failure from
  an old submission clears a newer pending prompt.
- **Tail comparison for block ID**: Handles mock stores that return undefined
  from append, avoiding false block ID capture.
- **Optional store method**: `updateLocalUserMessage` is optional on
  `DaemonTranscriptStore` to avoid breaking existing test mocks.
- **Standalone best-effort preservation**: Standalone sessions without reasoning
  effort keep the existing `modelServiceId` path to avoid fail-closed behavior
  on model-only selection.

## Constraints

- `App.tsx` ratchet ceiling: 31354 lines (current: 31249, margin: 105).
- `session-control-plane.ts` ceiling: 18383 lines.
- `actions.ts` threshold: 5000 lines (extracted helpers to `prompt-optimistic.ts`).

## Validation Plan

- Unit tests: sessionPreparation (34), actions (482), AppPromptAdmission (114),
  ManagedSessionsPage (268), use-managed-chat-controller (25), transcript (50),
  startup-config (40), standalone-sessions (176).
- Real-environment E2E: Welcome first message latency, attachment optimistic
  rendering, touch blur contract verification via Playwright WebKit.

## Acceptance Criteria

- Welcome first message appears in DOM within 1 frame of submit (no session
  creation wait).
- Model + reasoning + plan mode applied in a single `POST /session` when
  capability is present.
- No duplicate user bubbles after server acknowledgment.
- Attachment upload failure preserves draft and local preview.
- Touch blur contract passes mobile-webkit E2E without regression.
- All ratchet gates pass.

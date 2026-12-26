# Web Shell Sidebar Rename AI Title Generation

> Language: English | [中文](./2026-12-10-web-shell-rename-ai-title.zh-CN.md)

## Motivation

Web Shell users renaming sessions in the left sidebar currently have to type titles manually, even though core already implements a fast-model session title generator (`tryGenerateSessionTitle`) and interactive CLI exposes `/rename --auto`.

This creates three practical gaps:

1. Short opening prompts (4–40 single-line chars) are persisted immediately by `titleFromPrompt` as `initialDisplayName`, which sets `custom_title` and suppresses background auto-titling even when the opening message is generic.
2. Background auto-titling requires an explicitly configured `fastModel`, which is unset by default, and runs only once anchored to the opening turns, leaving drifted long sessions with stale titles.
3. Users organizing multiple sessions in Web Shell — especially on mobile touch viewports — have no on-demand way to re-summarize a session into a concise title.

## Goals and Non-Goals

### Goals

- Provide an on-demand AI title generation button inside Web Shell's sidebar rename surfaces (`SessionRenameEditor` for desktop inline active/archived rename, and `SessionRenameDialog` for mobile touch rename and standalone sessions).
- Populate the rename input draft (focused and selected) so the user can accept with Enter/Save, edit manually, or retry before persisting; never silently overwrite the session title.
- Support both live in-memory sessions and persisted cold or archived sessions without resuming/spawning a full live ACP session or mutating session state.
- Fall back from `fastModel` to the workspace/session main model when explicitly triggered by the user, while leaving background auto-titling and interactive `/rename` fast-model-only.
- Advertise a `session_title_suggestion` daemon capability so Web Shell hides the button against older daemons or unsupported session surfaces (such as `qwen-live` and Managed sessions).

### Non-Goals

- Do not add a separate top-level "AI Rename" item to the session context menu or action sheet.
- Do not change background `maybeTriggerAutoTitle()` triggers or `titleFromPrompt` behavior in this change.
- Do not add Managed-server or remote host title-suggestion endpoints.

## Architecture and Design

### 1. Core (`packages/core/src/services/sessionTitle.ts`)

- Export `extractSessionTitleInputs(records: readonly ChatRecord[])` to derive `{ history, userDisplayTexts, modPromptKeys }` from persisted JSONL records. `MAX_TITLE_TAIL_RECORDS = 400` strictly bounds the records converted to API history. The prompt projection independently retains the latest `MAX_TITLE_USER_DISPLAY_TEXTS` user prompts, including prompts before that history tail, so a long agentic turn does not discard earlier prompts or fail closed with an assistant-only title input. The projection preserves prompt and Mod ordering across compaction boundaries and applies the same display-text rules as `ChatRecordingService`. An older primary user record lacking `displayText` falls back to its raw visible text only when the bounded history has no usable user text; ordinary raw records and tool results do not gain a synthetic display projection.
- Export `tryGenerateSessionTitleFromHistory(config, history, abortSignal, options)` accepting `{ preferOpening?, userDisplayTexts?, modPromptKeys?, allowMainModelFallback? }`.
  - When `allowMainModelFallback` is `true`, model resolution prefers `config.getFastModel()` and falls back to `config.getModel()`.
  - If no model is configured under fallback mode, returns `{ ok: false, reason: 'no_model' }`.
  - Existing `tryGenerateSessionTitle` delegates to `tryGenerateSessionTitleFromHistory` with `allowMainModelFallback: false`, preserving all existing behavior and callers.

### 2. ACP Control Protocol & Agent (`packages/acp-bridge`, `packages/cli/src/acp-integration`)

- Add two control ext-methods in `SERVE_CONTROL_EXT_METHODS`:
  - `sessionTitleSuggest = 'qwen/control/session/title/suggest'`
  - `sessionTitleSuggestCancel = 'qwen/control/session/title/suggest/cancel'`
- In `packages/cli/src/acp-integration/session-title-suggestion.ts`:
  - Validates `sessionId` and optional `storageSessionId` with the shared `isValidSessionId` rule (supporting both UUIDs and Arena `-agent-*` suffixes), plus optional `archiveState` and `requestId`.
  - Tracks per-request `AbortController` in a dedicated `sessionTitleSuggestionControllers` map (aborted on shutdown via the shared `abortControllerMaps` sweep), bounded by a 25s child timeout (`< 30s` bridge backstop so slow calls abort cleanly inside the child) and cancellable via `sessionTitleSuggestCancel`. A server-side generation timeout is reported as `model_error` (not `aborted`, which is reserved for caller cancellation) so consumers surface a retryable failure.
  - **Live session path**: if `sessions.get(sessionId)` exists, enforces `assertHistoryContextAvailable()` (rejecting pending-deletion state with `session_history_context_unavailable`, HTTP 503). If its `LlmClient` history has at least 2 entries, runs `tryGenerateSessionTitleFromHistory` against that session's `Config` with `preferOpening: false` and `allowMainModelFallback: true`, reusing `recording.getUserDisplayTextsForTitle()` and `recording.getModPromptKeysForTitle()`. If its live history is thin (`< 2` entries), falls back to persisted storage read-only (returning HTTP 200 `{ title: null, reason: 'empty_history' }` when no persisted transcript exists or on a managed host).
  - **Cold / archived session path**: if the session is not live, reads persisted records read-only via `runWithPinnedRuntimeBaseDirForRequest(this.config.getTargetDir(), ...)` and `SessionService`:
    - Uses explicit `archiveState` when supplied, otherwise `sessionService.getSessionLocation(lookupId)`.
    - Returns structured `session_conflict` (409) on `'conflict'` and `resourceNotFound` (404) when missing.
    - Enforces a symmetric 16 MiB cold-read byte cap (`COLD_TITLE_SUGGESTION_MAX_BYTES`). Active keeps an `fs.stat` pre-check, and both active and archived restoration pass `maxBytes` through the shared bounded reader. The bounded stream reads at most `maxBytes + 1` bytes and refuses before parsing oversized content, without aggregating a whole-file replay buffer, so an append after the outer stat cannot bypass the payload budget or double memory for large allowed transcripts. Oversized files and `SessionTranscriptTooLargeError` map to `{ sessionId, title: null, reason: 'transcript_too_large' }`.
    - Extracts inputs with `extractSessionTitleInputs` and runs `tryGenerateSessionTitleFromHistory(this.config, ...)` with `preferOpening: false` and `allowMainModelFallback: true`.
- In `packages/acp-bridge/src/session-title-suggestion.ts`:
  - Enforces `resolveTrustedClientId` whenever a live entry exists — hoisted above the healthy-channel branch so the workspace-control fallback taken while the channel is missing or dying cannot serve a live session's transcript to a client that was never attached to it.
  - If `sessionId` is live in `byId` with a healthy live harness, dispatches over that session's channel under `beginSideRequest`.
  - Otherwise reserves a runtime operation (`harness.reserveRuntimeOperation()`), ensures the workspace control channel (`harness.ensure()`), and dispatches inside `harness.withWorkspaceControl(...)`. The runtime reason allow-list is derived from an exhaustive `Record<BridgeSessionTitleSuggestionReason, true>` so a new union member is a compile error rather than a silently stripped reason.
  - Propagates caller `AbortSignal` to `sessionTitleSuggestCancel` and races against channel closure and timeout.

### 3. Daemon HTTP Routes, Ownership, Capabilities, and SDK

| Route                                                   | Ownership Classification                                      | Failure & Isolation Semantics                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /session/:id/title/suggest`                       | `live-session-owner` with `legacy-primary` persisted fallback | Validates `sessionId` format (400 `invalid_session_id`) before runtime lookup. Live sessions route to their resolved owner runtime; non-live sessions check primary runtime's persisted active/archived storage under `archiveCoordinator.runSharedMany([sessionId])` and `runWithWorkspaceRuntimeStorage`. Unknown/draining/ambiguous states return declared 404/503/409 errors.                                                                                                    |
| `POST /workspaces/:workspace/session/:id/title/suggest` | `selected-runtime` / `persisted-workspace`                    | Uses `requireTrustedRuntimeForWorkspaceRoute`; never falls back to the primary runtime. Rejects untrusted, unknown, bootstrapping, draining, or removed workspaces with declared error codes. Rejects sessions live in another workspace with 409 `session_workspace_conflict`. Under `archiveCoordinator.runSharedMany([sessionId])` and `captureRuntimeGenerationAssertion`, resolves live vs persisted (`active`/`archived`/`conflict`/404) strictly inside the resolved runtime. |
| `POST /standalone/sessions/:id/title/suggest`           | Standalone runtime (`persisted-workspace` + live owner)       | Mirrors `PATCH /standalone/sessions/:id/metadata` and `GET /standalone/sessions/:id/export`: ensures standalone runtime, runs `runRuntimeActivity`, checks `assertRuntimeCurrent`, `assertExactRoot`, `reconcilePendingDeletions`, holds `lifecycle.runSharedMany([sessionId])`, verifies `requireTopLevelStoredStandalone`, and passes `storageSessionId` + `archiveState`.                                                                                                         |

- Response shape (HTTP 200): `{ sessionId: string, title: string | null, reason?: DaemonSessionTitleSuggestionReason }`.
- Capability: register `session_title_suggestion: { since: 'v1' }` in `SERVE_CAPABILITY_REGISTRY` and `NO_MANAGED_EQUIVALENT` in `CAPABILITY_PARITY`.
- SDK (`@qwen-code/sdk/daemon`): expose `DaemonClient.suggestSessionTitle`, `WorkspaceDaemonClient.suggestSessionTitle`, `DaemonClient.suggestStandaloneSessionTitle`, plus `DaemonSessionTitleSuggestionResult` and `DaemonSessionTitleSuggestionReason`.

### 4. Web Shell UI (`packages/web-shell/client`)

- **`SessionRenameEditor`** (desktop inline active and archived rows):
  - Accepts optional `onSuggestTitle` and `onSuggestError`.
  - Renders a compact trailing icon button (`SparklesIcon`, switching to spinning `Loader2Icon` while generating) inside `.renameForm`.
  - Prevents premature blur cancellation via `onMouseDown={(e) => e.preventDefault()}` on the button and form-level `onBlur` checking `!event.currentTarget.contains(event.relatedTarget)`.
  - Aborts in-flight generation on Escape/cancel, unmount, form submit, or manual input typing so late responses never overwrite user edits.
  - On non-empty suggestion, writes to the draft, focuses, and selects the input text.
- **`SessionRenameDialog`** (mobile touch rename and standalone rename):
  - Accepts optional `onSuggestTitle`.
  - Renders an inline-end `<Button>` (shared Web Shell UI primitive) beside `<Input>` with `SparklesIcon` / `Loader2Icon`.
  - Displays localized inline `role="alert"` errors when generation fails or returns `title: null`, clearing on edit/retry.
  - Aborts in-flight generation on close, submit, unmount, or manual input typing.
- **Capability & surface gating**:
  - `WebShellSidebar` enables AI title generation only when `capabilities.features` includes `'session_title_suggestion'`, `canRenameSession(session)` is true, and `session.sourceType !== 'qwen-live'`.
  - `StandaloneRecents` enables it when `capabilities.features` includes `'session_title_suggestion'`.
  - `ManagedSessionsPage` omits `onSuggestTitle`, keeping the button hidden.
- **Localization**: Add keys for button label, generating state, empty-history notice, transcript-too-large notice, and generic failure across all five Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).

## Acceptance Criteria

1. Core unit tests cover `extractSessionTitleInputs` (active history, compressed history, display text, mod prompts) and `tryGenerateSessionTitleFromHistory` (fast-model preferred, main-model fallback when opted in, strict `no_fast_model` when disabled, `no_model` when neither configured).
2. ACP bridge and ACP agent tests cover live-session suggestion, cold active/archived read-only suggestion without creating live sessions, 404/409/transcript-too-large semantics, and cancellation propagation.
3. Daemon route tests cover all three HTTP routes, including workspace trust boundaries, cross-workspace conflict rejection, no fallback to primary runtime, standalone top-level validation, and HTTP disconnect aborting the in-flight request.
4. SDK unit tests and public surface tests cover the new methods, capability, and exported types.
5. Web Shell component and sidebar tests verify desktop active/archived inline rename, blur-safe button click, mobile `SessionRenameDialog`, standalone rename, abort-on-manual-edit/cancel, capability gating, `qwen-live` / Managed exclusion, and locale parity across all 5 languages.
6. Build, typecheck, lint, formatting, capability-parity, telemetry-catalog, and TS file-size ratchet checks pass.

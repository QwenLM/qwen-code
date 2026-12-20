# Session External Records HTTP API (`POST /session/:id/external-records`)

[English](2026-12-15-session-external-records-http-api.md) | [简体中文](2026-12-15-session-external-records-http-api.zh-CN.md)

- **Status**: Implemented (Phase 1)
- **Date**: 2026-12-15
- **Related Issue**: #20768

## Problem Statement

When an embedding host or multi-tenant platform orchestrates turns against a remote agent across an account or trust boundary, `qwen serve` previously had no public HTTP endpoint to persist those externally orchestrated turns into the caller session's native JSONL transcript (`projects/<project>/chats/<sessionId>.jsonl`). Hosts had to maintain out-of-band sidecar files, breaking parity with JSONL backups, session export/import, search, telemetry/trace views, and next-turn main-model continuity.

`qwen-code` already contains the internal native persistence, replay, and context-injection primitives (`Session.appendExternalRecord`, `ChatRecordingService.recordExternalAgentRecordStrict`, `SESSION_EXTERNAL_RECORD_EXT_METHOD`, `createAgentRecordTranscriptUpdate`, and XML envelope formatters), but they were only reachable internally or behind `experimental.agentCollaboration`.

## Goals & Scope Boundaries

### Phase 1 (this change)

1. Expose `POST /session/:id/external-records` on `qwen serve` under standard session mutation authentication and ownership boundaries without requiring `experimental.agentCollaboration`.
2. Format `modelText` strictly server-side from validated, sanitized structured fields (rejecting raw caller-supplied `modelText`), with optional `includeInModelContext?: boolean` (default `true`).
3. Extend external record contracts and `createAgentRecordTranscriptUpdate` replay/SSE projection with bounded remote target/binding metadata (`remoteTarget`), timing/usage telemetry (`startedAt`, `endedAt`, `durationMs`, `usage`), `nativeSessionId`, `triggerRecordId`, `recordKey`, `recordId`, and the `'indeterminate'` terminal outcome.
4. Support brand-new sessions whose first record is a user-authored `agent_mention`: create the `.jsonl` file cleanly, project the prompt title sidecar, invalidate the session catalog, and fall back to `payload.displayText` in `SessionService.extractFirstPromptFromRecords` when no subtype-less user prompt exists yet.
5. Handle cold/unloaded sessions on disk cleanly under the existing session lifecycle gate without falling back to the primary runtime, and preserve mid-turn deferral (`deferred: true`) with live SSE confirmation carrying `recordKey` and `recordId` when flushed.
6. Advertise `session_external_records` in `/capabilities` and keep Managed session refusal explicit (`400 managed_session_unsupported`).

### Non-Goals (Deferred to Phase 2)

- Cross-account `daemon-link` v2 transport, gateway proxying, refreshable credentials, per-caller attribution, mid-turn streaming deltas, or `deliveryMode` options on `POST /session/:id/sub-sessions`.
- Managed session sink mappings for `agent_mention` / `agent_message`.

## Proposed Solution

### 1. HTTP Route & Ownership Boundary

- **Endpoint**: `POST /session/:id/external-records`
- **Auth & Trust**: Global daemon bearer auth + `mutate({ strict: true })` + explicit workspace trust check (`runtime.trusted === true`; untrusted workspaces return `403 untrusted_workspace`). No dependency on `experimental.agentCollaboration`.
- **Ownership Scope**: Live-session-owner first (`workspaceRegistry.resolveLiveSessionOwner`), falling back to persisted-workspace active transcript scan across registered active entries when cold.
  - Unknown session -> `404 session_not_found` (never falls back to primary).
  - Archived session -> `409 session_archived`.
  - Ambiguous owner across workspaces -> `500 ambiguous_session_owner`.
  - Unavailable / draining / transitioning / blocked runtime -> `503 workspace_runtime_unavailable`.
- **Cold-Session Restore**: When an active persisted session is found on disk (and not live), restore it inside `runOwnerActivity` and `archiveCoordinator.runSharedMany([sessionId], ...)` via `standaloneSessionService.resume` (internal conversation runtime) or `bridge.resumeSession` (workspace runtime), then append via `bridge.appendExternalRecord`. If a live session is reaped between lookup and append (`SessionNotFoundError`), verify active persistence in the same runtime and restore once.
- **Status Codes**:
  - `201 Created`: persisted immediately (`created: true`).
  - `200 OK`: idempotent replay for an existing `recordKey` (`created: false`).
  - `202 Accepted`: deferred while a main-model turn is active (`deferred: true`, `recordId: ""`).
  - `400 Bad Request`: invalid payload, raw `modelText` supplied (`raw_model_text_not_allowed`), or Managed session refusal (`managed_session_unsupported`).

### 2. Schema, Validation, and Server-Side Enveloping

- `SessionAgentRunStatus` / `SessionAgentTerminalStatus` adds `'indeterminate'` (mapped to `TASK_STATE_FAILED` in A2A).
- `AgentMentionRecordPayload` adds optional bounded `remoteTarget` (`{ targetKey, displayName, remoteSessionId?, remotePromptId?, workspaceCwd?, instanceLabel? }`) and `includeInModelContext?: boolean`.
- `AgentMessageRecordPayload` adds optional `startedAt`, `endedAt`, `durationMs`, `usage` (`{ inputTokens?, outputTokens?, totalTokens?, thoughtTokens?, cachedReadTokens? }`), and `includeInModelContext?: boolean`.
- Raw `modelText` is rejected at the HTTP boundary; the server constructs `modelText` with `formatAgentMentionModelText` / `formatAgentMessageModelText` and validates all bounds via `parseSessionExternalRecordParams`.
- When `includeInModelContext === false`, `Session.appendExternalRecord` skips `pendingExternalAgentContext`, and `session-api-history.ts` skips the record when rebuilding API history on resume/reload.

### 3. First-Turn Catalog & Title Support

- `ChatRecordingService.appendRecordStrict` honors `projectPromptTitle`, and `recordExternalAgentRecordStrict` enables it for user-authored `agent_mention` records (`author === undefined`), writing the `prompt` title sidecar so both the native catalog scanner and JS fallback see a non-empty preview.
- `SessionService.extractFirstPromptFromRecords` prefers any subtype-less user record and falls back to the first user-authored `agent_mention`'s `displayText` when none exists yet.
- `bridge.appendExternalRecord` and the HTTP route invoke `markSessionCatalogChanged()` when a new record is persisted.

### 4. Deferred Write Durability & Replay Parity

- `createAgentRecordTranscriptUpdate` accepts `recordKey?: string` and projects `recordId`, `recordKey`, `remoteTarget`, `nativeSessionId`, `triggerRecordId`, `startedAt`, `endedAt`, `durationMs`, `usage`, and `includeInModelContext` identically in live SSE emissions (`Session.ts`) and `/transcript` replay (`transcript-replay.ts`), mirrored in `@qwen-code/sdk-protocol` (`parseQwenAgentMessageMeta`).

## Risks & Trade-Offs

- **Untrusted workspace posture**: The route enforces `runtime.trusted === true` (including primary workspaces) and `mutate({ strict: true })` because external records write to transcript storage and can enter main-model context on the next turn.
- **Cold session warm lifetime**: Restoring a cold session via `bridge.resumeSession` leaves the resumed session subject to the daemon's standard idle reaper (matching `session-agents.ts`), avoiding repeated cold spawns when hosts write `agent_mention` followed shortly by `agent_message`.
- **Phase 2 independence**: Phase 1 is strictly record-only persistence and introduces no transport, link, or cross-account execution coupling that would constrain `daemon-link` v2.

## Validation Plan & Acceptance Criteria

- [x] `POST /session/:id/external-records` accepts idempotent (`recordKey`) `agent_mention` and `agent_message` records under standard session mutation auth, without requiring `experimental.agentCollaboration`.
- [x] Records persist in `projects/<project>/chats/<sessionId>.jsonl`, survive reload/resume, replay identically via `/transcript` and live SSE, and inject into next-turn main-model context when `includeInModelContext !== false` (and omit when `false`) without starting an extra main-model turn.
- [x] A brand-new session whose first record is a user-authored `agent_mention` creates its JSONL file, lists with a non-empty preview/title, and remains resumable.
- [x] Bounded `remoteTarget` (`agent_mention`) and timing/usage/`indeterminate` (`agent_message`) fields are validated, persisted, and projected identically in `createAgentRecordTranscriptUpdate` and `parseQwenAgentMessageMeta`.
- [x] Mid-turn deferral (`deferred: true`) preserves tool-call adjacency, flushes with SSE notification carrying `recordKey` and `recordId`, and cold sessions on disk append safely without duplication on retry.
- [x] `/capabilities` advertises `session_external_records` and Managed session refusal (`managed_session_unsupported`) is covered by tests.

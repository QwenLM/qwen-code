# AI Native Event Inbox Copilot — Slice C3: Guarded Action Executor & Audit/Undo Ledger

[English](inbox-agent-copilot-executor.md) | [简体中文](inbox-agent-copilot-executor.zh-CN.md)

**Status:** Implemented in Slice C3 (`packages/cli/src/serve/inbox/executor.ts`); HTTP route wiring, SDK transport, and Web Shell UI integration remain in downstream slices.

## Problem Statement and Scope

The existing Inbox Agent (`packages/cli/src/serve/inbox/triage.ts`) is strictly read-only: it groups events and recommends next steps, but operators still execute every archive or follow-up action manually. Introducing executable actions directly into the inbox raises strict safety requirements: clients must never forge arbitrary prompts or target sessions, stale planning snapshots must not trigger out-of-date mutations, active PR watches must not be collided with, and reversible session archives must be auditable and undoable across daemon restarts.

Slice C3 delivers a pure, dependency-injected execution engine and audit/undo ledger in `packages/cli/src/serve/inbox/executor.ts` with collocated unit tests in `packages/cli/src/serve/inbox/executor.test.ts`.

### Out of Scope

- Event collection, triage planning, and playbook prompt authoring (`events.ts`, `collector.ts`, `triage.ts`, `conversation.ts`)
- HTTP route registration (`routes/inbox-agent.ts`, `server.ts`)
- TypeScript SDK and Web Shell UI components (`packages/sdk-typescript`, `packages/web-shell`)

## Contract and Wire Types

`executor.ts` exports the shared wire types consumed by downstream HTTP and SDK layers:

- `InboxExecutableActionKind`: `'archive_session' | 'dispatch_playbook'`
- `InboxActionCandidate`: server-issued executable candidate carrying `actionId`, `kind`, `workspaceId`, `sessionId`, `eventId`, `eventVersion`, optional `mergedEvents` (up to 16 consolidated sibling `{ eventId, eventVersion }` pairs), optional `playbookId` / `promptText` / PR-scoped `watchKey`, `title`, `reason`, and `issuedAt`
- `InboxAuditStatus`: `'succeeded' | 'skipped_stale' | 'skipped_busy' | 'skipped_watching' | 'failed' | 'undone'`
- `InboxAuditEntry`: recorded outcome carrying `executionId`, `actionId`, `kind`, `workspaceId`, `sessionId`, `eventId`, `eventVersion`, `title`, `status`, optional sanitized `detail`, `executedAt`, optional `undoneAt`, and `canUndo`
- `InboxExecutorDeps<TRuntime>`: injected runtime resolution, per-event version validation, live idle probe, PR watch probe, archive/unarchive/dispatch callbacks, optional `auditFilePath`, clock `now`, and bounds (`candidateTtlMs`, `maxCandidates`, `maxAuditEntries`)
- `InboxExecutionError`: typed error carrying an HTTP-aligned `status` code (`400`, `403`, `404`, `409`, `502`)

## Design Decisions and Safety Invariants

### 1. Server-Issued Capability Candidates (`registerCandidates`)

- Candidates are registered exclusively on the server and stored in a bounded in-memory `Map` (default `maxCandidates = 500`, `candidateTtlMs = 30 * 60 * 1000`).
- Validation is atomic across the input batch: `actionId`, `workspaceId`, `sessionId`, `eventId`, `eventVersion`, `issuedAt`, `title`, `reason`, and `kind` are verified before mutating internal state. `workspaceId` and `sessionId` disallow NUL (`\0`) so composite lock keys cannot collide. `dispatch_playbook` requires a non-empty `promptText`.
- Validated candidates (including `mergedEvents` arrays) are defensively cloned so subsequent caller mutations cannot alter stored fields. Expired candidates are pruned first; beyond `maxCandidates`, candidates from strictly older analyses (`issuedAt < newestIssuedAt`) are evicted oldest-first so a large single planning batch never self-evicts its own candidates, subject to a hard safety ceiling of `Math.max(maxCandidates * 4, 2000)` entries.
- `execute()` accepts only `{ actionIds, confirmed }` — clients can never supply `promptText`, `workspaceId`, `sessionId`, or `kind`.

### 2. Explicit Confirmation, Deduplication, and Atomic Consumption (`execute`)

- Rejects with `InboxExecutionError(400)` if `confirmed !== true`, `actionIds` is empty, `actionIds.length > 100`, or any `actionId` is invalid — without consuming any candidates.
- Deduplicates `actionIds` while preserving request order.
- Each `actionId` is looked up and atomically removed from the candidate map before any `await` so replays or overlapping clicks cannot double-execute.
- Missing or expired candidates (`now() - issuedAt >= candidateTtlMs`) record and return `status: 'skipped_stale'`, `detail: 'Action expired or already executed'`, `canUndo: false` without aborting sibling actions in the batch.

### 3. Per-Target In-Flight Lock and Re-Verification Sequence

- Active executions and undos hold a per-target lock keyed by `${workspaceId}\0${sessionId}`. Overlapping operations targeting the same `(workspaceId, sessionId)` immediately yield `skipped_busy` (for `execute`) or `InboxExecutionError(409)` (for `undo`) without blocking unrelated sessions or workspaces.
- Inside the lock, every action re-verifies live state in strict order:
  1. **Trusted workspace check**: `getTrustedRuntime(workspaceId)` must return a runtime; never falls back to a primary runtime. Missing/untrusted workspace records `status: 'failed'`, `detail: 'Workspace unavailable or untrusted'`.
  2. **Per-event optimistic lock**: `isEventVersionCurrent(ref.eventId, ref.eventVersion)` must return `true` for both the primary `(eventId, eventVersion)` and every entry in `mergedEvents`. Any changed event records `status: 'skipped_stale'`, `detail: 'Event changed since planning'` without impacting sibling actions in the batch.
  3. **Live idle check**: `await isSessionIdle(runtime, sessionId)` must return `true`; non-idle records `status: 'skipped_busy'`, `detail: 'Session is no longer idle'`; probe throws fail closed as `status: 'failed'`.
  4. **PR watch collision check (`dispatch_playbook` only)**: `await hasActivePrWatch(runtime, sessionId, candidate.watchKey)` must strictly return `false` (checking the target PR watch key when provided for PR-attention playbooks, or any active watch on the session otherwise). Both `true` (`'Active PR watch owns this session'`) and `undefined` / thrown errors (`'PR watch status unavailable'`) fail closed with `status: 'skipped_watching'`.
  5. **Action dispatch & deterministic idempotency**: `dispatch_playbook` passes `idempotencyKey = 'inbox:' + sha256(JSON.stringify([workspaceId, sessionId, eventId, eventVersion, playbookId ?? '', promptText, ...(sortedMergedRefs.length > 0 ? [sortedMergedRefs] : [])]))` (where `sortedMergedRefs` encodes `${eventId}@${eventVersion}` for each entry in `mergedEvents`) to `dispatchPrompt`; `archive_session` calls `archiveSession`.
  6. **Sanitized audit recording**: `detail` strips stack frames and control characters and is capped at 200 characters; thrown dependency errors never echo raw provider messages or stack traces. `canUndo` is `true` exclusively when `kind === 'archive_session' && status === 'succeeded'`.

### 4. Guarded Undo (`undo`) and Immutable Audit Ledger (`listAudit`)

- Only the newest completed `archive_session` per `(workspaceId, sessionId)` may retain `canUndo: true`: when a newer `archive_session` succeeds for the same target, any earlier `canUndo: true` `archive_session` entries for that `(workspaceId, sessionId)` are demoted to `canUndo: false` before persisting, so undoing a stale archive entry cannot reverse a later archive instance. `restoreAudit` enforces the same single-undoable-archive-per-target invariant when loading persisted ledgers.
- `undo(executionId)` validates that the entry exists (`404`), has `kind === 'archive_session'` (`400`), is not already undone or non-undoable (`409`), and is not currently undergoing undo (`inFlightUndos`, `409`).
- Acquires both `inFlightUndos` and the per-target lock `${workspaceId}\0${sessionId}`, re-verifies `getTrustedRuntime(workspaceId)` (`403`), and invokes `unarchiveSession(runtime, sessionId)`.
- Only on `{ ok: true }` does the entry transition to `status: 'undone'`, `canUndo: false`, `undoneAt: now()`, followed by atomic persistence. Failed unarchive attempts leave `status: 'succeeded'` and `canUndo: true` intact so operators can retry.
- `listAudit()` returns newest-first shallow copies bounded to `maxAuditEntries` (default `200`).

### 5. Private 0600 Persistence and Fail-Closed Restoration

- When `auditFilePath` is configured, updates persist via `atomicWriteFileSync` with `{ mode: 0o600, forceMode: true, noFollow: true }` after creating the parent directory with `0o700`.
- On construction, `restoreAudit` opens `auditFilePath` through `openSyncNoFollow(filePath, { nonBlocking: true })`, verifies via `fstatSync` that it is a regular file `<= 1 MiB` with `uid === process.getuid()` and no group/other permission bits (`!(stat.mode & 0o077)` on non-Windows), validates every entry with a strict Zod schema (including `canUndo` invariants), and deduplicates by `executionId`.
- Symlinks, over-permissive files, oversized files, malformed JSON, and tampered entries fail closed to an empty in-memory ledger without crashing startup; the next write atomically replaces the file at `0o600` without following symlinks.

## Risks and Constraints

- **Persistence degradation**: If disk writes fail (e.g., `ENOSPC`), persistence errors are swallowed so already-completed side effects are not misreported as execution failures and sibling batch results are preserved in memory.
- **Process-local locks**: `inFlightTargets` and `inFlightUndos` serialize overlapping requests within one daemon process; downstream session bridges (`archiveSession`, `dispatchPrompt`) must continue enforcing `requireIdle` and `idempotencyKey` at the runtime layer.
- **Cross-restart candidate loss**: Executable candidates live strictly in memory and expire after `candidateTtlMs`; after a daemon restart, clients re-triage to obtain fresh candidates while the audit ledger (including `archive_session` undo eligibility) survives via `auditFilePath`.

## Validation Plan and Acceptance Criteria

Verified in `packages/cli/src/serve/inbox/executor.test.ts`:

1. Unconfirmed (`confirmed !== true`), empty, malformed, and `> 100` batches throw `InboxExecutionError(400)` without consuming candidates; duplicate `actionIds` deduplicate in request order.
2. Forged, unknown, expired, evicted, and replayed `actionIds` return `skipped_stale` without aborting sibling actions; caller mutation and forged client request fields cannot alter server-issued candidate parameters.
3. Per-event optimistic lock isolates stale events: a 2-action batch with 1 changed event returns `[skipped_stale, succeeded]`.
4. Untrusted workspace returns `failed`; non-idle session returns `skipped_busy`; active (`true`), unreadable (`undefined`), and throwing `hasActivePrWatch` probes all fail closed to `skipped_watching` for `dispatch_playbook` while `archive_session` skips PR watch probing.
5. Per-target lock rejects overlapping executions on the same `(workspaceId, sessionId)` with `skipped_busy` while unrelated sessions and workspaces proceed concurrently without blocking.
6. `dispatchPrompt` receives the exact deterministic `inbox:<sha256>` idempotency key; failure details strip stack traces and never exceed 200 characters.
7. `archive_session` sets `canUndo: true` and demotes any earlier `canUndo: true` archive entry for the same `(workspaceId, sessionId)` (including on `restoreAudit`), `undo(executionId)` calls `unarchiveSession` and transitions to `undone` + `canUndo: false`, concurrent/repeated/demoted undos reject with `409`, `dispatch_playbook` undo rejects with `400`, and failed unarchive preserves `canUndo: true`.
8. `auditFilePath` persists with mode `0o600`, restores cleanly across restarts (including cross-restart undo), enforces `maxAuditEntries`, and fails closed on corrupt JSON, tampered schemas, `0o644` permissions, and planted symlinks without modifying symlink targets.

## Open Questions

None for Slice C3. Downstream Slice C4 wires `createInboxActionExecutor` into `/daemon/inbox/agent` routes behind primary daemon credential gates.

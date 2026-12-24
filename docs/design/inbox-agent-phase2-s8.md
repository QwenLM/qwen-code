# Inbox Agent phase 2 S8: behavior episode ledger, live capture hooks, and opt-in backfill

[English](inbox-agent-phase2-s8.md) | [简体中文](inbox-agent-phase2-s8.zh-CN.md)

Status: implemented on branch `pr/inbox-p2-1-episodes` based on `origin/main` (`883c8cf71429`), bundled with the Phase 2 S0 shared contract. Daemon route/event wiring is intentionally deferred to V2-P2 to preserve disjoint slice write boundaries.

## Scope

Implements Slice S8 of the [Phase 2 shared contract](inbox-agent-phase2.md):

1. **Operator-only `serve.inboxAgent.learning` settings extension**:
   - `packages/settings/src/config/serve-inbox-agent-schema.ts` and regenerated `packages/vscode-ide-companion/schemas/settings.schema.json`.
   - Adds optional `learning` (`z.strictObject`) with defaults `{ enabled: false, maxEpisodes: 2000, retentionDays: 90, minPatternSupport: 5, minAgreementRate: 0.8 }` via `DEFAULT_INBOX_AGENT_LEARNING` and `resolveInboxAgentLearningSettings(...)`.
   - Enforces bounds: `maxEpisodes` integer `1..10000`, `retentionDays` integer `1..365`, `minPatternSupport` integer `>= 3`, `minAgreementRate` finite number in `[0.5, 1.0]`, and rejects unknown fields.
   - `DEFAULT_INBOX_AGENT_SETTINGS` intentionally omits `learning` so Phase 1 configurations and strict Phase 1 SDK validators remain 100% compatible.
2. **Private single-writer `InboxEpisode` ledger and live capture recorder**:
   - `packages/serve/src/inbox/episode-store.ts`.
   - Persists `{ version: 1, episodes }` outside project roots (resolved alongside the daemon private inbox audit file via `resolveInboxEpisodesFilePath`) using `0700` parent directory and `0600` atomic no-follow writes (`atomicWriteFileSync(..., { mode: 0o600, forceMode: true, noFollow: true })`).
   - Load path opens with `O_NOFOLLOW` + non-blocking check, verifying regular single-link file, owner UID, `mode & 0o077 === 0`, bounded size, schema validity, and unique IDs/dedup keys.
   - Enforces the exact 19-field S0 `InboxEpisode` schema. `sanitizeInboxEpisodeSummary` strips Unicode control characters (`\p{Cc}`), collapses whitespace to a single line, redacts common credential literals, and truncates to `<= 256` Unicode code points.
   - Automatic eviction by `retentionDays` and `maxEpisodes` uses one total order: oldest `recordedAt` first; at equal timestamps backfill records precede live records, live ties use FIFO `seq`, and backfill ties use a deterministic dedup-key order so replays retain the same sample. The serialized store is also capped at 16 MiB UTF-8 before atomic replace: each row is first checked together with the JSON envelope against the limit, and a row that cannot fit rejects the write before any eviction while preserving the previous readable file; otherwise oldest rows are evicted in the same total order until it fits. Read paths hide expired records without mutating disk.
   - Deterministic `(source, workspaceId, correlationKey, recordedAt)` deduplication key guarantees idempotent inserts.
   - Immediate visibility filtering on workspace revocation (`visible(workspaceId)` checked on every read; scoped queries for invisible workspaces return `403`).
   - Opaque keyset cursor pagination (`v1:<base64url>`) sorted by `(recordedAt desc, id desc)`, default limit `25`, max `100`.
   - Supports per-workspace or global `clear(workspaceId?)`.
   - Side-effect-free live capture recorder (`createInboxEpisodeRecorder`) exposing `recordLive`, `recordCaseDecision`, `recordExecutorAction`, and `recordCaseOutcome`: zero disk writes when `learning.enabled === false` or workspace is unauthorized, and all write errors are caught and routed to `onError` so core execution is never disrupted.
3. **Explicit opt-in historical backfill**:
   - `packages/serve/src/inbox/episode-backfill.ts`.
   - Runs only on explicit invocation with strict payload validation: unique non-empty `workspaceIds`, `sinceDays` (`1..90`), `maxSessions` (`1..200`), rejecting unknown fields (`400`).
   - Fails closed (`403`, zero reads/writes) if `learning.enabled === false` or any requested workspace is unauthorized, untrusted, internal (`live-conversation`), or has a closed generation guard. Learning enablement is re-checked after each async workspace repo resolution and before scanning session metadata, so disabling learning mid-resolution aborts before any sidecar read.
   - Strictly read-only scan of three allowlisted metadata sources inside trusted runtimes:
     1. Existing session PR sidecars (`*.pr.json` in `active`/`archived`, `O_NOFOLLOW`, allowlisted fields only — never reads `latestComment` bodies, `.jsonl` chat transcripts, or `.env` files; optional canonical repo URL matching prevents cross-project `chatsDir` collisions). Review-only bindings (`source: 'review'`) are excluded before classification, matching the realtime inbox. Within one backfill batch, candidates sharing the same deduplication key prefer explicit `developer` evidence over `role=review`/`verify` or legacy source-less bindings regardless of sidecar modification order, without changing `maxSessions` selection semantics. Before `maxSessions`, each sidecar's workspace ownership is checked only against the independent `.cwd.json` metadata sidecar and project hash; chat transcripts are never opened for ownership. Mismatched owners are skipped. Owners without `.cwd.json` are imported only when a complete wiring-provided workspace directory registry (`listWorkspaceDirectories`) — every registered entry carrying an explicit `sessionRuntimeBaseDir` whose active chats directory and existing archived chats directory resolve to filesystem identities (device/inode, or canonical path fallback when inode identity is unavailable) — proves the candidate file's actual containing-directory identity belongs to a single registered workspace, is registered for the candidate workspace, and the candidate file's identity is unique within the request; case-insensitive or symlinked directory aliases (including archive directories symlinked across workspaces) are treated as shared, ambiguous shared chats directories are skipped for combined and split requests alike, and unowned sidecars are skipped when the registry is absent, empty, incomplete, or cannot resolve its runtime directories or filesystem identities.
     2. Existing private inbox audit log (`auditFilePath`, `O_NOFOLLOW` + owner/mode checks), read up to the executor's computed audit snapshot bound (`DEFAULT_INBOX_AUDIT_FILE_BYTES`, 6,553,600 bytes at the default caps) rather than a smaller local cap. Audit entries do not persist the originating event kind; `archive_session` maps to neutral `turn_completed` with no `merged` signal (an archive receipt does not prove a PR merged) and `dispatch_playbook` maps to `pr_attention`. Manual archive successes map to `manual_archive`, autopilot archive successes map to `humanAction: 'none'` with `outcome: 'completed'`, and confirmed undos remain `undo`/`reverted`. Confirmed undo tombstones from `suppressions` take precedence over stale `entries` copies, records are deduplicated by `(workspaceId, executionId)`, and `pending` undo intents are ignored so unconfirmed undos are never imported as successes. A case undo tied to an archive intent receipt id matching an audit `archive_session` undo execution id for the same workspace keeps the attributable case record and skips the duplicate audit undo; audit-only undos still import. Both sources assign the same deterministic episode id derived from `(workspaceId, executionId)`; the store only lets an attributable case undo (with `caseId`) replace an unattributed audit undo, while an existing case undo is retained on repeat scans. Audit archive undos that arrive after a case undo is already stored (for example when the case journal later becomes unreadable, over limit, or skipped for context overwrite) reuse that id and are skipped, so no duplicate undo is added; consuming a case receipt also marks the `(workspaceId, executionId)` key as seen so stale same-key archive `entries` copies cannot re-import as successes.
     3. Existing private case journal (`caseFilePath`, `O_NOFOLLOW` + owner/mode checks), extracting operator feedback (`accept`/`reject`/`redirect`/`defer`/`cancel`/`undo`) and `readonly_diagnosis_ready` milestones. Only PR-correlated rows are imported: the journal does not persist an authoritative event kind for other correlations, so non-PR rows are skipped instead of being misclassified as `turn_errored`. Feedback is imported only when its `decisionId` matches the current decision snapshot; when the case store clears the current decision on `redirect` or non-terminal `undo` replan, feedback for the latest cleared decision is still attributed through the last `decisionId` recorded in history, resolving action from intents and keeping cleared `policyIds` empty. For both current and cleared decisions, history is inspected from the first appearance of the attributed decision id; if any later event ingest overwrote the case context (`evidence`, `review_required`, `human_review`, `pr_ready_to_merge`, `pr_merged_cleanup`), the row's feedback and milestones are skipped rather than mixed with the new title, summary, or signals. Milestones require the current decision snapshot and no context overwrite. Operator `accept` feedback maps to `completed` consistently with realtime decision capture, regardless of whether the case has reached its terminal state yet.
   - Deduplicates idempotently via `(source, workspaceId, correlationKey, recordedAt)` and returns `{ scannedSessions, addedEpisodes, skippedDuplicates }`. Idempotency is timestamp-stable: open-PR candidates record `activity.observedAt` as `recordedAt`, so if a daemon refresh advances the sidecar observation timestamp between runs, the same PR yields a new episode (event-sampling semantics bounded by retention and capacity); merged PR sidecars use a merged-state correlation identifier in addition to stable timestamps (falling back to `createdAt`), so a merged event coexists with an earlier open attention event for the same PR even when refresh preserves the old activity timestamp and still deduplicates across repeated backfills; audit entries and case feedback use stable timestamps and deduplicate across repeated backfills.
4. **Focused HTTP control-plane route module**:
   - `packages/serve/src/routes/inbox-agent-learning-episodes.ts`.
   - Registers:
     - `GET /daemon/inbox/agent/learning/episodes`
     - `POST /daemon/inbox/agent/learning/backfill`
     - `DELETE /daemon/inbox/agent/learning/episodes`
   - Every route applies `Cache-Control: no-store`, `strictGate`, primary daemon credential gate, strict query/body validation (`400`), live workspace visibility/authorization checks (`403`), and sanitized `503` error responses.

## Out of scope (deferred to V2-P2 and parallel slices)

- Wiring into `server.ts`, `daemon-agent.ts`, `case-store.ts`, `executor.ts`, `case-execution.ts` (deferred to V2-P2).
- `knowledge.ts`, `policy.ts`, `packages/sdk-typescript/`, and `packages/web-shell/` (owned by S9–S12 / SDK & UI slices).

## Wiring interfaces for V2-P2

- `packages/settings/src/config/serve-inbox-agent-schema.ts`:
  - `DEFAULT_INBOX_AGENT_LEARNING`, `inboxAgentLearningSchema`, `resolveInboxAgentLearningSettings`, `InboxAgentLearningSettings`
- `packages/serve/src/inbox/episode-store.ts`:
  - `resolveInboxEpisodesFilePath(auditFilePath)`
  - `createInboxEpisodeStore({ file, visible, learning, now? })`
  - `createInboxEpisodeRecorder({ store, learning, visible, now?, onError? })`
  - `sanitizeInboxEpisodeSummary`, `computeInboxEpisodeDedupKey`, `inboxEpisodeSchema`, `InboxEpisodeError`
- `packages/serve/src/inbox/episode-backfill.ts`:
  - `createInboxEpisodeBackfill({ store, learning, isWorkspaceAuthorized, resolveTrustedRuntime, resolveWorkspaceRepoUrl?, listWorkspaceDirectories?, auditFilePath?, caseFilePath?, now? })` — `resolveTrustedRuntime` must return the same object reference for a workspace across awaits; the mid-scan revocation check compares object identity. `listWorkspaceDirectories()` must supply the complete registered workspace directories with explicit `sessionRuntimeBaseDir` for every entry; it is used both to detect shared chats directories and to confirm a unique matching workspace entry, and sidecars lacking `.cwd.json` are skipped fail-closed when the registry is absent, empty, incomplete, or unresolvable.
  - `inboxEpisodeBackfillRequestSchema`
- `packages/serve/src/routes/inbox-agent-learning-episodes.ts`:
  - `registerInboxAgentLearningEpisodeRoutes(app, { runtimeToken?, strictGate, store, backfill, isWorkspaceVisible })`

## Verification

Verified locally via unit and Express route tests, full workspace build, `generate:settings-schema` drift check, typecheck, prettier/oxlint/eslint, and `ts-file-size-ratchet`. Production daemon wiring and live end-to-end verification remain covered by V2-P2.

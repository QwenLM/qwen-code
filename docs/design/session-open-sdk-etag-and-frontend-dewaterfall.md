# Session Open Performance (Slice S3): SDK ETag Caching & Frontend Request De-Waterfalling

> **Languages**: English | [中文](./session-open-sdk-etag-and-frontend-dewaterfall.zh-CN.md)

## Background & Problem Statement

Production telemetry collected from the local daemon (`v0.30.6`, 1,170 successful `POST /session/:id/load` openings) identified four client/SDK root causes contributing to slow session open latency (end-to-end `POST /load` → first `GET /transcript`: P50 1.40s, P95 4.71s, Max 16.5s) and HTTP/1.1 connection contention:

1. **Zero 304 reuse on transcript and turn-index reads**: Although the daemon routes already emit ETag validators and return `304 Not Modified`, `DaemonClient.getSessionTranscriptPage`, `DaemonClient.getSessionTurnIndexPage`, and their workspace-scoped equivalents in `packages/sdk-typescript/src/daemon/DaemonClient.ts` did not pass `conditionalGet: true`. Across 4,567 observed requests, `304` hits were `0`. Meanwhile `DaemonEtagCache` enforced only an entry-count limit (`64`), creating unbounded heap risk if large transcript pages were cached directly.
2. **Duplicate `GET /turn-index` on 93.2% of session opens**: `createDaemonTurnNavigationStore` issued an initial `refreshHead()` upon client binding (`configure`) and then unconditionally called `refreshHead()` a second time when the SSE stream emitted `replay_complete` / `session.replay_complete`, causing 903 of 969 opens to send 2–4 `GET /turn-index` requests within 3 seconds.
3. **Redundant `GET /session/:id/artifacts` on 91% of session opens**: `POST /session/:id/load` already embeds the authoritative `restoredArtifacts` snapshot for the loaded session, yet `useSessionArtifacts` immediately triggered `actions.loadArtifacts()` once connected even when no SSE catch-up or live artifact signal had occurred.
4. **HTTP/1.1 6-connection head-of-line blocking**: Immediately after `POST /load` resolved, the provider and mounted hooks fanned out 10–22 concurrent requests (`providers`, `supported-commands`, `git`, `goal`, `sources`, `tasks`, `attachments`, `pending-prompts`, `mid-turn-messages`, etc.) on the same origin, starving core first-screen `GET /transcript` (observed P50=273ms, P95=682ms, Max=4,092ms).

## Goals

- Enable conditional GET (`ETag` / `If-None-Match` → `304`) for both root and workspace-scoped `getSessionTranscriptPage` and `getSessionTurnIndexPage`, guarded by byte-budgeted LRU eviction in `DaemonEtagCache`.
- Eliminate redundant `replay_complete` `GET /turn-index` refreshes during clean initial session opens while preserving refresh semantics for reconnects, live turns, compactions, bookmark mutations, and failed initial reads.
- Reuse load-embedded `restoredArtifacts` on initial session connect when no catch-up or live artifact change occurred, while still fetching on SSE artifact updates, reconnect catch-up, missing/mismatched snapshots, and explicit `refresh()`.
- Introduce a lightweight, cancellable session-open scheduler (`session-open-scheduler.ts`) that prioritizes core first-screen requests (`GET /transcript`, SSE `GET /events`, `GET /context`) and user/active-turn actions over read-only auxiliary metadata and side-panel queries, and cancels stale queued work on session switch or unmount.

## Non-Goals

- No changes to daemon/server routes, ACP bridge, core transcript indexing, or HTTP/2 transport (`packages/cli/**`, `packages/acp-bridge/**`, `packages/core/**`, `packages/serve/**` are untouched).
- No changes to `MessageList.tsx` underfill pagination semantics (audited and confirmed already guarded by `olderHistoryLoadInFlight` and `lastUnderfillAutoLoad` with strict existing scroll tests).
- No deferral of user-initiated actions, permission responses, active-prompt recovery, or steady-state reads after the short open burst window.

## Design Decisions

### 1. Byte-Bounded `DaemonEtagCache` & Transcript/Turn-Index `conditionalGet`

- **Defaults**: `DEFAULT_ETAG_CACHE_MAX_ENTRIES = 64`, `DEFAULT_ETAG_CACHE_MAX_BYTES = 16 MiB`, `DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES = 4 MiB`. `DaemonEtagCache`'s constructor accepts either a numeric `maxEntries` (preserving full backward compatibility) or `{ maxEntries?, maxBytes?, maxEntryBytes? }`.
- **Zero-allocation iterative size estimation**: `estimateEntryBytes(key, etag, value, limit)` estimates heap cost iteratively (no recursion limit risk, cycle-safe via a `Set`, short-circuiting as soon as `total > limit`) before cloning.
- **Oversized entry handling**: Before storing, any existing entry for `key` is removed so stale validators are never retained when a response grows past `Math.min(maxEntryBytes, maxBytes)`. Oversized responses skip `structuredClone` and caching without evicting unrelated cached entries.
- **LRU eviction & isolation**: `currentBytes` is updated exclusively through centralized delete/set/clear paths; `304` touches refresh LRU order and update byte accounting if the server returns a refreshed `ETag`. Callers always receive `structuredClone`d payloads on `304` without invoking `res.json()`.
- **Cache keys**: `DaemonClient.getSessionTranscriptPage`, `DaemonClient.getSessionTurnIndexPage`, `DaemonWorkspaceClient.getSessionTranscriptPage`, and `DaemonWorkspaceClient.getSessionTurnIndexPage` enable `conditionalGet: true`. Cache keys naturally incorporate transport mode, base URL, workspace selector (`/workspaces/:workspace/...`), session ID, and serialized query parameters, while auth tokens are isolated per `DaemonClient` instance.

### 2. `turn-navigation-store` Initial `replay_complete` Deduplication

- Track `initialHeadCoversReplay` per active client binding, set to `true` only when `configure()` initiates an initial `refreshHead()` (and NOT on `resumeSkippedRefresh` after a fresh empty session).
- On `replay_complete` / `session.replay_complete`: if `initialHeadCoversReplay && !headRetryPending`, consume the one-shot flag (`initialHeadCoversReplay = false`) and skip the redundant `refreshHead()`. Any subsequent `replay_complete` (e.g., SSE reconnect or `streamSuspended` resume) refreshes normally.
- **Invalidation conditions** (all clear `initialHeadCoversReplay = false` so `replay_complete` refreshes):
  - Any initial `refreshHead()` error (both retryable and non-retryable, via `handleIndexError`).
  - Any non-passive SSE event (anything outside `connected`, `heartbeat`, `ping`, `session_snapshot`), including live turn updates, compactions, bookmarks, rewinds, and deletions.
  - Local prompt admission/removal (`recordPromptAdmitted`, `recordPromptRemoved`) or `toggleBookmark()`.
  - Session reset, chain reset, disconnect, or `skipInitialRefresh`.
- **Pre-configure race guard**: `handleSessionEvent(type, eventOwner?)` accepts an optional owner token (passed by `DaemonSessionProvider`). Because `turnNavigationStore.configure()` is deferred by 2 animation frames, an initial `replay_complete` (or non-passive event) arriving before `configure()` is recorded in a `WeakSet<object>` (`preConfigureReplayOwners`) so `configure()` clears `initialHeadCoversReplay` and does not swallow a later reconnect `replay_complete`. Foreign-owner events are ignored for the currently bound session.

### 3. `useSessionArtifacts` Load-Embedded Snapshot Reuse

- Track `artifactSyncStateRef` keyed by `(sessionKey, owner)` with `needsLiveFetch` initialized to `catchingUp`.
- When connected (`isConnected && !catchingUp && supportsArtifacts && !artifactsProvider`), an authoritative load snapshot is present (`restoredArtifactsSessionId === sessionId && restoredArtifacts !== undefined`, including empty `[]`), and `!needsLiveFetch`:
  - Seed the session cache with `restoredSnapshot` and `hydratedOwner = owner` (without overwriting if `owner` was already live-hydrated) and skip the automatic initial `actions.loadArtifacts()` call.
- `needsLiveFetch` is set to `true` whenever `catchingUp` becomes `true` (including on initial mount or later reconnect) or when `artifactsVersion` increments (even while `!isConnected` or `catchingUp`), guaranteeing a live `actions.loadArtifacts()` fetch once ready. Explicit `refresh()` always queries the daemon.

### 4. Session-Open Request Prioritization (`session-open-scheduler.ts`)

`createSessionOpenScheduler` partitions session-open work into three tiers without altering steady-state behavior or synchronous unit-test assumptions:

| Tier                                            | Requests                                                                                                                                                                                                                                       | Scheduling Policy                                                                                                                                                                                                                                                                                                                                    |
| :---------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tier 0 (Core / Interactive)**                 | `POST /load`, initial/pagination `GET /transcript`, SSE `GET /events`, `GET /context`, user mutations, permissions, active-turn recovery (`getPendingPrompts` / `getMidTurnMessages` when `hasActivePrompt`), explicit non-silent `getTasks()` | Never deferred; execute immediately.                                                                                                                                                                                                                                                                                                                 |
| **Tier 1 (Initial Workspace/Session Metadata)** | `workspaceProviders`, `supportedCommands`, `workspaceGit`, `goal` (`scheduleInitialMetadata`)                                                                                                                                                  | When `initialPage === 'pending'` (core `GET /transcript` required for first screen), yield until `endCoreTranscript()` or `coreGateTimeoutMs` (default `150ms`). When no core transcript is pending, execute synchronously with zero extra microtask hops.                                                                                           |
| **Tier 2 (Read-Only Side-Panel Queries)**       | `listSources`, `getTasks({ silent: true })`, `listAttachments`, idle `getPendingPrompts`, idle `getMidTurnMessages` (`wrapSessionActionsForOpenScheduling`)                                                                                    | During the open burst window (`openWindowMs = 400ms`), yield 1 animation frame (or `setTimeout(0)` fallback), also wait if a core transcript fetch is active (including `MessageList` underfill loads via `beginCoreTranscript`), and drain with `maxConcurrentAuxiliary = 2`. Once `openWindowMs` elapses, enters `'steady'` phase with zero delay. |

- **Cancellation**: Switching sessions (`beginOpen(nextOwner)`), teardown (`cancelOwner`), or unmount (`cancelAll`) immediately cancels queued Tier-1 callbacks (skipped cleanly) and queued Tier-2 promises (resolving `undefined` for `getMidTurnMessages`, rejecting with `AbortError` for other queries) before invoking any network request. Per-request `AbortSignal`s cancel individual queued tasks cleanly.
- **Thin provider wiring**: `DaemonSessionProvider.tsx` stays within the diff-scoped file-size budget (`+17` net lines), delegating scheduling logic to `session-open-scheduler.ts`.

## Constraints & File Boundaries

- Modified/added production files are strictly scoped to `packages/sdk-typescript/src/daemon/` (`etag-cache.ts`, `DaemonClient.ts`) and `packages/web-shell/client/` (`turn-navigation-store.ts`, `useSessionArtifacts.ts`, `session-open-scheduler.ts`, minimal wiring in `DaemonSessionProvider.tsx`).
- Oversized production files (>5,000 lines) remain strictly within budget: `DaemonClient.ts` (`+1` net line) and `DaemonSessionProvider.tsx` (`+17` net lines), passing `scripts/ts-file-size-ratchet.mjs` with 0 errors and 0 warnings.
- New tests live in dedicated topic files (<1,000 lines each) without growing large existing test files.

## Acceptance Criteria

1. `DaemonEtagCache` enforces default `16 MiB` total / `4 MiB` per-entry byte budgets with LRU eviction, skips oversized entries without evicting unrelated keys or leaving stale same-key validators, and preserves exact `totalBytes` across all transitions.
2. Root and workspace-scoped `getSessionTranscriptPage` and `getSessionTurnIndexPage` send `If-None-Match`, return isolated clones on `304` without invoking `res.json()`, and isolate keys across query parameters, workspace selectors, and auth clients.
3. `turn-navigation-store` issues a single `GET /turn-index` on clean initial open even when `replay_complete` arrives in-flight or post-settle, while refreshing on reconnects, pre-configure replay races, live turns, compactions, bookmarks, and initial read failures.
4. `useSessionArtifacts` issues `0` initial `GET /artifacts` requests when authoritative `restoredArtifacts` (non-empty or `[]`) matches `sessionId` without `catchingUp`, while fetching on SSE updates, reconnect catch-up, mismatched/missing snapshots, and explicit `refresh()`.
5. `session-open-scheduler` and `DaemonSessionProvider` keep `GET /transcript` and `GET /context` ahead of auxiliary metadata/panel reads during pending initial transcript loads, cap open-burst Tier-2 concurrency, bypass deferral for explicit user actions and active-turn recovery, and cancel abandoned queued reads on session switch or unmount.
6. `sdk-typescript` and `web-shell` build, typecheck, lint, formatting, `ts-file-size-ratchet.mjs`, existing regression suites, and all new topic test suites pass cleanly.

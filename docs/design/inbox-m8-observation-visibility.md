# Inbox M8: Observation persistence, read-only visibility, SDK, and Web Shell view

[English](inbox-m8-observation-visibility.md) | [简体中文](inbox-m8-observation-visibility.zh-CN.md)

## Problem and scope

[M6](inbox-m6-triage-usage.md) added sanitized triage usage extraction and [M7](inbox-m7-observation.md) wired observe-mode suggestions into an in-memory log owned by `packages/serve/src/inbox/daemon-agent-learning.ts`. Because M7 observations were memory-only and lacked HTTP, SDK, and UI surfaces, operators dogfooding `observe` mode lost observation history on daemon restart and could not inspect suggested actions, playbooks, PR signals, models, or token totals in Web Shell.

M8 adds bounded persistence, a restricted process-global read-only query route, TypeScript SDK validation and client support, and a Web Shell observation panel inside the existing Inbox Learning view.

### Non-goals and hard boundaries

- Do not alter non-observe (`assist` / `automatic`) planning, execution, episodes, replay, proposals, or policy promotion semantics. Observations remain read-only telemetry and are never consumed as episodes, human feedback, or authority grants.
- Never persist or return model text, `reason`, `expectedOutcome`, thinking content, price estimates, effort guesses, external evidence, session IDs, or credentials.
- Do not modify `case-plan*`, `case-execution*`, `executor*`, `runtime-adapter*`, `session-lifecycle*`, `daemon-agent.ts`, `restricted-*`, `model-pool*`, or `autonomy-optimizer*`.

## Persistent observation store

Add `packages/serve/src/inbox/observation-store.ts` with a dedicated single-writer private file derived alongside `episodes.json` (`resolveInboxObservationsFilePath(auditFilePath)` -> `*.observations.json`).

### Stored record whitelist

Each persisted `InboxObservationRecord` is validated by a strict Zod schema rejecting unknown keys:

- `id`: server-generated UUID v4 (used for deterministic keyset pagination and UI keys; stripped by the legacy M7 internal `handle.listObservations(workspaceId)` helper so existing M7 unit contracts remain intact).
- `workspaceId`: opaque local workspace ID (`1..512`, trimmed non-empty, no control characters).
- `caseId`: case UUID.
- `caseRevision`: nonnegative safe integer.
- `action`: `InboxAgentAction`.
- `playbookId?`: `InboxAgentPlaybook`, permitted if and only if `action === 'dispatch_playbook'`.
- `prSignals`: deduplicated array of `InboxAgentPrSignal`.
- `usage?`: strict sanitized M6 `InboxDecisionUsageMetadata` (`configuredModel?`, `responseModel?`, `inputTokens?`, `outputTokens?`, `cacheReadTokens?`, `cacheCreationTokens?`), containing at least one field, rejecting `inbox-http:` routes and URLs, and enforcing `cacheReadTokens + cacheCreationTokens <= inputTokens` when `inputTokens` is present (and rejecting cache counts when `inputTokens` is absent).
- `recordedAt`: Unix millisecond nonnegative safe integer.

### File safety, reconciliation, and deletion consistency

- **Read/write safety**: reads use `openSyncNoFollow(..., { nonBlocking: true })` and verify regular file, `nlink === 1`, file size `<= 8 MiB`, non-empty content, strict schema with unique record IDs, and on POSIX owner UID + `0600` mode (`(mode & 0o077) === 0`). Writes use `atomicWriteFileSync(..., { mode: 0o600, forceMode: true, noFollow: true })` inside a `0700` parent directory and enforce FIFO size/count caps before writing.
- **Offline revocation and scope reconciliation**: startup load, write (`record`), read (`query` / `listForWorkspace`), and `reconcile` all evaluate live effective settings (`mode !== 'off'`, including model revocation downgrade), `learning.enabled`, local trusted non-internal non-SSH non-closed authorized workspaces, `retentionDays`, and global `maxEpisodes`. When effective `mode === 'off'`, `learning.enabled === false`, or entries are revoked/expired/over-capacity, the store both filters the response and synchronously rewrites or removes the persisted file so offline-revoked data does not linger on disk. Removing an empty file verifies file ownership and non-symlink regular file status before `unlinkSync`, failing closed with `503` if the path is unsafe or unwritable.
- **Cleanup and restart**. Every valid query reconciles the full scope before returning a workspace-specific `403`. Revoked records leave memory immediately. If the snapshot cannot be rewritten or removed, the store saves only the affected unique record UUIDs in a private `0600` file inside a non-symlink `0700` `QWEN_HOME/inbox-observation-cleanup/` directory, keyed by the SHA-256 digest of the snapshot path with its ancestor directories canonicalized via `realpath`. On startup the store excludes those IDs even if authorization has since returned, then retires the list after the snapshot is clean. If both locations are unwritable, only in-memory retries are possible until storage recovers.
- **Capture isolation**. New records and explicit deletions commit to disk before updating memory. `recordObservation` and `reconcileScope` isolate failures from case hold and runner ticks. HTTP queries fail closed with `503` whenever persisted cleanup or settings loading fails.
- **Episode deletion order**: `DELETE /daemon/inbox/agent/learning/episodes` (global or `workspaceId`-scoped) continues to run `episodeStore.clear(workspaceId)` first and clears persisted observations only after episode deletion succeeds (even when episode `deletedCount === 0`, without creating `episodes.json` if absent). If clearing persisted observations fails, in-memory observation state stays untouched and the route returns `503` instead of silently swallowing the failure. `deletedCount` still counts episodes only.

## Read-only HTTP API

Add `packages/serve/src/routes/inbox-agent-learning-observations.ts`:

- **Route**: `GET /daemon/inbox/agent/learning/observations`
- **Ownership classification**: `process-global` (same control plane and gate stack as `GET /daemon/inbox/agent/learning/episodes`: `Cache-Control: no-store`, `strictGate`, and `createPrimaryRuntimeCredentialGate`). Never falls back to the primary workspace runtime.
- **Query parameters** (strict object, unknown parameters return `400`):
  - `workspaceId?`: opaque workspace ID; fails closed with `403` when unauthorized, untrusted, internal, SSH, closed, or unknown.
  - `limit?`: integer string `1..100` (default `25`).
  - `cursor?`: opaque keyset cursor `v1:<base64url([recordedAt, id])>` (`<= 4096` chars); invalid cursors return `400`.
- **Response** (`200`):
  - `items`: matching observations ordered newest-first `(recordedAt desc, id desc)`.
  - `snapshotId` is the lowercase SHA-256 digest of the concatenated, ordered record UUIDs in the full filtered result. It is stable across pages and restarts for unchanged records. The SDK accepts older responses without this field.
  - `nextCursor?`: opaque cursor when more matching items exist.
  - `summary`: scoped aggregate across all matching observations (not only the current page):
    - `totalCount`: total matching observations.
    - `withUsageCount`: count of matching observations with `usage`.
    - `byAction`: positive counts keyed by `InboxAgentAction` (sum equals `totalCount`).
    - `byPrSignal`: positive counts keyed by `InboxAgentPrSignal` (each `<= totalCount`).
    - `byModel`: deterministic list grouped by `(configuredModel, responseModel)` with `callCount`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheCreationTokens`.
    - `tokens`: scoped totals `{ inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }` (`inputTokens` includes cache reads/creations; no price or effort guesses).

## TypeScript SDK

Extend `packages/sdk-typescript/src/daemon/inbox-learning.ts`, `inbox-learning-requests.ts`, and `index.ts` with `DaemonInboxObservation*` types, `DaemonInboxLearningClient.listInboxObservations(query?, signal?)`, and strict response validation verifying schema bounds, token budget invariants, unique `(configuredModel, responseModel)` groups, exact aggregate sums, and `workspaceId` scoping when requested. Existing SDK methods and compatibility with older daemons are unchanged.

## Web Shell observation view

Add `packages/web-shell/client/components/event-inbox/InboxObservationsPanel.tsx`, mounted inside `InboxLearningPanel.tsx`, with complete translations across all six supported locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`, `ja`) in `inbox-learning-messages.ts`.

- Reuses the Learning panel's authorized workspace filter and refreshes automatically after `clearInboxEpisodes` succeeds or when `refreshToken` increments.
- When the scoped snapshot changes between pages, discard previously displayed rows and reload page one. For responses without `snapshotId`, a lower total also triggers a reload. Pagination `400`, `401`, `403`, and `503` errors hide cached rows so stale or unauthorized entries never linger and retry starts from page one.
- Handles disabled learning / effective `mode === 'off'`, older daemon `404` degradation (isolated to the observation section without disabling the rest of Learning), loading, error with keyboard-accessible retry, empty state, and incremental cursor pagination (`Load more`).
- Displays summary KPIs (`tabular-nums`), action and PR signal distributions, per-model call and token breakdowns (with explicit note that input tokens include cache and no cost/effort is estimated), and recent observation rows with timestamp, workspace, action, playbook, PR signals, case revision, and reported model/token metadata.
- Renders pure text via React (no raw HTML injection), maintains readable desktop (`1360x900`) and mobile (`390x844`) layouts with zero horizontal overflow, and preserves touch/keyboard accessibility without hover-only critical status.

## Verification and acceptance

1. Unit tests for `observation-store.ts`, `inbox-agent-learning-observations.ts`, `daemon-agent-learning.ts` persistence/revocation/deletion-failure paths, SDK `listInboxObservations` validation, Web Shell `InboxObservationsPanel` states/a11y/clear-sync, and 6-locale i18n parity.
2. Full-repo `npm run build && npm run typecheck`, plus formatting and lint checks (`prettier`, `oxlint`, `eslint`) and file-size guards.
3. Isolated temporary `HOME`/`QWEN_HOME` live daemon end-to-end verification covering observation persistence across daemon restart, scoped query + summary accuracy, revocation/off cleanup of the persisted file, episode-delete consistency, and real Chromium desktop/mobile visual verification when available.

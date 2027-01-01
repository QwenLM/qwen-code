# Sub-session result recovery and structured delivery summary

[English](2026-12-15-sub-session-result-recovery.md) | [简体中文](2026-12-15-sub-session-result-recovery.zh-CN.md)

## Problem and scope

`wait_sub_sessions` currently reads results only from an in-memory cache keyed
by the outgoing record. The cache is bounded to 128 entries and 8000 UTF-16
code units per result; once an entry is evicted, a still-tracked task degrades
to `resultUnavailable: true` with no explanation. A caller also cannot tell
which trusted PR, branch, or HEAD a delivered task produced, and a model's
final text may claim values that no daemon metadata supports.

This change adds:

- Durable, bounded, identity-isolated result records that `wait_sub_sessions`
  can read back after the in-memory result cache evicts a result.
- A structured delivery summary carrying trusted PR/branch/HEAD metadata when
  available, and a machine-readable reason whenever a result is unavailable.
- Compatibility with the existing `result` and `resultUnavailable` fields.

Out of scope: S1 timeout semantics, S2 durable task index recovery/notification
redelivery, S4 follow-up dispatch, new task registries, transcript scanning, and
exposing result text to list/Web Shell surfaces. S1, S2, and S3 ship together
in PR A; these slice labels describe ownership boundaries, not separate
releases.

## Current state

`create-sub-session.ts` keeps per-caller outgoing records in memory. Settled
completed results are stored in a `Map` capped at 128, truncated at 8000
UTF-16 code units, and never persisted. `trimOutgoing` removes old settled rows
past 20 per caller; both result-cache eviction and outgoing-list eviction read
as `resultUnavailable` or `unavailable`. `listOutgoing` drives the Web Shell
snapshot and must remain metadata-only.

## Design

### Result store module

Add `packages/cli/src/serve/sub-session-results.ts`. A stored result is keyed
by an identity tuple:

- owner workspace identity (`workspaceId`, defaulting to
  `hashDaemonWorkspace(boundWorkspace)`);
- normalized parent session id (`parentSessionId`);
- target (`targetSessionId`, `targetWorkspaceCwd`, optional
  `targetWorkspaceId` and `daemonLink`);
- `taskId`.

The on-disk layout is
`<runtimeBaseDir>/sub-session-results/<sha256(workspaceId)>/<sha256(canonical identity)>.json`.
Filenames never embed raw ids or paths. Each record stores its identity and the
reader re-checks all identity fields; mismatch is treated as corrupt, never as
a hit. Records are written only for visible, non-`byPerson`, completed results
with text, and only when `runtimeBaseDir` is configured (all production
launchers pass it). Tests without it keep the old in-memory behavior.

Bounds and safety:

- one file per identity, atomic write (`mode: 0o600`, `noFollow`, `forceMode`),
  at most 128 KiB per file, result text at most 8000 UTF-16 code units;
- at most 256 result files per workspace identity directory; writes prune the
  oldest regular files (never deleting the just-written path);
- reads require a regular file with `nlink === 1`, `size <= 128 KiB`, opened
  with `O_NOFOLLOW`, with dev/ino identity checks before and after a bounded
  looped read; symlinks, oversized files, invalid JSON, bad shapes, and identity
  mismatches return `invalid`; I/O failures return `error`;
- no transcript is scanned; only the exact result file and existing session
  sidecars are read.

The module exposes `writeSubSessionResult`, `readSubSessionResult`,
`subSessionResultPath`, pruning helpers, identity helpers, and
`collectTrustedDeliveryMetadata`.

### Launcher wiring

`createSubSessionLauncher` accepts an optional `workspaceId` and constructs the
store from `runtimeBaseDir` + its workspace identity. On settlement:

1. The existing in-memory result cache still receives the bounded result.
2. A per-record finalization promise captures trusted delivery metadata and
   writes the persisted result (when applicable). Finalization errors are
   logged and never change the task's status; the memory result still works.
3. If the in-memory result is later evicted while the outgoing row remains,
   `queryOutgoing` reads the persisted file by identity, repopulates the memory
   cache under its existing cap, and returns the original `result`.
4. If the persisted file is missing/invalid/unreadable, the response keeps
   `resultUnavailable: true` and adds `unavailableReason`
   (`not_recorded`, `evicted`, `store_corrupt`, or `store_unreadable`).
5. Outgoing-row eviction still returns `unavailable` (now with reason
   `unknown`); durable task-index recovery and pending notification redelivery
   remain S2's responsibility. Rows still running when the daemon stopped are
   recovered as `interrupted` and report `unavailableReason: 'interrupted'`.

List mode (`list_sub_sessions` / `listOutgoing`) stays metadata-only and does
not read or expose result bodies or delivery metadata.

### Response contract

Existing fields are unchanged:

- `result?: string` when a final result is available;
- `resultUnavailable: true` when a settled task has no recoverable result.

Additive fields in wait responses:

- `delivery: { resultAvailable: boolean; pr?: { number: number; url: string;
state?: 'open' | 'merged' | 'closed' }; branch?: string; head?: string }`
  on settled rows. Missing trusted metadata omits the field rather than
  guessing.
- `unavailableReason` on rows with `resultUnavailable: true` and on
  `status: 'unavailable'` rows. Values: `unknown`, `ambiguous`, `failed`,
  `cancelled`, `interrupted`, `lost_contact`, `not_recorded`, `evicted`,
  `store_corrupt`, `store_unreadable`.

`unavailableReason: 'unknown'` intentionally covers unknown ids, hidden
records, and outgoing-evicted records so other callers' work is not disclosed;
`ambiguous` covers duplicated visible task ids.

### Trusted delivery metadata

`collectTrustedDeliveryMetadata` only reads daemon-owned sources tied to the
exact target session and this dispatch:

- live bridge session summary/snapshot (`worktree`, `branch`, `prs`) after
  checking session id, workspace cwd, and parent session when present;
- persisted worktree sidecar (strict reader) and PR sidecar (bounded
  pre-check; latest non-`review` binding) under the target workspace's project
  chats directory;
- worktree HEAD via daemon-side `getHeadCommit` on the session's worktree
  checkout (short bounded timeout), falling back to the PR activity `headSha`
  when the worktree is gone.

Linked-daemon records skip local metadata because the target session lives on
another daemon; missing fields stay absent. The child's result text is never
parsed for PR, branch, or HEAD, and no field asserts verification or test
success from model output. `resultAvailable` only means a final answer exists.

### S2/S1/S4 boundaries

- S1 owns timeout/execution status separation; this change does not alter
  `SENT_MODE_DRAIN_TIMEOUT_MS` or status mapping.
- S2 owns the durable task index, restart recovery, and notification redelivery;
  this module stores results only and never becomes a task list.
- S4 owns follow-up dispatch to existing sessions; existing reuse/follow-up
  paths only gain result identities keyed by `taskId`.

## Convergence points

- `packages/cli/src/serve/create-sub-session.ts`: settlement write hook,
  trusted metadata capture passed from the executing target launcher (works for
  same-daemon cross-workspace launches), wait snapshot enrichment, and
  unavailable/delivery response fields.
- `packages/cli/src/serve/run-qwen-serve.ts`: pass explicit workspace hashes to
  the three production launchers (`workspaceId`).
- Existing query tooling in `packages/core/src/tools/sub-session-query.ts`
  passes the JSON through unchanged; its size budgeting already measures added
  metadata as overhead.

## Risks and constraints

- Async enrichment on wait can read sidecars or run one bounded git command per
  settled worktree task; failures and timeouts degrade to omitted metadata.
- Result files remain bounded per workspace; fast writers may prune older
  results, which then degrade to `resultUnavailable` + `evicted` while the row
  is tracked.
- `workspaceId` stability assumes the caller uses the same runtime base and
  workspace hash; a different workspace identity cannot read another
  workspace's result file even if all other id fields collide.

## Validation plan

Automated tests cover:

- module: identity isolation across workspace/parent/target/taskId, safe
  write/read, symlink/oversize/corrupt/identity-mismatch rejection, bounded
  pruning;
- launcher: same-session multiple rounds (fresh + follow-up task ids), result
  read-back after in-memory result-cache eviction while the row remains, missing
  and corrupt file reasons, cross-workspace isolation with a shared runtime
  base, `byPerson`/list non-exposure, trusted PR/branch/HEAD selection
  (including review-PR filtering and sidecar fallback) and absence when metadata
  is missing despite model self-report;
- core query tool unchanged pass-through/budgeting tests.

## Acceptance criteria

1. Existing `result`/`resultUnavailable` behavior and exact list metadata stay
   compatible; unavailable rows add a reason.
2. A completed result read after memory result-cache eviction returns the same
   bounded text from disk when the outgoing row is still tracked, and returns
   `resultUnavailable: true` with `store_corrupt`/`evicted`/`store_unreadable`
   for damaged or missing storage.
3. Delivery metadata only comes from daemon metadata for the target session;
   model-reported PR/branch/HEAD never populates structured fields.
4. Results are isolated by workspace identity, parent session, target, and
   task id; files are bounded and safe to read; list/Web Shell never expose
   result bodies.
5. `npm run build`, `npm run typecheck`, and targeted tests pass.

## Open questions

None blocking. Future S2 integration may reuse the result store namespace, but
task-index persistence and redelivery remain intentionally separate.

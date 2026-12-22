# Inbox Agent Phase 1 V2-F: Read-Only PR Diagnosis Playbook and Production Dispatch

[English](inbox-agent-phase1-v2-f.md) | [简体中文](inbox-agent-phase1-v2-f.zh-CN.md)

Status: Implemented and locally verified on `pr/inbox-p1-9-readonly-diagnosis` (2026-12-22).

## Problem Statement

After V2-D and V2-E2, the production Inbox Agent daemon could fork and bind an isolated `--inbox-restricted-worker` private thread (`create_session`), and the private worker supported the bounded `read-only-workspace` four-tool ceiling (`read_file`, `grep_search`, `glob`, `list_directory`). However, production `dispatch_playbook` remained universally closed (`supports(..., 'dispatch_playbook', ...) === false`) because no playbook carried read-only semantics or honest non-mutating verification:

- Enabling mutating playbooks (`maintain_pr`, `investigate_pr_ci`, `address_pr_review`, `resolve_pr_conflict`) on a read-only private thread would violate least privilege and produce dishonest expectations.
- Standard `reconcile` assumes a mutating turn should make PR checks green; if PR signals remain red, it either retries (`store.replan`) or marks `verification_failed`. A read-only diagnosis never edits code, so reusing mutating verification semantics would either loop or misreport failure.

## Goals

1. Introduce a dedicated read-only PR investigation playbook `diagnose_pr_readonly` across settings validation, case planning, restricted admission, restricted runtime, case store, PR evidence verification, and production daemon wiring.
2. Preserve strict action- and playbook-level least privilege: only `diagnose_pr_readonly` on an active, idle, authorized, generation-open, model-fingerprint-matched private restricted thread is dispatchable in production. Every other playbook, ordinary developer session, cold/external session, and `resume_session` remains closed (`false`).
3. Establish honest, non-looping verification semantics for read-only diagnosis: verify independent V1-C + V2-B completion proof (`completedTurn` + prompt ledger + current PR evidence + `ceiling === 'read-only-workspace'`), read back the verified final assistant diagnosis summary from the native transcript (sanitized and bounded to `<= 512` characters), transition to `awaiting_user` (`reason = 'readonly_diagnosis_ready'`), persist `diagnosedHead` to prevent duplicate diagnosis on the same commit while allowing re-diagnosis when a new commit changes `head`, and still follow normal `completed` handling if the PR coincidentally turns green. Verified terminal failures are recorded separately (`dispatch_failed`) so they stop consuming scheduler capacity while keeping manual handling and zero automatic redispatch; read-only dispatch and settlement require the workspace checkout HEAD to match the verified PR head, and a head change during verification marks the earlier diagnosis stale and replans the new head.
4. Keep existing oversized files (`DaemonClient.ts`, `acpAgent.ts`, `Session.ts`, `server.ts`, `session-control-plane.ts`) untouched and satisfy `ts-file-size-ratchet` with exit code `0`.

## Scope Boundaries

- **In scope**:
  - `packages/settings/src/config/serve-inbox-agent-schema.ts` and regenerated `packages/vscode-ide-companion/schemas/settings.schema.json`.
  - `packages/cli/src/serve/inbox/readonly-diagnosis.ts` (new helper for constants, summary sanitization, and verified native transcript readback).
  - `packages/cli/src/serve/inbox/{case-plan,case-store,case-execution,restricted-admission,restricted-runtime,restricted-thread,pr-evidence,pr-evidence-runtime,daemon-agent}.ts`.
  - Unit tests and bundled daemon HTTP process E2E tests.
- **Out of scope**:
  - Legacy manual Copilot `packages/cli/src/serve/inbox/plan.ts` (unchanged; does not expose `diagnose_pr_readonly`).
  - Mutating playbooks (`maintain_pr`, `investigate_pr_ci`, `address_pr_review`, `resolve_pr_conflict`, `post_merge_worktree_cleanup`, `retry_transient_error`, `summarize_sub_session`), `resume_session`, or write/shell tools.
  - Any modification to `DaemonClient.ts`, `acpAgent.ts`, `Session.ts`, `server.ts`, or `session-control-plane.ts`.

## Proposed Solution

### 1. Playbook Registration and Matching

- Add `'diagnose_pr_readonly'` to `serve.inboxAgent` policy `allowedPlaybooks` in `packages/settings/src/config/serve-inbox-agent-schema.ts` and sync `packages/vscode-ide-companion/schemas/settings.schema.json`.
- Extend `packages/cli/src/serve/inbox/case-plan.ts` (`choice` schema and `supportsInboxPlaybook`) so `diagnose_pr_readonly` matches `pr_attention` facts with `role === 'create'` and any of the four actionable signals (`failingCi`, `conflict`, `changesRequested`, `unresolvedThreads`), including multi-signal PRs in `case-execution.ts`.
- Leave `packages/cli/src/serve/inbox/plan.ts` untouched.

### 2. Action- and Playbook-Level Least Privilege

- **`restricted-runtime.ts`**:
  - Add `canRunReadOnly(workspaceId, sessionId)`: returns `true` only when `!sealed`, `!isClosing()`, `turns` exists, `sessionId` is live in `restricted-runtime`, belongs to `workspaceId`, `!handle.isClosed()`, `!handle.isBusy()`, `isEntryStillAuthorized(entry)` (workspace authorized, `mode !== 'off'`, `useWorktree === false`, `executionModelServiceId === undefined`, generation open, model fingerprint unchanged), and `registry.resolveLiveSessionOwner(sessionId)` resolves `{ kind: 'found', runtime: entry.runtime }`.
  - Add `lookupReadOnlyTurn(workspaceId, key)`: delegates to `turns.completedTurn(workspaceId, key)` and accepts only rows with `action === 'dispatch_playbook'`, `ceiling === 'read-only-workspace'`, `terminal === 'completed'`, non-empty `turnId`, non-empty `promptId`, and `promptId !== turnId`.
  - Add `lookupReadOnlyFailure(workspaceId, key)`: delegates to `turns.failedTurn(workspaceId, key)` and accepts verified terminal `error`/`cancelled` rows with `action === 'dispatch_playbook'`, `ceiling === 'read-only-workspace'`, non-empty `promptId`, and no prompt/turn id collision.
  - Reinforce `runTurnWithCeiling` to check `!sealed && !isClosing()`, `!entry.handle.isBusy()`, and live owner match before reserving a turn claim and inside the pre-RPC guard.
- **`restricted-thread.ts`**:
  - Separate the re-entrancy mutex (`locked`) from the externally visible busy flag (`active`): `locked` blocks concurrent `handle.run(...)` calls immediately, while `active` flips to `true` when `extMethod` is invoked after synchronous `assertCurrent()` pre-flight checks succeed. This preserves full `pr-evidence` snapshot signature validation and `canRunReadOnly` idle checks during pre-flight without weakening either invariant.
- **`restricted-admission.ts`**:
  - Extend `supports(workspaceId, action, sessionId?, playbookId?)`:
    - `create_session`: retains all 8 V2-D hard gates unchanged.
    - `dispatch_playbook`: returns `true` iff `playbookId === 'diagnose_pr_readonly'`, `sessionId` is non-empty, both `dispatchReadOnly` and `supportsReadOnlyDispatch` are wired, `resolveLiveSessionOwner(sessionId)` matches the trusted runtime, and `supportsReadOnlyDispatch(workspaceId, sessionId)` returns `true`. Returns `false` for all other playbooks, ordinary developer sessions, cold/external sessions, and any unwired or revoked state.
    - `resume_session`: always returns `false`.
  - Extend `admit(op)`: for `dispatch_playbook`, hard-validates `playbookId === 'diagnose_pr_readonly'`, non-empty prompt, UUID identifiers, trusted runtime, live owner, and `supportsReadOnlyDispatch`, then delegates to `dispatchReadOnly` (which forces `ceiling: 'read-only-workspace'`, V2-B `0600` exclusive claim, native `turn_result`, and independent prompt ledger). Throws if the returned row is not a verified completed `read-only-workspace` turn.
  - Extend `lookup(workspaceId, key)`: checks `create_session` receipt first (preserving corrupt-file fail-closed behavior and `in_flight -> undefined`), then queries V2-B `restricted-turns` (via `lookupReadOnly` or read-only `createInboxRestrictedTurns` fallback) and returns a receipt only for `action === 'dispatch_playbook' && ceiling === 'read-only-workspace' && terminal === 'completed' && turnId && promptId && promptId !== turnId`. Returns `undefined` for `in_flight`, `error`, `cancelled`, or `deny-all-tools`.
  - Add `failure(workspaceId, key)`: returns a verified terminal failure proof (`terminal` `error`/`cancelled`, `read-only-workspace`, matching workspace/key/action/prompt) via `lookupReadOnlyFailure` or the read-only `createInboxRestrictedTurns` fallback, while `lookup` continues to expose only completed receipts.
- **`daemon-agent.ts`**:
  - Wire `supportsReadOnlyDispatch: restrictedRuntime.canRunReadOnly`, `dispatchReadOnly: restrictedRuntime.runReadOnlyTurn`, `lookupReadOnly: restrictedRuntime.lookupReadOnlyTurn`, and `lookupReadOnlyFailure: restrictedRuntime.lookupReadOnlyFailure` into default production `createInboxRestrictedAdmission` (keeping `deps.adapters` test injection intact).
  - Trigger `wake()` immediately when `execute` transitions a case into `running` and mark `dirty = true` when receipt recovery moves a case to `running`, so evidence refresh and reconciliation proceed promptly without waiting for the 5-second timer.

### 3. Honest, Non-Looping Read-Only Diagnosis Verification

- **`case-store.ts`**:
  - Add optional `playbookId` and `head` to persisted `intents` entries (populated automatically in `reserve`, backward-compatible with legacy `cases.json`).
  - Add optional `diagnosedHead` to persisted `entry` records and `journal()` output (kept out of the strict public `InboxCase` schema in `case-store.ts`, backward-compatible with legacy `cases.json`).
  - Add `recordReadOnlyDiagnosis(caseId, expectedRevision, head, summary)`: requires `state === 'verifying'`, non-empty `head`, and latest intent being an acknowledged `dispatch_playbook` with `playbookId === 'diagnose_pr_readonly'` and matching `head` (if present). Writes `diagnosedHead`, updates `case.summary` with the sanitized summary (`<= 512` code points, control characters removed, single-line normalized, title preserved), clears the plan, appends `history(awaiting_user, 'readonly_diagnosis_ready', decisionId)`, and commits durably.
  - Add optional per-intent `failure` (`{ id, sessionId, terminal: 'error' | 'cancelled' }`), independent from `receipt`. `recordFailure(caseId, key, value)` stores a verified failed terminal outcome and moves `dispatching`/`awaiting_user` to `awaiting_user` (`dispatch_failed`); scheduling, ingestion tracking, reconciliation, redirect, undo, and retry treat `receipt || failure` as resolved, while an intent with neither continues to occupy its slot as unknown. `retry` remains available for manual handling.
  - Add `staleReadOnlyDiagnosis(caseId, expectedRevision, head)`: when a running/verifying read-only diagnosis is superseded by a different head, records `history(pending, 'readonly_diagnosis_stale', decisionId)`, clears the plan, preserves the current event summary and `review` marker, and leaves `diagnosedHead` unset so the new head replans.
  - Allow `hold` to transition a `running` case to `awaiting_user` so workspace-head verification failures preserve review state and surface an explicit reason (`workspace_head_mismatch` / `workspace_head_unavailable`).
- **`readonly-diagnosis.ts`**:
  - `sanitizeReadOnlyDiagnosisSummary(raw)` strips Unicode control characters (`\p{Cc}`), collapses whitespace to single spaces, trims, truncates safely by Unicode code points to `<= 512` characters (appending `…` when truncated), and falls back to `READONLY_DIAGNOSIS_FALLBACK_SUMMARY` if empty.
  - `readVerifiedReadOnlyDiagnosisSummary(runtime, { sessionId, promptId, turnId })` opens the native JSONL transcript with `O_NOFOLLOW`, validates regular single-link file size (`<= 4 MiB`), requires exactly one matching `system/turn_result` record (`state === 'completed'`, `stopReason === 'end_turn'`, `promptId === turnId`, `systemPayload.promptId === promptId`), walks the verified `parentUuid` chain to `assistant -> user(promptId === turnId)` (stripping `thought` parts, falling back to `systemPayload.resultText` if no assistant record is chained, and failing safe to `READONLY_DIAGNOSIS_FALLBACK_SUMMARY` on any mismatch or corruption). Report text is treated strictly as untrusted display data, never as policy or commands.
- **`pr-evidence.ts` and `pr-evidence-runtime.ts`**:
  - In `pr-evidence.ts`, `completedPrompt()` additionally enforces `proof.ceiling === 'read-only-workspace'` whenever `last.playbookId === 'diagnose_pr_readonly'`.
  - In `pr-evidence.ts` `bindings()`, running/verifying cases may re-bind a same-PR `pr_ready_to_merge` event with empty signals so a PR that turns green before settlement can still re-verify the remote state and completed turn proof; pending/ready admission phases keep requiring actionable `pr_attention` events. `case-result.ts` permits that ready event only for `running`/`verifying` cases and keeps dispatch conditions unchanged.
  - In `pr-evidence-runtime.ts`, verifying an already-completed turn with a verified transcript and prompt ledger allows the bound session status to be either `'idle'` or `'cold'` (so crash recovery after restart when the worker has exited can still finish verification).
- **`case-execution.ts`**:
  - Add an explicit read-only prompt for `diagnose_pr_readonly` that includes the verified commit SHA and active evidence signals, instructing the worker to inspect the repository with read-only tools, identify the root cause and minimal fix, and never claim code modifications.
  - In `decide`, skip `diagnose_pr_readonly` when `journal.diagnosedHead === result.evidence.head` (deduplicating on the same commit while allowing re-diagnosis when `head` advances) and pass `playbookId` to `restricted.supports(...)`.
  - In `execute` `guard()`, pass `playbookId` to `restricted.supports(...)` and re-check `journal.diagnosedHead !== result.evidence.head`.
  - In `validateProof`, enforce `ceiling === 'read-only-workspace'` and non-empty `promptId !== turnId` for `diagnose_pr_readonly`; add `validateFailure` for verified terminal failures.
  - Before read-only dispatch, verify the actual workspace checkout HEAD via sanitized `git rev-parse --verify HEAD` (`NO_EXEC_CONFIG`, scrubbed git env) matches the PR evidence head; hold as `workspace_head_mismatch` / `workspace_head_unavailable` before reserving an intent when it differs or cannot be read. Verify the same workspace HEAD again before recording the diagnosis, without writing `diagnosedHead`.
  - In `reconcile`, for acknowledged `diagnose_pr_readonly` intents, re-verify the durable proof via `restricted.lookup(workspaceId, key)` and `validateProof` before `store.verify`. A pending-checks snapshot is still settleable when `result.current` and `result.evidence.signals` still contains an explicit actionable signal (`failingCi`, `conflict`, `changesRequested`, or `unresolvedThreads`; for example all checks green with `CHANGES_REQUESTED` + `BLOCKED` producing `checks = 'pending'`); `completed` remains gated on the all-green `result.passed` condition. When the accepting head differs from the dispatched head (and the PR is not actually green), call `store.staleReadOnlyDiagnosis(...)` instead of writing the old summary or `diagnosedHead`. If `result.passed === true`, run normal completion; otherwise confirm the workspace HEAD is unchanged, read the verified sanitized diagnosis summary, and call `store.recordReadOnlyDiagnosis(...)` into `awaiting_user` (`readonly_diagnosis_ready`). When the lookup misses a completed receipt, check the verified terminal failure proof and call `store.recordFailure(...)` (otherwise keep `uncertain` for unknown in-flight turns).

## Design Decisions and Rationale

1. **Store `diagnosedHead` on internal `Entry`, not public `InboxCase`**: The public case payload is validated by the strict `InboxCase` schema in `case-store.ts` and served through the existing case routes. Keeping `diagnosedHead` on the store's internal `Entry` preserves the public `InboxCase` shape and existing SDK/Web Shell compatibility without touching `DaemonClient.ts`.
2. **Double-verify `read-only-workspace` ceiling in both `pr-evidence.ts` and `case-execution.ts`**: Prevents any misconfigured adapter or `deny-all-tools` turn from ever being accepted as a read-only workspace diagnosis.
3. **Separate re-entrancy `locked` from published `active` in `restricted-thread.ts`**: Keeps pre-flight `assertCurrent()` invariants (`pr-evidence` snapshot signature and `canRunReadOnly` idle check) at full strength while still blocking concurrent turns and publishing `active = true` for the entire RPC duration.
4. **Fail-safe summary readback**: Any transcript corruption, symlink attempt, or missing/ambiguous `turn_result` falls back to a concise static string instead of throwing or blocking settlement, and never feeds assistant output back into planning or execution.
5. **Separate verified failure state from unknown receipts**: A persisted `terminal=error|cancelled` row is a proven negative outcome, not an unknown in-flight receipt; storing `failure` on the intent frees scheduler capacity while `receipt_unknown` stays occupied and manual retry stays available.
6. **Compare workspace and PR heads before dispatch and before recording**: Transcript summary readback is only trustworthy when the worker's checkout matches the PR commit; reading `git rev-parse --verify HEAD` under `NO_EXEC_CONFIG` prevents a mismatched or unreadable checkout from writing `diagnosedHead`, while a head advance during a turn marks the old result stale instead of relabeling the new head.

## Constraints and Risks

- **File size ratchet**: All five oversized legacy files remain untouched; `scripts/ts-file-size-ratchet.mjs` passes with exit code `0` against the stacked base `499585a270b1` and the main merge base `b9536f40d57d`.
- **Per-case attempt budget**: `store.ingest` intentionally does not reset `attempts`, so `create_session` + `diagnose_pr_readonly` consumes 2 attempts (matching the default `maxAttemptsPerCase: 2`). Re-diagnosing a subsequent commit on the same case requires `maxAttemptsPerCase >= 3`.
- **Workspace checkout requirement**: Read-only diagnosis requires the workspace's actual `git rev-parse HEAD` to equal the PR head at dispatch and again before recording; a mismatched or unreadable checkout holds as `awaiting_user` with `workspace_head_mismatch` / `workspace_head_unavailable` and writes no dedup marker.
- **Verified terminal failures vs unknown turns**: Only a persisted `terminal=error|cancelled` row is recorded as `dispatch_failed` and releases the workspace task slot; `in_flight` / missing-receipt turns remain `receipt_unknown` and continue to occupy capacity until resolved manually.
- **Ready-event acceptance boundary**: `pr_ready_to_merge` events re-bind only while a case is `running`/`verifying`; pending/ready planning still requires actionable `pr_attention` evidence, and `completed` still requires all-green `result.passed`.
- **Cold private thread on new commit**: If the private worker hits idle timeout or the daemon restarts before a new commit arrives, `supports(..., 'dispatch_playbook', ...)` returns `false` because cold session restore (`resume_session`) remains intentionally disabled in V2-F.

## Validation Plan and Acceptance Criteria

- **Settings schema**: accepts `diagnose_pr_readonly` and rejects unknown playbooks; `settings.schema.json` stays synchronized.
- **Supports matrix**: `diagnose_pr_readonly` returns `true` only on an active idle authorized restricted thread; all 7 other playbooks, ordinary developer sessions, cold/closed sessions, busy threads, revoked settings, drifted model fingerprints, closing state, and `resume_session` all return `false`.
- **Verification & dedup loop**: `running -> verifying -> awaiting_user (readonly_diagnosis_ready)` with sanitized summary; same `head` does not re-offer `diagnose_pr_readonly`; new `head` allows re-diagnosis; coincidental green PR goes to `completed`; pending-checks evidence with a current actionable review signal settles while all-green remains required for `completed`.
- **Head and ready transitions**: a `pr_ready_to_merge` event replacing the event ref while `running`/`verifying` still refreshes and completes; a changed head before settlement records `readonly_diagnosis_stale`, preserves the new event summary and `review` flag, and replans the new head; a workspace checkout mismatch/unavailable checkout holds without writing `diagnosedHead`.
- **Crash & failure reconciliation**: completed receipt recovers after crash without redispatching; verified `error`/`cancelled` terminals record `failure` + `dispatch_failed` and release scheduler capacity while keeping manual retry; `in_flight`/unknown remains `receipt_unknown` and occupies its slot; `deny-all-tools` proofs are rejected.
- **Bundled daemon HTTP E2E**: fresh isolated `dist/cli.js serve` with blank `HOME`, decoy SessionStart Hook/MCP/`.env`/`QWEN.md`, loopback OpenAI server, and fake `gh` verifies the complete autonomous loop, prompt SHA/signal content, same-port restart zero-duplication, zero decoy/`/props` activations, and fail-closed rejection on forbidden `run_shell_command`.

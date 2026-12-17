# Watch and Fix Optimization — Slices 5–7: Post-Fix Multi-Round & Adversarial Audit Pipeline, Timely Signal Coverage, Hotspot Conflict Gate, and Fleet Audit UX

[English](2026-12-15-watch-and-fix-s5-s7-post-fix-audit-and-dispatch.md) | [简体中文](2026-12-15-watch-and-fix-s5-s7-post-fix-audit-and-dispatch.zh-CN.md)

- **Status:** Proposed (Master Design for Slices 5, 6, and 7)
- **Date:** 2026-12-15
- **Baseline:** `origin/main` (`3018e8babd9b`, after Watch and Fix Slices 1–4: `#20594`, `#20602`, `#20601`, `#20592`)

---

## 1. Problem Statement

Watch and Fix Slices 1–4 established the daemon-side central PR watch driver (`AutofixCentralDriver`), global repair concurrency gate (`AutofixConcurrencyGate`), post-merge closeout engine (`runAutofixPostMergeCloseout`), and Web Shell fleet bar (`AutofixPrFleetBar`). Live high-concurrency daemon operation (40–60 concurrent sessions and 20–60 open PRs across worktrees) exposed four remaining product gaps that still slow end-to-end delivery and require manual babysitting:

1. **No automated post-fix open-ended + adversarial audit loop:** After a repair round pushes a new `headSha` to resolve CI failures, review comments, or merge conflicts, `AutofixCentralDriver` stops until external CI or reviewers fail the PR again. Defects that survive shallow fixes trigger expensive 10–26 round CI/review ping-pong instead of being caught immediately locally.
2. **No per-stage model & reasoning-effort routing:** `AutofixCentralDriver` delivers every round to the owning development session using that session's existing model and effort. Running multi-round audits inside a long-running coding session on an expensive or rate-limited/quota-exhausted model channel is costly, pollutes coding context, suffers from self-confirmation bias, and stalls completely on channel HTTP 403/429 errors. Users and teams need post-fix multi-round open-ended and adversarial audits to run in a clean, isolated read-only audit session pinned to a user-configured model with explicit reasoning effort (default `reasoningEffort: "max"`) and ordered fallback channels.
3. **Timely signal blind spots and hotspot file collisions:**
   - `pr-watch-observation.ts` persists `unresolvedReviewThreads === 0` as `undefined`, so `hasActionableReviewDelta` cannot distinguish `0 -> 1` (first review thread on a clean PR) from `unknown -> 1` and silently drops it.
   - `AutofixCentralDriver` ignores substantive external PR issue comments (human comments and in-place edited trusted bot reports such as `/verify-pr` findings), leaving idle PRs unhandled until manual intervention.
   - CI failure detection treats non-code-CI workflow noise (such as `route`, `assign-pr-owner / assign`, `pr-self-report-label / label`, or cancelled `precheck-pr / precheck`) identically to real test/build failures, and external watchers can stall indefinitely on human `Approval gate` status checks.
   - `AutofixConcurrencyGate` bounds global round count (`maxConcurrentRounds`) but is blind to file-level overlap: 10+ active PRs modifying the same hotspot files (`App.tsx`, `i18n*.ts`, `Session.ts`) rebase and trigger CI simultaneously, repeatedly invalidating one another.
4. **No fleet-level visibility or control for post-fix auditing:** `GET /autofix-pr/fleet` and Web Shell `AutofixPrFleetBar` surface `running` and `queued` repair rounds, but do not show post-fix audit phases (open-ended pass N, adversarial audit, clean audited head, findings returned to fix, active audit model/effort, or link to the audit session), nor do they expose manual re-audit triggers or operator settings visibility.

---

## 2. Goals and Non-Goals

### Goals

- **Slice 5 (Daemon Post-Fix Audit Pipeline & Model/Effort Routing):**
  - Extend `serve.autofixPr` (user/system settings scope; workspace overrides blocked for trust safety) with an `audit` configuration block (`enabled`, `modelServiceId`, `fallbackModelServiceIds`, `reasoningEffort`, `openEndedCleanRounds`, `maxAuditRounds`, `adversarial`, `maxConcurrentAudits`, `auditTimeoutMs`).
  - Automatically trigger an isolated read-only audit pipeline after an autofix-driven head push settles without active CI failure or conflict: run open-ended self-audit passes until `openEndedCleanRounds` consecutive clean passes (default `2`, bounded by `maxAuditRounds`, default `5`), followed by an adversarial red-team audit pass.
  - Launch each audit turn in a clean isolated session using `startupConfig: { modelServiceId, reasoningEffort }` (defaulting to the user-configured model with `reasoningEffort: "max"` and explicit fallback across `fallbackModelServiceIds` on HTTP 403/429/model-unavailable errors).
  - Parse strict structured verdicts (`VERDICT: CLEAN` vs `VERDICT: FINDINGS`). On `FINDINGS`, automatically re-enqueue a bounded repair round on the owning PR session with the verified `file:line` findings and reset clean-round counters; on `CLEAN`, persist `auditedHeadSha` into `PrWatchState.audit` so the same head is never re-audited redundantly. On `maxAuditRounds` exhaustion without convergence, mark `needs_human` and stop looping.
- **Slice 6 (Timely Signal Coverage, CI Noise Filtering, and Hotspot Conflict Gate):**
  - Distinguish observed-zero unresolved review threads from unobserved/unknown state (using `commentsObservedAt` freshness without breaking wire omission semantics) so `0 -> 1` first review threads fire timely `review_change` transitions.
  - Reuse Slice 2's `bot-report-comments.ts` classifier to detect actionable in-place edited trusted bot reports (e.g., `/verify-pr` findings) and substantive external human issue comments while suppressing self-echoes, running placeholders, and lifecycle noise.
  - Introduce a pure CI signal filter (`pr-watch-signal-filter.ts`) separating `actionableFailingChecks` from non-code-CI noise (`route`, `assign-pr-owner / assign`, `pr-self-report-label / label`, cancelled non-CI prechecks) and human approval gates (`Approval gate`).
  - Extend `AutofixConcurrencyGate` with an optional `collisionGroupKey` constraint and a read-only worktree hotspot detector (`autofix-hotspot-conflict.ts`) so PRs colliding on shared hotspot files serialize within their collision cluster (`1` active repair slot per collision group) while disjoint PRs continue running in parallel up to `maxConcurrentRounds`.
- **Slice 7 (Fleet Audit API, SDK Types, and Web Shell Fleet Audit UX):**
  - Extend `GET /autofix-pr/fleet` backward-compatibly with optional `auditing`, `auditStates`, and `collisionGroups` fields, and add authenticated `POST /autofix-pr/fleet/audit` to request an on-demand post-fix audit for a specific bound PR/workspace (strictly honoring workspace trust and runtime isolation).
  - Publish optional TypeScript SDK types in `@qwen-code/sdk` without breaking older daemons.
  - Upgrade Web Shell `AutofixPrFleetBar`, `AutofixPrWatchesDialog`, and `watch-fleet-model.ts` to surface audit phase badges (`Auditing (Open-ended N/M)`, `Adversarial Audit`, `Audited ✓`, `Audit Findings`), model/effort badge, direct link to the audit session, an `Auditing` filter pill, and a one-tap **Re-audit** action (mobile touch target >= 44px, all 5 locales: `en`, `zh-CN`, `zh-TW`, `ru`, `ar`), gracefully degrading on older daemons.

### Non-Goals

- Never auto-merge PRs, auto-close PRs, force-push branches, or delete dirty worktrees.
- Never allow untrusted repository `.qwen/settings.json` to override `serve.autofixPr.*` (including audit model, effort, concurrency caps, or trusted bot markers).
- Never create a single global mega-LLM session that ingests all transcripts of all working sessions (the deterministic daemon driver owns scheduling and state transitions; LLM reasoning runs strictly inside bounded per-PR repair or isolated per-PR audit sessions).
- Never mutate `SessionOverviewPanel.tsx`, `WebShellSidebar.tsx`, or `triage/**`, and keep `App.tsx` net delta <= 10 lines (ideally 0 lines).

---

## 3. Architecture and Frozen Cross-Slice Contracts

### 3.1 End-to-End PR Lifecycle State Machine

```text
  [PR Event: ci_failure | merge_conflict | review_change (0->1 / human / trusted bot edit)]
                     |
                     v
       +---------------------------+
       |  AutofixConcurrencyGate   |  <-- global maxConcurrentRounds
       |  + CollisionGroup Guard   |  <-- 1 active repair per hotspot cluster
       +---------------------------+
                     |
                     v
       [Owning PR Session: Bounded Fix Round -> Push new headSha]
                     |
                     | (post-push, checks not actionable-failing, not conflicting)
                     v
       +----------------------------------------------------------+
       |  Post-Fix Audit Pipeline (Independent Read-Only Session) |
       |  startupConfig: { modelServiceId, reasoningEffort: max } |
       |  Fallback chain on 403/429/unregistered model            |
       +----------------------------------------------------------+
             |                                      |
             | Pass 1..K: Open-Ended Self-Audit     |
             | (require openEndedCleanRounds == 2)  |
             v                                      |
       [Adversarial Red-Team Audit Pass]            |
             |                                      |
      +------+------+                               |
      |             |                               |
  CLEAN         FINDINGS (verified file:line)       |
      |             |                               |
      v             +--> if totalRounds < maxAuditRounds:
 [Persist           |      enqueue Fix Round on owning session
  auditedHeadSha]   |      (reset cleanRounds=0; re-audit on next push)
      |             +--> else (maxAuditRounds reached):
      v                    mark status='needs_human', stop loop
 [Ready for Human Merge Decision in Web Shell]
```

### 3.2 User/System Configuration Contract (`serve.autofixPr.audit`)

All fields live under `serve.autofixPr.audit` in `packages/settings/src/config/serve-autofix-pr-schema.ts` (user/system settings scope; repository workspace overrides are stripped by `WORKSPACE_RESTRICTED_SETTINGS` and `fast-path-settings.ts` to prevent untrusted PRs from tampering with audit rules).

| Key                                             | Type     | Default  | Constraints                                                              | Meaning                                                                                                                                            |
| ----------------------------------------------- | -------- | -------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serve.autofixPr.audit.enabled`                 | boolean  | `false`  | `true \| false`                                                          | Conservative default off. When `true` (and `centralDriver: true`), post-fix pushes enter the multi-round open-ended + adversarial audit pipeline.  |
| `serve.autofixPr.audit.modelServiceId`          | string   | `""`     | `<= 256` chars, no control chars                                         | Preferred model service ID for isolated audit sessions (e.g. `<model>(<provider>)` or bare `<model>`). Empty inherits the workspace default model. |
| `serve.autofixPr.audit.fallbackModelServiceIds` | string[] | `[]`     | max `8` entries, each `<= 256` chars                                     | Ordered fallback model/channel IDs tried on HTTP 403 quota exhaustion, HTTP 429 rate-limit exhaustion, or unregistered model error.                |
| `serve.autofixPr.audit.reasoningEffort`         | enum     | `'max'`  | `'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max' \| 'default' \| 'none'` | Explicit `startupConfig.reasoningEffort` passed to every audit session (clamped/stepped down gracefully when a model supports narrower tiers).     |
| `serve.autofixPr.audit.openEndedCleanRounds`    | integer  | `2`      | `1..5`                                                                   | Required consecutive clean open-ended audit passes before advancing to adversarial audit.                                                          |
| `serve.autofixPr.audit.maxAuditRounds`          | integer  | `5`      | `1..10`                                                                  | Hard round ceiling per PR fix cycle before escalating to `needs_human`.                                                                            |
| `serve.autofixPr.audit.adversarial`             | boolean  | `true`   | `true \| false`                                                          | Whether to run the adversarial red-team audit pass after consecutive clean open-ended passes.                                                      |
| `serve.autofixPr.audit.maxConcurrentAudits`     | integer  | `2`      | `1..8`                                                                   | Separate concurrency ceiling for read-only audit sessions so audits do not starve heavy build/test repair slots.                                   |
| `serve.autofixPr.audit.auditTimeoutMs`          | integer  | `900000` | `60000..3600000`                                                         | Per-audit-pass deadline (default 15 minutes).                                                                                                      |

### 3.3 Persisted Audit State Contract (`PrWatchState.audit` in `pr-watch-store.ts`)

```ts
export type PrWatchAuditPhase =
  | 'idle'
  | 'open_ended'
  | 'adversarial'
  | 'clean'
  | 'findings_queued'
  | 'needs_human';

export interface PrWatchAuditState {
  phase: PrWatchAuditPhase;
  targetHeadSha?: string;
  auditedHeadSha?: string;
  openEndedCleanRounds: number;
  totalRounds: number;
  lastVerdict?: 'clean' | 'findings' | 'inconclusive';
  lastModelServiceId?: string;
  lastReasoningEffort?: string;
  lastSummary?: string;
  updatedAt?: string;
}
```

- All fields are validated and size-bounded on read/write (`lastSummary` sanitized and capped at `<= 512` chars; `lastModelServiceId` `<= 256` chars; SHAs `<= 128` chars; no control characters).
- On daemon restart, an in-progress `open_ended` or `adversarial` state without a live runner is safely treated as recoverable on the next drain tick; a `clean` record matching the current `headSha` is strictly idempotent and never re-triggered.
- Any new `headSha` invalidates `openEndedCleanRounds` (resets to `0`) for that head while preserving `auditedHeadSha` for historical comparison.

### 3.4 Structured Audit Verdict Protocol

Every isolated audit session is strictly read-only (`ApprovalMode.PLAN`, instructed never to edit files, commit, push, or post GitHub comments). Its terminal response must include exactly one machine-parsed verdict block:

```text
AUDIT_RESULT_BEGIN
VERDICT: CLEAN | FINDINGS
PR: <owner/repo>#<number>
HEAD: <full-head-sha>
SEVERITY: NONE | LOW | MEDIUM | HIGH | CRITICAL
SUMMARY: <single-line summary, <= 400 chars>
FINDINGS:
- [<file>:<line>] <concise actionable finding>
AUDIT_RESULT_END
```

- If markers are missing or duplicated, fields are malformed, `PR` mismatches, `HEAD` does not match the exact full `targetHeadSha`, or `CLEAN` contradicts `SEVERITY` / non-empty `FINDINGS`, the parser returns `inconclusive` (never silently treated as `CLEAN`).
- When `VERDICT: FINDINGS` is parsed, the pipeline extracts a bounded sanitized findings summary (`<= 2048` chars) and enqueues a repair round (`reason: 'audit_findings'`) on the owning PR session through `AutofixConcurrencyGate`, incrementing `totalRounds` and resetting `openEndedCleanRounds = 0`.
- When `open_ended` produces `CLEAN`, `openEndedCleanRounds` increments; once `openEndedCleanRounds >= config.openEndedCleanRounds`, the pipeline advances to `adversarial` (if enabled) or immediately transitions to `clean` with `auditedHeadSha = targetHeadSha`.

### 3.5 Signal Filtering & Timely Observation Contract (Slice 6)

1. **Zero-vs-Unknown Unresolved Thread Fidelity:**
   - Keep `PrWatchState.unresolvedReviewThreads` backward-compatible: when the thread query succeeds and returns `0`, record `commentsObservedAt` as fresh while storing `0` (or distinguishing via `unresolvedReviewThreadsObserved: true` / preserving `0` in `PrWatchObservation`). `computeReviewCursor` treats a fresh observation with `0` threads as `knownZero` (distinct from `unknown`), so `0 -> 1` reliably fires `review_change` while `unknown -> N` on first read still seeds silently without a storm.
2. **External Issue Comments & Trusted Bot In-Place Edits:**
   - Reuse `isActionableTrustedBotReportComment` and `computeCommentRevision` from `packages/cli/src/commands/autofix-pr/bot-report-comments.ts` inside a shared pure helper `packages/cli/src/serve/server/pr-watch-signal-filter.ts`.
   - Classify each observed PR comment into `'actionable_human' | 'actionable_bot_report' | 'ignore'`:
     - Self comments (matching PR author / session bot self-signature) -> `'ignore'`.
     - Untrusted external users pasting bot HTML markers -> never elevated to trusted bot reports; follow normal author-association / trust checks.
     - Trusted bot comments edited in place (`commentRevision` changed) and transitioning out of running placeholders into actionable findings/FAIL -> `'actionable_bot_report'` firing `review_change` once per revision.
3. **CI Noise Filtering:**
   - Pure `classifyCiChecks(checkNames, statusContexts)` distinguishes `actionableFailing` from `noiseFailing` (`route`, `assign-pr-owner / assign`, `pr-self-report-label / label`, `pr-force-push-reminder`, `approval-gate / Evaluate approvals`, and cancelled non-CI review/precheck workflows) and excludes `Approval gate` from blocking CI completion.
   - `pr-watch-observation.ts` only fires `ci_failure` when `actionableFailing.length > 0` (or when rollup reports failure with no check-name breakdown available, failing safe).
4. **Hotspot Collision Grouping (`autofix-hotspot-conflict.ts` + `autofix-concurrency-gate.ts`):**
   - `AutofixGateRequest` gains optional `collisionGroupKey?: string`.
   - `AutofixConcurrencyGate` guarantees two invariants simultaneously:
     1. `running.size <= maxConcurrentRounds` (global ceiling), AND
     2. At most `1` running entry shares any non-empty `collisionGroupKey`.
   - If the head of the FIFO queue is blocked solely by a busy `collisionGroupKey`, the gate scans forward to dispatch the first eligible queued PR in a disjoint collision group (preventing head-of-line blocking).
   - `autofix-hotspot-conflict.ts` inspects live worktree `git diff --name-only <base>...HEAD` (via `execFile` with `NO_EXEC_CONFIG` and a tight 2.5s timeout, fail-open to `undefined` on error so git errors never stall repairs) and maps PRs touching shared hotspot files (files modified by >= 2 active PRs in the same clone) into deterministic connected-component `collisionGroupKey` values.

### 3.6 Fleet API & Web Shell Contract (Slice 7)

All additions to `GET /autofix-pr/fleet` are **optional fields** on `v: 1` for zero-breakage backward compatibility:

```ts
export interface AutofixFleetAuditEntry {
  prKey: string;
  prNumber?: number;
  prUrl?: string;
  sessionId: string;
  workspaceCwd: string;
  phase: PrWatchAuditPhase;
  targetHeadSha?: string;
  auditedHeadSha?: string;
  openEndedCleanRounds: number;
  requiredCleanRounds: number;
  totalRounds: number;
  maxAuditRounds: number;
  adversarialPassed: boolean;
  auditSessionId?: string;
  modelServiceId?: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | 'max';
  lastVerdict?: 'clean' | 'findings' | 'inconclusive';
  lastFindingsSummary?: string;
  updatedAt: string;
}

export interface AutofixFleetCollisionGroupSummary {
  groupKey: string;
  prKeys: string[];
  sharedFiles: string[];
  activePrKey: string | null;
}

// Optional extensions on AutofixFleetSnapshot (v: 1):
//   auditing?: AutofixFleetAuditEntry[];
//   auditStates?: AutofixFleetAuditEntry[];
//   collisionGroups?: AutofixFleetCollisionGroupSummary[];
```

- **New Route:** `POST /autofix-pr/fleet/audit`
  - **Route Ownership:** `selected-runtime` (resolved strictly from `workspaceCwd` / `workspaceId` + `sessionId` / `prKey`; fails closed with `workspace_not_found` / `workspace_untrusted` / `workspace_draining` / `audit_disabled`, **never falls back to primary runtime**).
  - **Rate-limit Tier:** `mutation`.
  - **Request Body:** `{ workspaceCwd?: string; workspaceId?: string; sessionId: string; prKey: string; prUrl?: string; headSha?: string; force?: boolean }`.
  - **Response:** `202` `{ ok: true, status: 'started' | 'queued' | 'already_running' | 'already_clean', auditSessionId?: string, prKey }` (or `404`/`501` on older daemons, which Web Shell degrades gracefully).
- **Web Shell Decision Triage Updates (`watch-fleet-model.ts` + `AutofixPrFleetBar.tsx` + `AutofixPrWatchesDialog.tsx`):**
  - Add `auditing` filter bucket and semantic badges: `Auditing (Open-ended N/M)`, `Adversarial Audit`, `Audited ✓`, `Audit Findings`, plus compact model/effort pill (e.g., `<model> · max`) and clickable audit session link.
  - Provide a mobile-friendly (>= 44px touch target) **Re-audit** button when `POST /autofix-pr/fleet/audit` is supported; silently hide when unsupported (`404`/`405`/`501`).
  - Keep `ready_to_merge` conservative: if `audit.enabled` is active and the current `headSha` has an active `findings_dispatched` or `needs_human` audit state, classify into `fixing` / `needs_human` rather than `ready_to_merge`.

---

## 4. Strict Per-Slice File Ownership Matrix (Parallel Dispatch Isolation)

To enable parallel development of Slices 5, 6, and 7 with zero merge-conflict thrashing:

| Slice                                                     | Exclusive New Files                                                                                                                                                              | Allowed Minimal Edits to Existing Files                                                                                                                                                                                                                                                                                                                                                                                                                   | Explicitly Forbidden Files                                                                                                                                                                                                                               |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Slice 5 (Audit Pipeline & Model/Effort Router)**        | `packages/cli/src/serve/server/autofix-post-fix-audit.ts` (+ `.test.ts`)<br>`packages/cli/src/serve/server/autofix-audit-model-router.ts` (+ `.test.ts`)                         | `packages/settings/src/config/serve-autofix-pr-schema.ts`<br>`packages/settings/schemas/settings.schema.json` (regenerated)<br>`packages/cli/src/serve/server/pr-watch-config.ts` (+ `.test.ts`)<br>`packages/cli/src/serve/server/pr-watch-store.ts` (+ `.test.ts`)<br>`packages/cli/src/serve/server/autofix-central-driver.ts` (+ `.test.ts`)<br>`packages/cli/src/serve/server/pr-watch-deps.ts`                                                      | `pr-watch-observation.ts`<br>`autofix-concurrency-gate.ts`<br>`routes/autofix-pr-fleet.ts`<br>`packages/sdk-typescript/**`<br>`packages/web-shell/**`                                                                                                    |
| **Slice 6 (Timely Signals, Noise Filter & Hotspot Gate)** | `packages/cli/src/serve/server/pr-watch-signal-filter.ts` (+ `.test.ts`)<br>`packages/cli/src/serve/server/autofix-hotspot-conflict.ts` (+ `.test.ts`)                           | `packages/cli/src/serve/server/pr-watch-observation.ts` (+ `.test.ts`)<br>`packages/cli/src/serve/server/autofix-concurrency-gate.ts` (+ `.test.ts`)                                                                                                                                                                                                                                                                                                      | `autofix-central-driver.ts`<br>`pr-watch-store.ts`<br>`serve-autofix-pr-schema.ts`<br>`pr-watch-config.ts`<br>`routes/autofix-pr-fleet.ts`<br>`packages/web-shell/**`                                                                                    |
| **Slice 7 (Fleet Audit API, SDK & Web Shell UX)**         | `packages/web-shell/client/components/autofixPr/watch-fleet-audit.ts` (+ `.test.ts`)<br>`packages/web-shell/client/components/autofixPr/AutofixPrAuditBadge.tsx` (+ `.test.tsx`) | `packages/cli/src/serve/routes/autofix-pr-fleet.ts` (+ `.test.ts`)<br>`packages/cli/src/serve/server/telemetry.ts`<br>`packages/sdk-typescript/src/daemon/types.ts`<br>`packages/web-shell/client/components/autofixPr/{watch-fleet-model,autofix-pr-start-client,use-autofix-pr-fleet,AutofixPrFleetBar,watch-fleet-messages}*`<br>`packages/web-shell/client/components/dialogs/AutofixPrWatchesDialog.tsx`<br>`docs/developers/qwen-serve-protocol.md` | `autofix-central-driver.ts`<br>`autofix-concurrency-gate.ts`<br>`pr-watch-store.ts`<br>`pr-watch-observation.ts`<br>`packages/settings/**`<br>`SessionOverviewPanel.tsx`<br>`WebShellSidebar.tsx`<br>`App.tsx` (0 lines preferred, hard cap <= 10 lines) |

**Integration order:** `Slice 5 -> Slice 6 -> Slice 7` (with a thin post-merge wiring glue only if connecting Slice 6's `computeCollisionGroups` into `autofix-central-driver.ts` and Slice 5's audit state provider into `routes/autofix-pr-fleet.ts` — each slice defines clean optional callback interfaces so all 3 build and test green independently).

---

## 5. Security, Trust Boundaries, and Constraints

1. **User/system settings scope:** `serve.autofixPr.audit.*` must be ignored at repository workspace scope; untrusted repositories cannot inject audit prompts, override models/channels, or raise `maxConcurrentAudits`.
2. **No ambient `process.env` reads in `packages/cli/src/serve/**`:** All new serve modules receive `env` via dependency injection (`process-env-guard.test.ts`).
3. **Fail-closed workspace isolation:** Audit session creation and `POST /autofix-pr/fleet/audit` resolve the target runtime strictly by workspace ID/cwd and assert `runtime.trusted` and `runtime.generationGuard.assertOpen()`; unknown, untrusted, draining, or removed workspaces fail closed and never fall back to `registry.primary`.
4. **Read-only audit isolation:** Audit sessions inspect diffs/files read-only and never run `git commit`, `git push`, `gh pr merge`, or mutate the owning PR's worktree; all code edits happen exclusively through the owning PR session's normal repair workflow.
5. **Bounded loops and quota discipline:** `maxAuditRounds` caps findings-fix-reaudit loops (default 5); `auditedHeadSha` prevents duplicate audits on unchanged heads; 403/429 fallback stops after exhausting the bounded `fallbackModelServiceIds` list (`<= 8`) rather than infinite-retrying.
6. **Ratchet & bundle hygiene:** Keep `autofix-central-driver.ts`, `pr-watch-observation.ts`, `AutofixPrWatchesDialog.tsx`, and `App.tsx` well within TS file-size and web-shell bundle budgets by isolating new logic into dedicated `kebab-case.ts` / `PascalCase.tsx` modules.

---

## 6. Validation Plan and Acceptance Criteria

### Per-Slice Acceptance Criteria

- **Slice 5:**
  1. Schema validation & config resolution cover all `serve.autofixPr.audit.*` defaults, clamping/warnings, and workspace-scope rejection.
  2. Model router resolves exact `modelServiceId` (provider-qualified `<model>(<provider>)` or bare `<model>`) with `reasoningEffort: 'max'`, falls back cleanly across `fallbackModelServiceIds` on 403/429/unregistered errors, and surfaces explicit error/fallback telemetry when exhausted.
  3. Post-fix audit state machine enforces: `open_ended` requires `openEndedCleanRounds` (default 2) consecutive `CLEAN` passes before `adversarial`; `FINDINGS` at either stage re-enqueues a repair round on the owning session and resets clean rounds; `maxAuditRounds` exhaustion escalates to `needs_human`; `CLEAN` persists `auditedHeadSha` and ignores duplicate triggers for the same head; malformed/missing verdict is treated as `inconclusive`, never `CLEAN`.
  4. Daemon restart recovers non-terminal audit state cleanly without losing `auditedHeadSha` or duplicating completed audits.
- **Slice 6:**
  1. `unresolvedReviewThreads` transitioning `0 -> 1` (with fresh `commentsObservedAt`) triggers `review_change`, while first-ever observation `unknown -> 2` seeds silently without firing.
  2. Trusted bot in-place report edits (e.g., `/verify-pr` placeholder -> findings) trigger once per revision and stay silent when unedited; untrusted users pasting bot markers are never elevated; self comments never self-trigger.
  3. Non-code-CI noise (`route`, `assign-pr-owner / assign`, `pr-self-report-label / label`, cancelled `precheck-pr / precheck`) does not trigger false `ci_failure`; real test/lint/E2E failures trigger immediately regardless of pending `Approval gate` / `verify`.
  4. `AutofixConcurrencyGate` serializes two PRs sharing a `collisionGroupKey` (`1` active) while running a disjoint PR concurrently up to `maxConcurrentRounds`, without head-of-line blocking.
- **Slice 7:**
  1. `GET /autofix-pr/fleet` preserves `v: 1` compatibility while exposing optional `auditing`, `auditStates`, and `collisionGroups`; `POST /autofix-pr/fleet/audit` enforces workspace trust/generation fail-closed semantics and registers normalized telemetry.
  2. Web Shell displays audit phase badges, model/effort badge, audit session link, `Auditing` filter bucket, and >= 44px mobile **Re-audit** control; all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) pass exact-key parity and non-English render tests.
  3. Older daemons omitting audit fields or returning 404 on `POST /autofix-pr/fleet/audit` degrade silently with zero console errors.

### Verification Commands (Required per Slice)

- `npm run build && npm run typecheck`
- Targeted Vitest unit/component suites in `packages/settings`, `packages/cli`, `packages/sdk-typescript`, and `packages/web-shell`
- ESLint (`--max-warnings=0`), Prettier check, and `node scripts/ts-file-size-ratchet.mjs`
- At least two consecutive clean open-ended self-audit passes + adversarial check on each slice's full diff before completion.

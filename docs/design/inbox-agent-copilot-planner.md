# Inbox Agent Copilot Planner (Slice C2): Layer 0 Clustering & Typed Action Planning

[English](inbox-agent-copilot-planner.md) | [简体中文](inbox-agent-copilot-planner.zh-CN.md)

## Status

Implemented (Slice C2 core planner modules and unit tests only; HTTP route wiring, SDK types, execution endpoints, and Web Shell UI are out of scope for this slice).

## Problem Statement

The existing read-only inbox triage module (`packages/cli/src/serve/inbox/triage.ts`) accepts at most 24 events per model call and returns only advisory grouping prose (`human | watch | info`). Under real multi-workspace daemon load, two bottlenecks appear:

1. **Budget starvation**: Hundreds of routine `pr_merged_cleanup` events, already-active (`busy`/`waiting`/`watching`) sessions, observer-role PR notifications (`review`/`verify`), and duplicate bindings of the same PR URL across multiple sessions exhaust the 24-item LLM window before real actionable `pr_attention` or error events reach the model.
2. **No structured action proposals**: Users still have to manually translate triage summaries into concrete next steps, while free-form LLM-generated prompts or shell commands would expose target sessions to prompt injection and unsafe automation.

## Goals & Scope Boundaries

### Goals

- Deterministically denoise, suppress, and PR-URL-cluster inbox events in **Layer 0** (`packages/cli/src/serve/inbox/cluster.ts`) _before_ applying the 24-item model batch cap.
- Produce structured, typed action proposals from a **closed action catalog** and **server-owned playbook templates** (`packages/cli/src/serve/inbox/plan.ts`) with strict fail-closed local verification.
- Guarantee architectural prompt-injection immunity for target sessions by rendering `promptPreview` exclusively from canonical server templates parameterized only by validated positive integer PR number(s) (`{ prNumber }` or merged `{ prNumbers }`, capped at `MAX_PROMPT_PRS = 8`).
- Preserve full event coverage (`groups` and `actions` cover every unique input event ID exactly once) and graceful degradation when the model fails or returns invalid output.

### Non-Goals (Out of Scope for Slice C2)

- Executing actions (archiving sessions, dispatching prompts to sessions, or modifying git worktrees).
- Auto-merging pull requests, auto-approving permissions/questions, or emitting freeform shell commands.
- Editing `events.ts`, `collector.ts`, `triage.ts`, `conversation.ts`, `routes/inbox-agent.ts`, `sdk-typescript`, or `web-shell`.

## Proposed Solution

### 1. Layer 0 Deterministic Denoising & Clustering (`packages/cli/src/serve/inbox/cluster.ts`)

`clusterInboxEvents(events, evidenceByEventId)` runs a deterministic 4-stage pipeline on deduplicated events (latest `occurredAt` wins; equal-timestamp ties favor `permission_requested` and `question_asked`):

1. **Identity validation & unique PR matching**: Evidence in `evidenceByEventId` is accepted only when `evidence.workspaceId === event.workspaceId && evidence.sessionId === event.sessionId`. Linked PR evidence (`matchEventPrEvidence`) requires a unique `(eventId, version)` match inside `evidence.prs`.
2. **L0 clean-archive separation (`autoCleanEvents`)**: Separates `pr_merged_cleanup` events that have trusted validated evidence with `state === 'idle'`, `watching === false` (an unknown or probe-failed watch status fails closed as watched), no open non-observer sibling PR on the session (`!sessionHasOpenPr(evidence)`), unique PR evidence where `pr.status !== 'human'` and (`pr.signal === 'merged'` or legacy `pr.signal === undefined && pr.status === 'clear'`), and `!hasWorktree || worktreeRemoved === true`. Merged PRs with an unremoved active worktree (`hasWorktree && !worktreeRemoved`) are **not** auto-cleaned; they continue to `modelCandidates` so the planner can propose `post_merge_worktree_cleanup` (unless the session still has an open PR).
3. **Active / observer suppression (`suppressedEvents`)**: Suppresses non-blocker events where `evidence.state === 'busy' || evidence.state === 'waiting'`, where `effectiveWatching(event, evidence, pr) === true` (using PR-scoped `pr.watching` when present on `pr_attention` and session-wide `evidence.watching` otherwise), where `pr_merged_cleanup` belongs to a session that still has an open non-observer PR (`'Session has open pull request'`), or `pr_attention` events whose uniquely matched PR has `role === 'review' || role === 'verify'`. Hard blockers (`permission_requested`, `question_asked`, `pr_ready_to_merge`, `daemon_issue`, unknown kinds, missing evidence, `evidence.state === 'human'`, `pr_*` missing unique PR evidence, or `pr_merged_cleanup` with `pr.status === 'human'`) are **never** suppressed.
4. **PR URL clustering (`clusters`, `clusteredDuplicates`, `modelCandidates`)**:
   - `canonicalPrUrlKey(url)` normalizes host and path case-insensitively, strips query/fragment, trailing slashes, and `/files`, `/commits`, `.diff`, `.patch` suffixes in linear $O(n)$ time with zero catastrophic-backtracking regexes.
   - Remaining clusterable events (excluding `permission_requested`, `question_asked`, and `evidence.state === 'human'`) sharing a canonical PR URL are grouped into an `InboxPrCluster` with `clusterId = sha256(canonicalUrl)` and separate `ownerEventIds` vs `observerEventIds`.
   - Only the single highest-priority representative per PR cluster enters `modelCandidates` (ranking verified human blockers > evidenced `pr_attention` with `create` > `other` > observer > signal severity > evidenced errors/cleanups/completions > missing-evidence/unknown-kind fallback > newer `occurredAt` > lexicographical `id`), ensuring missing-evidence items never crowd evidenced actionable events out of the 24-item model batch and duplicate PR bindings across multiple sessions consume only 1 LLM slot.
   - `stats: InboxPlanStats` satisfies the exact partition invariant: `totalEvents === autoCleanCandidates + suppressedActiveCount + clusteredCount + modelCandidates.length`.

### 2. Typed Action Catalog & Fail-Closed Planner (`packages/cli/src/serve/inbox/plan.ts`)

#### Closed Action Catalog

- `InboxActionKind`: `'archive_session' | 'dispatch_playbook' | 'escalate_human' | 'defer'`
- `InboxPlaybookId`:
  - `'resolve_pr_conflict'`
  - `'investigate_pr_ci'`
  - `'address_pr_review'`
  - `'post_merge_worktree_cleanup'`
  - `'retry_transient_error'`
  - `'summarize_sub_session'`
- `renderPlaybookPrompt(playbookId, ctx?)`: Server-owned canonical template lookup. Accepts only optional validated positive safe integers (`prNumber` or up to `MAX_PROMPT_PRS = 8` deduplicated `prNumbers`); untrusted text (`summary`, `title`, `tailExcerpt`, `failingChecks`, model prose) is never interpolated.
- `computeActionId(input)`: Deterministic `sha256` hex digest over the canonical JSON tuple `[kind, workspaceId ?? null, sessionId ?? null, eventId, eventVersion, playbookId ?? null]` (extending with sorted `prNumbers` when a merged multi-PR action consolidates `> 1` PRs so a stale single-PR approval cannot match an expanded multi-PR candidate).

#### Planning Pipeline (`planInboxActions`)

1. **Bounded trusted inspection**: Inspects sessions only when `workspaceId && trustedWorkspaceIds?.has(workspaceId) && sessionId`, caching one snapshot per `(workspaceId, sessionId)` pair per call. Returned snapshots are validated with Zod (`title` bounded to `<= 200` chars, `tailExcerpt <= 600` chars, `prs <= 24` entries, `failingChecks <= 10` entries), extra fields (such as raw transcripts) are stripped, and identity match is enforced.
2. **Deterministic L0 actions**:
   - `autoCleanEvents` become `kind: 'archive_session', risk: 'low', executable: true` under the `'info'` group `"Ready to archive merged sessions"`.
   - `suppressedEvents` become `kind: 'defer', risk: 'low', executable: false` under `'watch'` groups.
   - If `modelCandidates` is empty and no `question` is provided, `planInboxActions` skips calling `run` and returns a concise deterministic summary. When `question` is non-empty, `run` is still invoked once to answer the question while keeping L0 actions intact.
3. **Bounded multi-batch LLM planning (`<= 24` per batch, up to `10` batches / `240` candidates)**: Chunks `modelCandidates` into batches of up to 24 items (`MODEL_BATCH_LIMIT = 24`, `MAX_MODEL_BATCHES = 10`), sending untrusted-data-framed JSON (prompt capped at 96 KiB bytes; reply capped at 64,000 chars) requesting strict JSON `{ answer, groups, proposals }`. Unknown keys, out-of-batch IDs, or duplicate IDs reject that batch's reply cleanly while preserving valid sibling batches and all L0 actions; matching `(disposition, title, reason)` groups merge across batches.
4. **Local fail-closed policy enforcement & same-session consolidation**:
   - Hard blockers always enforce `disposition: 'human'` and `kind: 'escalate_human', risk: 'high', executable: false`.
   - `dispatch_playbook` is accepted as `risk: 'medium', executable: true` only when the session is trusted, idle, and `watching === false`, and the playbook matches the event kind and PR/worktree preconditions:
     - `resolve_pr_conflict` / `investigate_pr_ci` / `address_pr_review`: `pr_attention` with unique PR match, `role !== 'review' && role !== 'verify'`, and `signal !== 'merged' && signal !== 'mergeReady'`.
     - `post_merge_worktree_cleanup`: `pr_merged_cleanup` with unique PR match (`status !== 'human'`, `signal` omitted or `'merged'`) and `hasWorktree === true && !worktreeRemoved`.
     - `retry_transient_error`: `turn_errored` or `sub_session_failed`.
     - `summarize_sub_session`: `sub_session_completed`.
   - `promptPreview` is always generated by `renderPlaybookPrompt(...)` on the server; model-supplied `promptPreview` fields are rejected by `z.strictObject`.
   - `archive_session` from the model is accepted as `risk: 'low', executable: true` only for idle, `watching === false`, no-active-worktree sessions with kind `pr_merged_cleanup`, `turn_completed`, or `sub_session_completed`.
   - **Same-session consolidation**: Executable actions targeting the same `(workspaceId, sessionId)` are consolidated so one batch approval never collides with the executor's per-target concurrency lock: a `dispatch_playbook` takes precedence over `archive_session` on the same session (deferring the archive and rewriting any earlier duplicate-archive deferrals on the same session to `'Session has a queued playbook action'`, moving deferred L0 archive events out of the `"Ready to archive merged sessions"` group into deferred `'watch'` groups and reducing `autoCleanCandidates` to surviving executable archives without inflating `suppressedActiveCount`); duplicate `archive_session` entries defer to the first archive; multiple `dispatch_playbook` entries with the same `playbookId` merge their validated PR numbers (up to 8) into one `renderPlaybookPrompt(playbookId, { prNumbers })` dispatch, recompute `actionId` with the sorted merged `prNumbers`, attach internal `mergedEvents` so the executor revalidates every merged sibling's event version on `/execute` (returning `skipped_stale` if any sibling changed), include `promptText` and sorted `mergedEvents` refs in the execution idempotency key so expanded prompts or updated sibling evidence are never silently deduplicated, and defer merged siblings (for merged multi-PR actions with `prNumbers.length > 1`, the HTTP route omits the PR-scoped `watchKey` so the executor runs a fail-closed session-wide PR watch check, while single-PR actions keep their PR-scoped `watchKey`; internal `prNumbers` and `mergedEvents` are always stripped from the REST payload); conflicting playbooks on the same session defer to the higher-priority queued playbook. Deduplicated batch answers are joined up to the 4,000-character schema ceiling (with an explicit `…` marker only when joined multi-batch answers exceed 4,000 chars, dropping any trailing unpaired UTF-16 high surrogate before appending `…`).
   - Rejected, missing, malformed, or overflow (`> 240`) candidates fall back deterministically to `escalate_human` (`risk: 'high', executable: false`). When any batch fails or has rejected/missing output, `incomplete: true` is returned with a safe fallback answer while preserving all L0 actions and never leaking raw exception messages.
   - Clustered duplicates attach to their representative's group (when disposition floor is met) or a dedicated fallback group, receiving `defer` (non-blockers) or `escalate_human` (blockers), preserving the exact-once coverage invariant across all unique event IDs.

## Design Decisions & Rationale

- **Inspect before clustering**: L0 auto-clean, active suppression, and PR URL clustering depend on live session state (`idle`/`busy`/`waiting`/`watching`, `hasWorktree`, and matched PR `url`/`role`/`signal`). Because `inspect` reads local daemon state and caches per `(workspaceId, sessionId)`, inspecting deduplicated events upfront lets L0 absorb hundreds of cleanups before spending any LLM tokens.
- **Truncate descriptive strings, reject oversized `prs`**: Bounding `title` (`200`), `tailExcerpt` (`600`), and `failingChecks` (`10`) via Zod transforms avoids falsely failing closed on verbose real sessions, while `.max(24)` on `prs` matches `triage.ts` and prevents silently dropping a matching PR record.
- **No freeform prompts in the action contract**: Separating advisory display text (`title`/`reason`) from executable target-session input (`promptPreview` from `renderPlaybookPrompt`) eliminates cross-session prompt injection even if a malicious PR comment compromises the planner model's prose.

## Constraints & Risks

- **Advisory prose remains untrusted**: `answer`, group `title`/`reason`, and action `title`/`reason` are model-generated text and must still be rendered as plain text (never HTML or executable instructions) by downstream UI layers.
- **Snapshot freshness at execution time**: Slice C2 only produces _proposed_ actions bound to `(eventId, eventVersion, actionId)`. Downstream execution endpoints (future slices) must re-verify workspace trust, session liveness/idle state, event version freshness, and user confirmation before executing any `executable: true` action.
- **Cancellation**: Callers must pass an `AbortSignal` bound to the HTTP request and model runner; `planInboxActions` checks cancellation before work, after each `inspect`, and after `run`.

## Validation Plan & Acceptance Criteria

Verified by collocated unit suites `packages/cli/src/serve/inbox/cluster.test.ts` and `packages/cli/src/serve/inbox/plan.test.ts` alongside regression checks on `packages/cli/src/serve/inbox/triage.test.ts`:

- Linear-time PR URL canonicalization across case, slash, suffix, query, fragment, and adversarial input variants.
- Exact deduplication and L0 classification (clean-archive vs active worktree vs active/watching/observer suppression vs non-suppressible blockers).
- 500-event real-load scale verification: 400 `pr_merged_cleanup` (no worktree) + 50 duplicate multi-session PR bindings + 20 owned `pr_attention` + blockers + active sessions confirm all 400 L0 cleanups become executable `archive_session`, duplicates collapse via clustering, owned `pr_attention` are not starved out of the 24-item LLM batch, and every unique event ID appears exactly once in `groups` and `actions`.
- Adversarial model replies attempting to downgrade `permission_requested`, `question_asked`, `pr_ready_to_merge`, `daemon_issue`, untrusted workspaces, `watching` sessions, `review`/`verify` PR roles, mismatched playbooks, or active-worktree archives are all blocked fail-closed.
- Prompt injection payloads in `tailExcerpt`, `title`, `summary`, and model `reason` never appear in `promptPreview`, and extra fields in `inspect` or model replies are stripped/rejected.
- Model exceptions and malformed JSON degrade cleanly with `incomplete: true`, preserve L0 archive actions, and leak no raw error text.
- `AbortSignal` cancellation is honored before start, during `inspect`, and during `run`.

## Follow-Up Integration Notes

- Downstream HTTP/route integration (`routes/inbox-agent.ts`) can supply a richer `InboxSessionEvidence` inspector (adding `hasWorktree`, `worktreeRemoved`, `watching`, `title`, `tailExcerpt`, and structured `prs` fields) and call `planInboxActions` in place of or alongside `triageInbox`.
- Downstream execution routes must validate `actionId`, `(eventId, eventVersion)` (plus every merged sibling in `mergedEvents`), workspace trust, and live session eligibility again at execution time, using `renderPlaybookPrompt(playbookId, { prNumber } | { prNumbers })` directly (capped at `MAX_PROMPT_PRS = 8`) rather than trusting any client-submitted prompt text.

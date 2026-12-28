# Web Shell Watch and Fix Optimization — Slice 2: Trusted Bot In-Place Reports, `needsHuman` Deduplication, and Watch Profile

[English](2026-12-15-watch-and-fix-s2-reports-dedup-profile.md) | [简体中文](2026-12-15-watch-and-fix-s2-reports-dedup-profile.zh-CN.md)

**Status:** Implemented (branch `feat/watch-and-fix-s2-reports-dedup-profile`)
**Date:** 2026-12-15

## 1. Problem Background

Field telemetry from the local 4170 daemon running long-lived `/autofix-pr` watch loops exposed three recurring operational gaps:

1. **Bot verification/review reports edited in place never wake Watch:** `snapshot.ts` unconditionally returns `'ignore'` for every `Bot` `issue_comment`, and `isNew()` tracks comment identity solely by GraphQL node `id` without inspecting `updatedAt` or body changes. Automated flows such as `/verify-pr` post a running placeholder comment first and later edit that same comment in place with Findings or `FAIL` verdicts; Watch misses every such update.
2. **`needsHuman` accumulates duplicate rows and never clears resolved items:** `reply.ts` previously deduplicated `needsHuman` only by exact `(sha, text)` equality. Across multi-round watches (for example PR `#19862` and `#19848`), the same unresolved review thread (such as `PRRT_kwDOPB-92c7CqOVI`) was written up to 6 times across consecutive head SHAs, and entries remained stuck in state even after the thread was resolved, the failing check turned green, or a subsequent fix head was pushed.
3. **Hard-coded push budget and missing long-session profile controls:** Long PR watches regularly run 20–40 rounds, yet `MAX_PUSHES = 20` is fixed in code with no configuration path. There is also no way to configure default round instructions, opt into a proactive first-round self-audit (`auditOnStart`), surface lightweight classification hints for known external CI noise (`Check lint gate freshness`, `Host load gate`), or advertise a context-compression ratio threshold to reduce manual `/compress` invocations.

## 2. Goals and Strict Boundaries

### Goals

- Detect trusted, structured bot `issue_comment` reports (including in-place edits via revision watermarks) without re-introducing noise from coverage/CLA/patrol/lifecycle bots or running placeholders, and without allowing untrusted users to spoof trusted markers.
- Deduplicate `needsHuman` entries using stable normalized keys (updating `sha`/`at`/`text` in place instead of appending duplicates) and automatically prune entries whose linked review thread is resolved, whose linked check has turned green, or that are superseded by a newer pushed fix head.
- Load optional watch profile settings safely from operator user `settings.json` (`autofixPr` block) with environment-variable overrides, wire configurable `maxPushes` into `push`/`round`/`status`/`schedule`, and surface `proactiveAuditDue`, `ciNoiseHints`, and `autoCompressRecommended` in `round-begin`.
- Keep all new logic in dedicated `kebab-case.ts` modules with minimal wiring in existing files to respect the repository TS/test file-size ratchets.

### Non-Goals (Owned by Slices 1/3/4)

- Do not modify `packages/cli/src/commands/autofix-pr/prepare.ts`.
- Do not modify `packages/core/src/tools/autofix-pr.ts` or `packages/core/src/skills/bundled/autofix-pr/SKILL.md`.
- Do not modify `packages/cli/src/serve/**` or `packages/web-shell/**`.
- Do not add `autonomous` or `workspaceMode` fields to `AutofixPrState`.

## 3. Design

### 3.1 Trusted Bot Reports & In-Place Edit Detection (`bot-report-comments.ts`)

1. **GraphQL query & probe coverage:**
   - Extend `CommentNode` with optional `updatedAt?: string`.
   - Select `updatedAt` on `comments(last: 100).nodes` in `PR_QUERY`, `PR_REPLY_QUERY` (with `PR_REPLY_QUERY_LEGACY` fallback on older GHES hosts that reject `updatedAt`), and `comments(last: 100).nodes` (with `pageInfo { hasPreviousPage }`) in `GATE_PROBE_QUERY`.
   - Fold every returned comment's sorted `id:updatedAt` digest into `buildProbeFingerprint()` so in-place edits of any on-page comment (not only the latest one, and independent of `pullRequest.updatedAt`) invalidate Stage 1 probes; return `undefined` (fail closed) when the comments page is truncated, while keeping fingerprint equivalence when `updatedAt` is absent in legacy fixtures.
   - Include `commentRevisions` digest in `gateStateSig()` so local revision updates reset idle backoff cleanly.
2. **Classification & trust boundary:**
   - `classify()` continues to evaluate non-bot authors with unchanged association rules — an untrusted external `User` pasting `<!-- qwen-verify-pr -->` remains `'untrusted'` and is never promoted.
   - For `Bot` `issue_comment` nodes, `classify()` consults `isActionableTrustedBotReportComment(body, trustedMarkers)`:
     - Default trusted markers: `<!-- qwen-verify-pr`, `<!-- qwen-triage:verify`, `<!-- qwen-review`, plus validated user markers from `autofixPr.trustedBotReportMarkers` (trimmed, length `>= 4`, capped).
     - Always-ignored bot markers take precedence (outside fenced/inline code): `<!-- td-patrol-ci-fail`, `<!-- qwen-triage lifecycle`, `<!-- qwen-review-ack`, `<!-- qwen-review-fixed-ruling`, `<!-- qwen-review-suggestion-summary`, `<!-- qwen-review-salvaged`, `<!-- qwen-review-deferred`, `<!-- qwen-review docs-only-medium`, `<!-- autofix-eval|rearm|base-updated|milestone`, and `<!-- pr-force-push-reminder`. Line-start precedence is intentionally conservative: a trusted report quoting an ignored marker at the start of a line outside code fences is treated as ignored, trading at worst a missed wake for never producing a spurious wake.
     - Running placeholders are ignored: leading header `<!-- qwen-triage:verify-state=running -->` / `:running` markers, empty visible bodies, or short in-progress placeholder prose without substantive findings/verdicts. Quoted `verify-state=running` lines inside report prose do not suppress a finished report.
     - Clean terminal verify verdicts in the leading header (`passed:merge_ready`, `incomplete:skipped`, `incomplete:cancelled`) return `'ignore'` so green or cancelled runs do not wake Watch.
     - Ordinary bots (codecov, CLA, dependabot, generic workflow summaries) lack trusted markers and remain `'ignore'`.
3. **Revision watermark (`commentRevisions?: Record<string, string>`):**
   - `computeCommentRevision(node)` computes `${node.updatedAt ?? ''}:${sha256(normalizeNewlines(node.body)).slice(0, 16)}`.
   - `isSameCommentRevision(recorded, current)` treats two revisions as equal when their hashes match and either timestamps match or one side omitted `updatedAt` (older GHES fallback); if both sides carry timestamps and the timestamp advanced (e.g., a fresh verify run producing the same failure text), it treats the revision as new.
   - Both `AutofixPrState` and `AutofixPrGateCursor` store optional `commentRevisions?: Record<string, string>`, bounded via `pruneCommentRevisions()` (keeping all on-page IDs plus newest off-page entries up to cap). `AutofixPrHistory` carries them across cleanup/`prepare` relocation and re-prepare; a seen handled report with no recorded watermark stays silent instead of being answered again.
   - In `buildGateSnapshot()` and `buildSnapshot()`, an actionable trusted report comment wakes whenever its current revision differs from the recorded revision even if its `id` is already in `reportedCommentIds` / `handledCommentIds`, and stays quiet once that revision is recorded.
   - `buildSnapshot()` defaults to the built-in marker constant (with `buildGateSnapshot()` likewise) so direct calls are independent of host user settings; real runtime entrypoints (`takeSnapshot`, gate `runSnapshot`, `replyLocked`) load the watch profile once and pass configured markers explicitly.
   - In `reply.ts`, actionable comments in `offer.comments` are allowed to be re-handled at their new revision without duplicating IDs in `handledCommentIds`, and `state.commentRevisions` advances atomically with handled state using the revision recorded in the round snapshot (`takeSnapshot` writes per-comment revisions to the snapshot file). If the bot edited again before `reply` fetched the PR, the round-read revision is recorded instead of the live revision so the next poll wakes on the new edit.

### 3.2 `needsHuman` Stable-Key Deduplication & Auto-Pruning (`needs-human-dedup.ts`)

1. **Stable normalized key (`needsHumanKey(text)`):**
   - Extracts deterministic anchors in priority order:
     - Review thread ID `PRRT_...` -> `thread:<id>`
     - Comment / review IDs (`PRRC_...`, `IC_...`, `PRR_...`, `#discussion_r<n>`) -> `comment:<id>` / `review:<id>` / `discussion:<n>`
     - Explicit check attempt keys (`<check>@<40-hex>@<attempt>`) -> `check-attempt:<normalizedCheck>@<attempt>` (keeping distinct attempts on the same head separate as required by existing re-run contracts)
     - Normalized fallback text with volatile 40-hex SHAs and whitespace normalized.
2. **Upsert merge (`mergeNeedsHuman`):**
   - Deduplicates any pre-existing bloated entries in `state.needsHuman` first (self-healing legacy state files such as PR `#19862`).
   - Exact `(sha, text)` matches are preserved as no-ops (preserving `at` and avoiding duplicate `needsHuman` activity events).
   - Matching keys with a newer `sha` or updated `text` remove the existing entry and re-append the refreshed one at the newest position (rather than appending a duplicate), keeping the list bounded by `MAX_NEEDS_HUMAN`; the trim evicts the oldest untouched entry.
3. **Auto-pruning (`pruneNeedsHuman`):**
   - Builds live context from `pr` and `state` in `takeSnapshot()` (`snapshot.ts`) and `replyLocked()` (`reply.ts`, including newly resolved threads right after `resolveReviewThread` succeeds):
     - Prunes entries linked to resolved review threads (`thread.isResolved === true` or resolved in the current `reply` run, matching `PRRT_` thread IDs, `PRRC_` comment IDs, and `#discussion_r<n>` links); when `reviewThreads` page 1 is truncated (`hasNextPage`), entries pinning an unseen thread/comment are preserved rather than misclassified as removed.
     - Prunes check-linked entries when the referenced check is green on `pr.headRefOid` and has no failing or pending attempt (only when live checks were fetched for the watch's known head, not lagging/truncated/stale-headed, and aligning with snapshot's pass/fail/pending tri-state so completed neutral conclusions such as `CANCELLED` fall through instead of pinning forever); `reply` without fetched checks keeps check-linked entries. Without a recorded status, an already-handled report stays silent rather than re-offering.
     - Prunes merge-conflict entries when `pr.mergeable === 'MERGEABLE'`.
     - Prunes older-head entries (`item.sha !== headSha` when `pushedShas.includes(headSha)`) that are not pinned to a still-unresolved review thread or still-failing/pending check.

### 3.3 Watch Profile, Push Budget, CI Noise Hints & Auto-Compress Signal (`watch-profile.ts`)

1. **Safe operator-scoped loading:**
   - Reads only user-level `settings.json` (`join(getGlobalQwenDirLite(env), 'settings.json')`) using `readRegularFile(..., { followSymlinks: true })` (non-blocking, regular-file verified, allowing dotfiles/stow symlinks) and `stripJsonComments`, overlaid by `QWEN_AUTOFIX_PR_*` environment variables.
   - Never reads untrusted PR repository `.qwen/settings.json` so fork PRs cannot inject `defaultInstructions` or `trustedBotReportMarkers`.
   - Fields and bounds:
     - `defaultInstructions` (`QWEN_AUTOFIX_PR_DEFAULT_INSTRUCTIONS`): control/format characters stripped, collapsed to a single line, and silently truncated to `<= MAX_INSTRUCTIONS_CHARS` (unlike the explicit instructions-file path in `schedule.ts`, which throws on over-length input).
     - `auditOnStart` (`QWEN_AUTOFIX_PR_AUDIT_ON_START`): boolean, default `false`.
     - `maxPushes` (`QWEN_AUTOFIX_PR_MAX_PUSHES`): integer in `[1, 100]` (`> 100` clamped to `100`, invalid/`<= 0` falls back to `MAX_PUSHES = 20`).
     - `autoCompressContextRatio` (`QWEN_AUTOFIX_PR_AUTO_COMPRESS_CONTEXT_RATIO`): float in `[0.2, 0.95]` (`(0, 0.2)` clamped to `0.2`, `(0.95, 1)` clamped to `0.95`, invalid/`<= 0`/`>= 1` falls back to `0.65`).
     - `trustedBotReportMarkers` (`QWEN_AUTOFIX_PR_TRUSTED_BOT_REPORT_MARKERS`): up to 32 trimmed strings (`4..200` chars each).
2. **State and command wiring:**
   - `state.ts`: adds validated optional fields `commentRevisions?: Record<string, string>`, `auditOnStart?: boolean`, and `maxPushes?: number` on `AutofixPrState` (and `commentRevisions` on `AutofixPrGateCursor`).
   - `schedule.ts`: applies `defaultInstructions` when no explicit instructions file is requested and records file-configured `auditOnStart` / `maxPushes` on watch state; environment overrides (`QWEN_AUTOFIX_PR_*`) are per-invocation and never frozen into durable state.
   - `push.ts`, `round.ts`, `status.ts`: enforce and report `resolveEffectiveMaxPushes(state, profile)` (`env > state.maxPushes > settings.json > 20`).
   - `round.ts` (`round-begin`):
     - Emits `proactiveAuditDue: true` when `auditOnStart` is enabled on a fresh first round (`pushCount === 0`, no prior summary/handled items, `action === 'wait'`, not lagging).
     - Emits `ciNoiseHints` for known external CI noise matched in failed check names or fetched CI logs (`Check lint gate freshness` -> `merge_base`; `Host load gate` / runner disconnect -> `rerun_or_wait`).
     - Emits `autoCompressRecommended: { threshold, recommended, contextRatio?, hint }` using configured `autoCompressContextRatio` and optional `--context-ratio` / `QWEN_AUTOFIX_PR_CONTEXT_RATIO`. This field is intentionally emitted on every `round-begin` even without explicit configuration (reporting the default `0.65` threshold and static guidance) so runtime/UI consumers always receive the active threshold; `recommended` flips to `true` only when a supplied context ratio reaches that threshold.

## 4. Constraints & Acceptance Criteria

- Unconfigured watches behave identically to `main` (`maxPushes = 20`, no `proactiveAuditDue`, no extra state keys, all existing `autofix-pr` tests pass unmodified).
- Older GHES hosts rejecting `updatedAt` degrade cleanly across `snapshot --gate`, `snapshot`, and `reply`.
- Bot running placeholders, `<!-- td-patrol-ci-fail`, `<!-- qwen-review-ack`, coverage/CLA bots, and `passed:merge_ready` verify reports remain silent; in-place edits to actionable Findings/FAIL reports wake exactly once per distinct revision.
- Repeated `needsHuman` writes for the same `PRRT_` thread across 6 rounds collapse to 1 item and auto-clear once resolved.
- Production and test file-size ratchets pass without exceeding limits.

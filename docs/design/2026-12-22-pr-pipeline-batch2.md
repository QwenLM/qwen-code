# High-Volume PR Maintenance Pipeline (Batch 2: S4–S6)

[English](2026-12-22-pr-pipeline-batch2.md) | [简体中文](2026-12-22-pr-pipeline-batch2.zh-CN.md)

**Status:** Implemented (Batch 2: S4–S6, delivered as companion PRs)
**Date:** 2026-12-22

## Problem Statement

Batch 1 (`#21428`, `#21429`, `#21430`, `#21559`, `#21813`) established the daemon-side PR repair model pool, first-class verification-failed watch/fleet signaling, serial batch merging in Watch Fleet, round-boundary pre-compression, and the PR automation settings surface. Three high-frequency operator bottlenecks remained on Web Shell's daily multi-PR workflows:

1. **Session Overview lacked granular PR blocker filtering and batch dispatch**: `OverviewPrSignalKind` still omitted `failingVerification`, `SessionOverviewFilter` only exposed a single coarse `prAttention` bucket, and selecting 10+ blocked PR sessions still required bulk-switching models first and then opening each session individually to paste repetitive PR maintenance instructions.
2. **Event Inbox was drowned by post-merge cleanup noise**: In live multi-workspace usage, `pr_merged_cleanup` accounted for ~77% of open inbox rows and outranked `pr_ready_to_merge` in `KIND_RANK`, burying ready-to-merge PRs underneath merged-session cleanup items. Meanwhile, inline PR actions lacked a quick three-stage playbook with transient cheap-model selection.
3. **Watch Fleet batch merge ignored collision groups**: Merging PRs in arbitrary list order could merge a hotspot-file PR first and immediately make sibling PRs in the same collision group dirty/conflicting, with no pre-merge collision visibility or post-merge sibling follow-up cues.

## Goals and Scope Boundaries

### In Scope (Batch 2: S4–S6)

- **S4 — Session Overview PR Blocker Sub-Filters & Batch Dispatch**: Thread `failingVerification` into `overview-model.ts` (and `event-inbox-presentation.ts`), add multi-signal PR blocker sub-filter chips (`all` / `conflict` / `failingCi` / `failingVerification` / `review` / `mergeReady`), and add `OverviewPrBatchDispatchDialog` + `overview-pr-batch-dispatch.ts` supporting 4 built-in presets (including the full three-stage instruction) plus custom prompts and fail-closed transient model switching (`persistDefault: false`).
- **S5 — Event Inbox Merged-Cleanup Noise Folding & Inline PR Playbooks**: Promote `pr_ready_to_merge` above `pr_merged_cleanup` in priority/rank, fold `pr_merged_cleanup` into a collapsible bottom group (`InboxMergedCleanupGroup.tsx` + `event-inbox-merged-group.ts`) with one-click Ack All and batch archive (auto-expanding when only cleanup rows exist), and add inline playbook dispatch with fail-closed transient model selection to `EventInboxPrActions.tsx` + `event-inbox-pr-playbooks.ts`.
- **S6 — Collision-Aware Batch Merge Ordering & Post-Merge Cascade Hints**: Add `watch-fleet-merge-order.ts` to stably prioritize collision-free PRs before smaller collision groups, attribute post-merge sibling conflicts in `watch-fleet-batch-merge.ts`, and expose an interactive collision-safe ordering toggle, per-row collision tags, and a post-merge affected-siblings follow-up banner in `WatchFleetBatchMergeDialog.tsx`.

### Out of Scope

- Backend `serve/inbox/` orchestration and `InboxAgent.tsx` workbench changes (intentionally untouched to stay orthogonal to the parallel Inbox Phase 1 track).
- Automatic post-merge conflict-repair triggering without explicit user action.

## Proposed Architecture

### 1. Session Overview PR Sub-Filters & Batch Dispatch (S4)

- **Verification signal & multi-blocker matching**:
  - `OverviewPrSignalKind` adds `'failingVerification'` ranked between `'failingCi'` and `'changesRequested'`, marking `needsAction: true` when `attention.hasFailingVerification` holds.
  - `matchesOverviewPrSubFilter` evaluates the full active signal set across `card.prs` (so a PR with both a conflict and failing CI matches both sub-filters, and `mergeReady` conservatively excludes `hasFailingVerification`).
  - `OverviewPrSubFilterBar` renders automatically under `prAttention` or on demand when PR sessions exist, stays visible while a sub-filter is active so it can be reset even after the last open PR disappears, and narrows counts to the active triage overlay; it keeps non-PR sessions uncluttered and wraps cleanly on 390px viewports.
- **Bounded fail-closed batch dispatch (`overview-pr-batch-dispatch.ts`)**:
  - Ships 4 presets (`triple_fix`, `conflict`, `ci_and_verify`, `review_comments`) plus custom prompt editing.
  - Pre-classifies selected sessions into runnable vs skipped (busy/waiting/unsupported/missing workspace).
  - Runs with bounded concurrency (`OVERVIEW_PR_BATCH_MAX_CONCURRENCY = 2`), executing transient model switch (`persistDefault: false` with `modelSwitchGuard`) before dispatching the prompt (`promptNonBlocking`); if model switching fails or cannot be confirmed, that session fails closed without sending the prompt to avoid silent cost leakage on expensive models. A cached "already on the target model" verdict is re-confirmed against the server before it is trusted. Supports `AbortSignal`, isolated per-session failures, and retrying **explicit failures only** with refreshed model guards: timeouts and non-HTTP errors (504/408/no status) stay `pending` ("Unconfirmed") for both the switch and the send stage and are never replayed, mirroring `runSwitch` in `overview-model-switch.ts`.

### 2. Event Inbox Noise Folding & Inline PR Playbooks (S5)

- **Priority & folding (`event-inbox-model.ts`, `event-inbox-merged-group.ts`, `InboxMergedCleanupGroup.tsx`)**:
  - Elevates `pr_ready_to_merge` to `p1` above `pr_merged_cleanup` (`p2`) in `KIND_RANK`.
  - Splits active filtered events into `primaryItems` and `mergedCleanupItems`. When both are non-empty, `InboxMergedCleanupGroup` collapses cleanup rows to the bottom with a count badge, expand/collapse toggle, `Ack all`, and batch archive (delegating to `InboxBatchDialog`); when only cleanup rows exist, it auto-expands so the inbox never appears empty. Resolved history stays flat. The merged-cleanup batch-archive hook is owned by `EventInboxPanel`, not the list, so an archive that empties the list mid-run still completes its current-session replacement, failure retry plan, and scope refresh.
- **Inline playbook dispatch (`event-inbox-pr-playbooks.ts`, `EventInboxPrActions.tsx`)**:
  - Preserves the existing one-click fix action while adding a playbook trigger (`triple_fix`, `fix_conflicts`, `fix_ci_and_verify`, `address_review`) pre-selecting the recommended playbook by PR signal (`conflict -> fix_conflicts`, `failingCi -> fix_ci_and_verify`, `changesRequested`/`unresolvedThreads -> address_review`, everything else `triple_fix`). S5 ships against the signal kinds that exist on its own base; mapping S4's new `failingVerification` signal onto `fix_ci_and_verify` is a follow-up once both slices are on `main`.
  - Optional execution model selector uses `DaemonClient.setSessionModel(target, { persistDefault: false })` after verifying workspace trust and session ownership; switch failure or missing daemon support fails closed without dispatching the prompt.

### 3. Collision-Aware Batch Merge Ordering & Post-Merge Hints (S6)

- **Collision metadata & stable ordering (`watch-fleet-merge-order.ts`)**:
  - Normalizes `ClassifiedFleetPr.collisionGroup` into `collisionGroupId`, `collisionSize`, `sharedFiles` (preview up to 3), and `siblingPrKeys`.
  - When `collisionSafeFirst` is enabled (default), sorts collision-free PRs first, then smaller collision groups, then fewer shared files, preserving original order as tie-breaker.
- **Fail-closed conflict attribution & cascade follow-up (`watch-fleet-batch-merge.ts`, `WatchFleetBatchMergeDialog.tsx`)**:
  - Preserves strict per-PR `getMergeInfo` pre-checks before every write. If an earlier PR in the same collision group merged and a later sibling fails due to merge conflicts, records `affectedByMergedPrKey` for clear attribution: daemon error codes are authoritative (`pr_merge_conflict` attributes; `pr_head_mismatch`, `pr_not_found`, `pr_action_forbidden` and other non-conflict codes never do), while generic `github_action_failed` and `pr_action_unprocessable` (which carries the canonical `Pull Request is not mergeable` REST rejection) fall back to tightened multi-word conflict phrases that exclude head mismatch, draft state, provisional required checks, and other non-conflict blocks; an unknown structured code fails closed without attribution. Unknown mergeability (`mergeable === 'unknown'` or `mergeStateStatus === 'unknown'`) fails closed without attribution, whereas a failed retry preserves attribution to siblings already merged earlier in the batch.
  - After completion, `findPostMergeAffectedSiblings` gathers all remaining open sibling PRs in merged collision groups (both selected and unselected) and displays a follow-up card with `Refresh list` and one-click `Watch affected PRs` (hidden when none are startable).

## Design Decisions and Rationale

1. **Keep S5 decoupled from `InboxAgent.tsx` and `packages/cli/src/serve/inbox/`**: Delivers immediate signal-to-noise and cheap-model playbook gains on `main` with zero merge conflict against the parallel Inbox Phase 1 branch.
2. **Fail-closed transient switching across both Overview (S4) and Event Inbox (S5)**: Guarantees an unreachable cheap model channel never silently falls back to burning expensive primary coding models.
3. **Pure-module extraction with thin host wiring**: Keeps `SessionOverviewPanel.tsx` (+34 lines), `EventInboxPanel.tsx` (+18 lines), and `AutofixPrWatchesDialog.tsx` (+9 lines) well within `ts-file-size-ratchet` limits.

## Constraints and Risks

- **Exhaustive signal switch coupling**: Adding `'failingVerification'` to `OverviewPrSignalKind` requires the matching case in `event-inbox-presentation.ts` (`formatPrSignalLabel`) so both combined and standalone builds pass strict TypeScript checks.
- **Session-owner route scope for transient model switch**: `setSessionModel` lives on `DaemonClient` (live-session-owner), not `WorkspaceDaemonClient`; callers must verify workspace trust and session ownership before invoking it.
- **Zero raw-px CSS and full five-locale parity**: All new copy ships across EN / zh-CN / zh-TW / ru / ar inside per-feature message modules without bloating shared `i18n.tsx`.

## Validation Plan & Acceptance Criteria

1. Full workspace `npm run build` and `npm run typecheck` pass with zero errors.
2. All S4, S5, S6, and cross-slice unit suites pass (`packages/web-shell`), including `i18n.test.ts`, `overview-i18n.test.ts`, `event-inbox-i18n.test.ts`, `watch-fleet-messages.test.ts`, and `raw-px-font-size-ratchet.test.ts`.
3. `node scripts/ts-file-size-ratchet.mjs --base 7d92f69f02f2cdaa56515e7b14e3e5f360060e7e` passes for all modified production files.
4. Packaged Web Shell verification in headless Chromium (desktop `1280×800` and mobile `390×844`, zero horizontal overflow) visually confirms S4 (PR sub-filters + batch dispatch dialog), S5 (folded merged-cleanup group + inline PR playbook dialog), and S6 (collision-safe merge order + collision badges + post-merge affected-siblings banner).

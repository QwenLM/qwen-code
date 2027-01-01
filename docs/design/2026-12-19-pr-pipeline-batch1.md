# High-Volume PR Maintenance Pipeline (Batch 1: S1–S3)

[English](2026-12-19-pr-pipeline-batch1.md) | [简体中文](2026-12-19-pr-pipeline-batch1.zh-CN.md)

**Status:** Implemented (integrated locally, pending publication)
**Date:** 2026-12-19

## Problem Statement

Operators managing dozens of concurrent PRs through `qwen serve` (Daemon + Web Shell) follow a repetitive high-volume loop: locate conflicts, CI failures, sandboxed verification failures, and actionable review comments; repair them using cost-effective models (such as `deepseek-v4.1-flash` across multiple provider channels); wait until `APPROVED` and green; then merge.

Empirical analysis of 48 hours of live daemon workload on this host (`qwen-code` + `qwen-code-x1`, 478 active sessions, 125 distinct PRs) surfaced six structural gaps:

1. **No cheap repair model pool or multi-channel failover**: `serve.autofixPr.audit` supported `modelServiceId` + `fallbackModelServiceIds`, while repair turns (`AutofixCentralDriver`, `/autofix-pr/start`, Inbox `dispatch_playbook`) had no dedicated repair model pool, no cooldown-based failover across same-family channels, and no automatic escalation after repeated failures.
2. **Verification failures were invisible to PR triage and automation**: `prAttention.ts` computed `hasFailingVerification`, yet `pr-watch-evaluator.ts`, `pr-watch-observation.ts`, `pr-suggestions.ts`, `watch-fleet-model.ts`, and `github-prs-filter-model.ts` did not treat current-head sandboxed verification failures as first-class blockers or repair triggers.
3. **No in-place or batch merge on Watch Fleet `Ready to Merge`**: Workspace-scoped `/merge` and `/auto-merge` endpoints existed, but Watch Fleet only rendered badges and forced opening each PR individually.
4. **Long repair loops accumulated massive context**: `autofixPr.autoCompressContextRatio` only prompted the model rather than guarding context usage automatically at round boundaries.
5. **Central PR automation settings were hidden**: `serve.autofixPr` and `autofixPr` lacked an operator-scoped Web Shell settings surface.

## Goals and Scope Boundaries

### In Scope (Batch 1: S1–S3)

- **S1 — PR Repair Model Pool & Role Routing**: Add `serve.autofixPr.repair` (`modelServiceId`, up to 8 `fallbackModelServiceIds`, `escalationModelServiceId`, `escalateAfterConsecutiveFailures`, `cooldownMs`), stateful `PrRepairModelRouter`, and wiring into `AutofixCentralDriver`, `/autofix-pr/start`, and Inbox Copilot `dispatch_playbook`.
- **S2 — Verification Signal & Ready-to-Merge Batch Merge**: Thread current-head `verification` failures through `pr-watch-evaluator.ts`, `pr-watch-observation.ts`, `pr-watch-store.ts`, `pr-watch-drain.ts`, `pr-suggestions.ts`, `watch-fleet-model.ts`, `AutofixPrFleetBar.tsx`, and `github-prs-filter-model.ts`; add single-row and serial batch Merge / Auto-Merge in Watch Fleet via existing workspace GitHub PR action endpoints.
- **S3 — Round-Boundary Pre-Compression & Autofix PR Settings UI**: Add `autofixPr.autoCompressBeforeRound`, bounded fail-open `autofix-round-precompress.ts` wired into `AutofixCentralDriver`, operator-only validation in `workspace-settings.ts`, and `AutofixPrSettingsCard.tsx` in Web Shell Settings.

### Out of Scope (Deferred to Batch 2)

- Session Overview PR blocker filters and bulk prompt dispatch.
- Event Inbox `pr_merged_cleanup` auto-archival and Inbox Copilot multi-stage playbook presets.
- Collision-group merge ordering and post-merge cascade rebase scheduling.

## Proposed Architecture

### 1. Repair Model Pool & Automatic Escalation (S1)

- **Configuration (`serve.autofixPr.repair`, operator-only)**:
  - `modelServiceId`: primary repair model (empty string disables automatic switching).
  - `fallbackModelServiceIds`: up to 8 ordered failover channels for 403/429/5xx/unavailable resilience.
  - `escalationModelServiceId` & `escalateAfterConsecutiveFailures` (`1..10`, default `2`): promotes a PR to a stronger model once consecutive repair rounds fail, and resets upon a successful round.
  - `cooldownMs` (`5_000..3_600_000`, default `120_000`): skips cooling channels before falling back fail-open if all channels are cooling.
- **Transient session-scoped switching**: Switching uses `applySessionModelTransient` (`persistDefault: false`), never mutating the workspace default coding model.
- **Entry points**:
  - `AutofixCentralDriver.executeBoundedRound` applies the repair pool before repair turns (explicitly excluding `merged` notifications and read-only audits) and records per-PR success/failure outcomes.
  - `POST .../autofix-pr/start` accepts optional `modelServiceId` (max 256 chars, no control chars) and executes model switching outside the OS pidfile lock with per-PR serialization (`switchingPrKeys`).
  - `POST /daemon/inbox/agent/execute` (`dispatch_playbook`) accepts optional `modelServiceId` and falls back to the configured repair pool, failing closed per item if model switching fails so costly models are not invoked inadvertently.

### 2. Verification-Failed Signal & Watch Fleet Batch Merge (S2)

- **Backend observation & deduplication**:
  - `pr-watch-evaluator.ts` tracks `evalState.verification` (head-matched case-insensitive 7–64 hex prefix) and emits `{ kind: 'verification-failed', headSha, summary? }` once per head.
  - `pr-watch-store.ts` (`parseEvalState`) validates and persists `evalState.verification` so deduplication survives daemon restarts.
  - `pr-watch-observation.ts` passes `observation.verification` into `evaluatePrWatch` and maps `verification-failed` to a subscribed `ci_failure` transition with a dedicated `verification:<headSha>` key, flowing directly into `AutofixCentralDriver` and `pr-watch-drain.ts`.
- **Web Shell surfaces**:
  - `watch-fleet-model.ts` routes current-head failed verification to `needs_human`, blocks `ready_to_merge` when verification is failed/running/inconclusive/incomplete, and `AutofixPrFleetBar.tsx` renders a dedicated failure badge.
  - `pr-suggestions.ts` + `pr-messages.ts` add a `verification` blocker chip and include verification failures in multi-blocker `all` / `deep` suggestions.
  - `github-prs-filter-model.ts` expands `isPrNeedsAttention` (conflicts, unresolved review threads, failed verification) and adds a `ready_to_merge` quick filter.
- **Watch Fleet Single & Serial Batch Merge**:
  - `watch-fleet-batch-merge.ts` filters strictly to `bucket === 'ready_to_merge'` items with `workspaceCwd` and `prNumber`, executes serially, re-validates `getWorkspaceGitHubPrMergeInfo` (`headSha`, `mergeable`, `mergeStateStatus` fail-closed on `draft`/`unknown`/`dirty`/`blocked`) before each merge, supports optional Auto-Merge fallback (`mergeMethod`), isolates per-PR failures, and supports retrying failed items.
  - `WatchFleetBatchMergeDialog.tsx` requires explicit human confirmation and refreshes Watch Fleet upon completion.

### 3. Round-Boundary Pre-Compression & Settings Card (S3)

- **Pre-compression guard (`autofix-round-precompress.ts`)**:
  - Adds `autofixPr.autoCompressBeforeRound` (default `false`, hot-reloaded) alongside `autofixPr.autoCompressContextRatio` (`0.2..0.95`, default `0.65`).
  - `createCentralDriverPrecompressHook` hot-reads operator user settings, skips when disabled/busy/below threshold/in cooldown (`300_000 ms` default, bounded map), queries `bridge.getSessionContextUsageStatus`, and sends `/compress` before the repair prompt with timeout and strict fail-open semantics.
- **Settings persistence & UI**:
  - `workspace-settings.ts` allows operator (`user` scope) reading/writing of `serve.autofixPr` and `autofixPr.*` with strict range/control-char/prototype-pollution validation, while rejecting `workspace` scope mutations (`workspace_restricted_setting`) so untrusted repositories cannot hijack model routing or automation instructions.
  - `AutofixPrSettingsCard.tsx` exposes central driver, repair/audit model pools (including `max` reasoning effort), post-merge closeout, three-stage instruction preset, and pre-compression controls under Settings → Daemon, disabling edits with guidance when viewing workspace scope.

## Design Decisions and Rationale

1. **Map `verification-failed` to `ci_failure` in `pr-watch-observation.ts` with a distinct `verification:<headSha>` key**: Reuses existing host subscriptions, central driver scheduling, and post-fix audit tracking without introducing breaking wire enum drift.
2. **Fail-closed on model switch failure in repair/inbox dispatch; fail-open on pre-compression**: Failing closed when switching to a cheap repair model prevents silent cost leakage on expensive primary models; failing open on pre-compression guarantees transient compression timeouts never stall PR recovery.
3. **Reuse existing workspace GitHub PR merge routes**: Avoids duplicate daemon routes and preserves existing trust/runtime isolation semantics.

## Constraints and Risks

- **File-size ratchet**: Large existing files (`AutofixPrWatchesDialog.tsx`, `SettingsMessage.tsx`, `workspace-settings.ts`, `pr-watch-deps.ts`, `autofix-central-driver.ts`) remain strictly within `scripts/ts-file-size-ratchet.mjs` limits by isolating new logic into dedicated modules.
- **Operator-only boundary**: All `serve.autofixPr.*` and `autofixPr.*` keys remain strictly user/system scoped and cannot be overridden by repository `.qwen/settings.json`.
- **Restart vs hot-reload boundary**: `serve.autofixPr.*` requires daemon restart (clearly labeled in UI); `autofixPr.*` round policies (including `autoCompressBeforeRound` and `autoCompressContextRatio`) take effect immediately on the next round.

## Validation Plan & Acceptance Criteria

1. Full workspace `npm run build` and `npm run typecheck` pass with zero errors.
2. Unit tests pass for all S1, S2, S3, and cross-slice integration suites (`packages/cli`, `packages/web-shell`, `packages/sdk-typescript`), including `i18n` parity and `raw-px-font-size-ratchet`.
3. `node scripts/ts-file-size-ratchet.mjs --base d023b9507b74f2c6d50252d6e5949d99c942c23d` passes for all changed production files.
4. Packaged Web Shell verification in headless Chromium (desktop `1280x720` and mobile `390x844`) confirms visual rendering and interactions for `WatchFleetBatchMergeDialog`, verification-failed badges, and `AutofixPrSettingsCard` (user editable vs workspace read-only guard).

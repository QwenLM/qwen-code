# Watch and Fix Execution Efficiency, Decisiveness, and Conversation Clarity (S1–S6)

[English](2026-12-18-watch-and-fix-ux-efficiency.md) | [简体中文](2026-12-18-watch-and-fix-ux-efficiency.zh-CN.md)

- **Status**: Implemented (local integration branch `feat/autofix-pr-ux-efficiency-s1-s6`)
- **Date**: 2026-12-18

## Problem Statement

Observing 10 active `/autofix-pr` (Watch and Fix) sessions on a live daemon (`v0.30.6`) revealed four structural sources of friction that make Watch and Fix runs feel sluggish, verbose, hesitant, and hard to follow:

1. **Running placeholder comments from non-`Bot` collaborator accounts wake full model turns**: `classify()` in `packages/cli/src/commands/autofix-pr/snapshot.ts` only invoked `isActionableTrustedBotReportComment()` when `node.author.__typename === 'Bot'`. Automation accounts backed by regular GitHub User logins with `COLLABORATOR` permission (e.g., `qwen-code-review-bot`) bypassed placeholder filtering (`<!-- qwen-triage:verify-state=running -->`) and woke full rounds that made no code changes.
2. **Recurring cross-round self-inflicted errors**:
   - Scheduled `Run /autofix-pr tick ...` wakes in resumed sessions hit `Deferred tool "autofix_pr" is not registered in this session` on the first call, forcing the model to reload `skill(autofix-pr)` and repeat `tool_search`.
   - Overwriting `.qwen/tmp/autofix-pr-<n>-brief.md` or `plan.json` across rounds tripped `priorReadEnforcement`, producing repeated `write_file (fail) -> read_file -> write_file (succeed)` sequences.
3. **Redundant serial ceremony and duplicated log/brief work**:
   - `ci-log.ts` only saved raw tail logs (30–93 KB), causing main agents to run 10–42 shell commands (`grep`/`sed`/`jq`) before delegating to the fix agent.
   - Main agents manually authored 8–15 KB `brief.md` files and separate `plan.json` files plus trailing `status` checks.
4. **Polarized communication and noisy active-round transcripts**:
   - `SKILL.md` lacked a human-facing communication contract, leading either to mechanical narration of internal protocol terms (`prepare`, `roundId`, `resolvedWorkspaceMode`, `plan.json`, `step 8`) or long silent runs of 30–50 raw tool calls.
   - PR #21015 folded quiet/unchanged check runs (`WatchFixCheckCollapseRow`), but active or completed fix rounds still expanded dozens of orchestration tool calls directly into the chat stream.

## Goals and Scope Boundaries

### Goals

- Eliminate false-positive wakes from marked placeholder/noise comments regardless of whether the automation account is a GitHub `Bot` or a `COLLABORATOR` user account.
- Eliminate cross-round tool-activation and prior-read friction without weakening security boundaries.
- Move deterministic work (CI failure digest extraction, fix brief generation, inline reply plan serialization, and watch-active reporting) out of model turns into CLI/tool helpers.
- Establish a concise, decisive, human-facing communication and triage boundary in `SKILL.md`.
- Present active and completed Watch and Fix rounds in Web Shell as a compact, expandable 4-stage progress strip while keeping approvals, errors, and assistant summaries visible.

### Non-Goals

- Do not hardcode rigid canned prose templates that make responses feel robotic.
- Do not remove fix-agent worktree isolation or weaken push, thread-resolution, audit, or real-environment verification safety gates.
- Do not add daemon runtime dependencies to the Web Shell `managed-host` or static transcript export bundles.

## Proposed Solution (S1–S6)

### S1 · Filter Marked Bot Placeholders Across Trusted Non-`Bot` Accounts

- Add `hasKnownBotCommentMarker()` and `classifyMarkedIssueComment()` to the canonical `packages/serve/src/support/commands/autofix-pr/bot-report-comments.ts` (re-exported by `packages/cli/src/commands/autofix-pr/bot-report-comments.ts`).
- In `packages/cli/src/commands/autofix-pr/snapshot.ts` (`classify()`), classify any `issue_comment` from a trusted non-`Bot` account (`owner`, `member`, `collaborator`, `pr_author`) through `classifyMarkedIssueComment()`:
  - If no known marker exists outside fenced/inline code (`null`), preserve original human trust unchanged.
  - If classified as `'placeholder'` or `'ignore'`, return `'ignore'` so running placeholders and clean terminal notices never wake the gate or enter `handledCommentIds` prematurely.
  - If classified as `'actionable'`, retain original trust so in-place edits from `running` to substantive findings wake exactly once via revision tracking.

### S2 · Automatic `autofix_pr` Tool Activation and Temp Exchange Prior-Read Exemption

- Add `shouldAutoEnableAutofixPrTool(prompt)` and idempotent `Config.enableAutofixPrToolForPrompt(prompt)` in `packages/core/src/config/config.ts`, preserving all existing safety gates (`managed`, sandbox, bare mode, provisional workspace, subagent/non-top-level restrictions).
- Wire `enableAutofixPrToolForPrompt()` into:
  - `LlmClient.sendMessageStream` (`packages/core/src/core/client.ts`) for `UserQuery`, `Cron`, `Notification`, and `Retry` turns (excluding `ToolResult` and concurrent side queries).
  - ACP legacy `Session.#sendMessageStreamWithAutoCompression` (`packages/cli/src/acp-integration/session/Session.ts`) for `newTurn` non-`functionResponse` messages.
- In `packages/core/src/tools/priorReadEnforcement.ts`, exempt `verb === 'overwriting'` (without `expectedStaleSnapshot`) solely for verified non-symlink regular files whose real path matches `(?:^|[\\/])\.qwen[\\/]tmp[\\/]autofix-pr-\d+-(?:brief\.md|plan\.json|instructions\.txt)$`. Keep strict prior-read enforcement for `state.json`, `gate.json`, symlinks, `editing` operations, and all source files.

### S3 · Deterministic CI Failure Digest, Auto Brief Generation, Inline `plan_data`, and `watchActive`

- **CI Failure Digest** (`packages/cli/src/commands/autofix-pr/ci-log.ts`, `round.ts`): Extract `failureDigest: { failedJobs: Array<{ name, summary, isAggregate? }> }` from collected failed job logs and attach it to `CiLogOutcome` and `RoundCiLogEntry` (`status: 'ok'`).
- **Auto Round Brief** (`packages/cli/src/commands/autofix-pr/brief.ts`, `round.ts`, `packages/core/src/tools/autofix-pr.ts`): When `round-begin` returns `action: 'fix'` with agent-actionable events (unless `--no-brief` / `no_brief: true`), atomically render and write `.qwen/tmp/autofix-pr-<n>-brief.md` with no-symlink/no-follow validation and return `briefPath`. External PR text is never inlined as instructions; events remain referenced via `snapshotPath`.
- **Inline `plan_data` and `watchActive`** (`packages/core/src/tools/autofix-pr.ts`, `packages/cli/src/commands/autofix-pr/round.ts`):
  - Allow `autofix_pr` (`reply` / `round-finish`) to accept `plan_data?: Record<string, unknown>` (mutually exclusive with `plan?: string`, size-bounded at 2 MiB), atomically written with `noFollow: true` to the validated `.qwen/tmp/autofix-pr-<n>-plan.json` path.
  - Attach `watchActive?: boolean` to `RoundFinishOutcome` when `phase === 'done'`, letting Start/Resume skip a redundant trailing `status` call.

### S4 + S5 · Human Communication Contract and Main-Agent Triage Boundary

- Update `packages/core/src/skills/bundled/autofix-pr/SKILL.md` and `SKILL.test.ts`:
  - Add a concise **Communication & Pace** contract forbidding exposure of internal protocol terms (`tool_search`, `prepare`, `schedule`, `round-begin`, `round-finish`, `roundId`, `resolvedWorkspaceMode`, `authorCanPush`, `plan.json`, `plan_data`, `brief.md`, `step N`, `SKILL.md`) in user-facing text.
  - Standardize a decisive 2–3 beat cadence: one-sentence triage statement after reading the snapshot (silent on wait), quiet execution unless blocked or pivoting, and a compact closing summary.
  - Restrict the main agent to triage, delegation, and closeout: consume `briefPath`, `failureDigest`, `ciNoiseHints`, `plan_data`, and `watchActive` directly rather than running repeated `grep`/`sed`/`jq` shell inspections on raw logs or source files in the main session, while preserving fallback behavior for older CLIs.

### S6 · Web Shell Watch and Fix Round Stage Progress Strip

- Add sibling modules under `packages/web-shell/client/components/` keeping `MessageList.tsx` net additions minimal (+17 lines):
  - `watch-fix-round-progress.ts`: Pure projection recognizing `/autofix-pr`, `tick`, and `after-fix` turns (mutually exclusive with `WatchFixCheckCollapseRow`), deriving a 4-stage state machine (`sync` -> `fix` -> `publish` -> `watch`), consuming both `status`/`cron_create` and S3's `round-finish` `watchActive`, `adopted`, and `plan_data.needsHuman`, and extracting concise result chips.
  - `WatchFixRoundCard.tsx` + `WatchFixRoundCard.module.css` + `watch-fix-round-messages.ts`: Compact 5-locale (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) expandable progress strip using Web Shell semantic tokens and scaled typography tokens (0 raw-px font-size violations).
  - `WatchFixCheckCollapseRow.tsx` + `WatchFixCheckCollapseRow.transcript-stub.ts`: Coordinate check-collapse and round-progress folding while keeping static transcript exports and `managed-host` bundles completely free of daemon runtime code.
- **Visibility safety rule**: User-visible assistant messages, any tool call awaiting approval (`pendingApproval`), failed tools, and running fix subagents are never hidden by the strip.

## Constraints and Risks

- **Revision tracking on edited bot placeholders**: Placeholders must return `'ignore'` rather than being recorded as handled, ensuring an in-place edit from `running` to `findings` triggers a fresh wake.
- **Symlink / path traversal safety**: Both S2 prior-read exemption and S3 `brief.md` / `plan_data` writes must verify real paths and reject symlinks (`lstat`/`realpath`/`noFollow`).
- **Bundle isolation**: Web Shell `dist-managed-host` and `dist/transcript.js` must not import daemon runtime modules or `WatchFixRoundCard`.

## Validation Plan and Acceptance Criteria

- **S1**: Unit tests in `bot-report-comments.test.ts` and `snapshot.test.ts` verify collaborator `verify-state=running` placeholders are ignored, ordinary collaborator comments remain trusted, and in-place edits from `running` to `findings` wake once.
- **S2**: Unit tests in `autofix-pr-tool-activation.test.ts`, `session-autofix-pr-activation.test.ts`, and `prior-read-enforcement.test.ts` verify default init does not register `autofix_pr`, `/autofix-pr` and `Run /autofix-pr tick` auto-activate it, temp exchange overwrites succeed without prior read, and `state.json`/symlinks/source files still fail closed.
- **S3**: Unit tests in `ci-log.test.ts`, `brief.test.ts`, `round.orchestration.test.ts`, and `autofix-pr.round-helpers.test.ts` verify `failureDigest`, `briefPath`, `--no-brief`, `plan_data` mutual exclusion and symlink rejection, and `watchActive`.
- **S4+S5**: `SKILL.test.ts` verifies all legacy safety contracts plus the new communication contract, main-agent triage boundary, and S3 field usage with fallback.
- **S6**: `watch-fix-round-progress.test.ts`, `WatchFixRoundCard.test.tsx`, `MessageList.watch-fix-check-collapse.dom.test.tsx`, `build-artifact.test.ts`, `sidebar-core/boundary.test.ts`, `raw-px-font-size-ratchet.test.ts` (0 new violations), `web-shell` build, and `managed-host` build all pass.
- **Integration**: Full workspace build (`core`, `serve`, `cli`, `web-shell`, `managed-host`), `npm run typecheck`, targeted vitest suites across all affected packages, and lint/format checks pass with 0 errors.

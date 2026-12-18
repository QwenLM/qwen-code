# Web Shell Watch and Fix Round Stage Progress Strip

[English](2026-12-18-web-shell-watch-fix-round-strip.md) | [简体中文](2026-12-18-web-shell-watch-fix-round-strip.zh-CN.md)

- **Status**: Implemented (`feat/web-shell-watch-fix-round-strip`)
- **Date**: 2026-12-18

## Problem Statement

PR #21015 added single-line `/autofix-pr` command summaries, compact `autofix_pr` tool summaries, and folding for consecutive unchanged check runs (`WatchFixCheckCollapseRow`). However, whenever a Watch and Fix round performs real work (initial start, syncing, fixing, pushing, or replying), it does not qualify as an unchanged check and expands 10–50 raw orchestration tool calls (`tool_search`, `autofix_pr`, `cron_*`, `.qwen/tmp/autofix-pr-*` file writes, and fix subagent calls) directly into the conversation stream.

## Goals and Scope Boundaries

- Collapse the orchestration noise of active and completed Watch and Fix rounds into a compact, scannable 4-stage progress strip (`Sync & check -> Fix & verify -> Push & reply -> Watching`) with structured outcome chips (PR badge, pushed short SHA, resolved threads, rerun CI, needs-human count, watching/stopped state, blocked/error state).
- Keep every user-visible assistant message, any tool call awaiting approval (`pendingApproval`), failed tools, and running fix subagents visible at all times.
- Allow one-click (and keyboard Enter/Space) expansion to inspect every underlying tool call, plus automatic expansion when search/locate targets a folded tool.
- Remain strictly mutually exclusive with `WatchFixCheckCollapseRow` so unchanged check runs keep their existing fold behavior.
- Keep `MessageList.tsx` net additions minimal (+17 lines) and preserve zero daemon runtime dependencies in `dist-managed-host` and `dist/transcript.js`.

## Proposed Solution

- **`watch-fix-round-progress.ts`**: Pure projection module that detects `/autofix-pr`, `tick`, and `after-fix` rounds, classifies orchestration tools (including legacy `tool_call` wrappers and `parallel_agents`), derives the 4-stage state machine, consumes both `status`/`cron_create` and `round-finish` fields (`watchActive`, `adopted`, `plan_data.needsHuman`), extracts sanitized chips, and filters foldable tools while splitting mixed `tool_group` messages safely when a group contains a `pendingApproval` or failed tool.
- **`WatchFixRoundCard.tsx` + `WatchFixRoundCard.module.css` + `watch-fix-round-messages.ts`**: Compact 5-locale (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) strip using Web Shell semantic tokens and scaled typography tokens (`0` raw-px `font-size` violations).
- **`WatchFixCheckCollapseRow.tsx` + `WatchFixCheckCollapseRow.transcript-stub.ts` + `MessageList.tsx`**: Composes check-collapse and round-progress folding with stub isolation so static transcript exports never bundle `WatchFixRoundCard`.

## Validation Plan and Acceptance Criteria

- Unit & DOM integration suites (`watch-fix-round-progress.test.ts`, `WatchFixRoundCard.test.tsx`, `MessageList.watch-fix-check-collapse.dom.test.tsx`, `watch-fix-check-collapse.test.ts`, `WatchFixCheckCollapseRow.transcript-stub.test.ts`) pass.
- Build artifact & boundary guards (`build-artifact.test.ts`, `sidebar-core/boundary.test.ts`, `care-mode-build-artifact.test.ts`, `dist-managed-host` daemon-free check, `dist/transcript.js` isolation check, `raw-px-font-size-ratchet.test.ts` 0 new violations) pass.
- `npm run build --workspace=@qwen-code/web-shell`, `npm run build:managed-host --workspace=@qwen-code/web-shell`, and `npm run typecheck --workspace=@qwen-code/web-shell` exit 0.

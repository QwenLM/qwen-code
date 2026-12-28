# Splitting the Slowest Monolithic Unit Test Files for CI Parallelism

[English](2026-12-28-ci-slowest-unit-tests-split.md) | [简体中文](2026-12-28-ci-slowest-unit-tests-split.zh-CN.md)

- **Date**: 2026-12-28
- **Status**: Implemented (branch `perf/ci-split-slowest-unit-tests`)
- **Scope**: `packages/core/src/mods/**`, `packages/serve/src/**`, `packages/web-shell/client/**`

## Problem Statement & Baseline Measurements

Post-rollout 48-hour CI telemetry (`2026-12-26` – `2026-12-28`) and `scripts/ci/linux-unit-weights.json` show that unscoped `Linux unit tests` shards remain the #1 critical-path bottleneck (70.0% of PR critical-path runs, with `push:main` averaging close to the 60-minute step ceiling). Because Vitest schedules work at file granularity, four remaining monolithic unit/process test files pin individual workers for 149–245 seconds while sibling workers sit idle:

1. `packages/core/src/mods/runtime.test.ts` — **245.0s** weight (#1 heaviest unit test file in `scripts/ci/linux-unit-weights.json`), 1,837 lines, 61 `it`/`it.each` calls spawning real QuickJS workers.
2. `packages/serve/src/inbox/readonly-diagnosis.process.test.ts` — **~185s** single-file runtime in 48h CI telemetry, 969 lines, 4 sequential bundled-daemon HTTP E2E tests (120s–180s timeouts each).
3. `packages/serve/src/server.test.ts` — **167.0s** weight (top remaining unsplit `packages/serve` monolith after PR #22424), 1,988 lines, 82 `it`/`it.each` calls across 16 `describe` blocks.
4. `packages/web-shell/client/components/sidebar/WebShellSidebar.workspace-removal.test.tsx` — **~149s** single-file runtime in 48h CI telemetry (63.0s weight), 9,289 lines, 179 `it`/`it.each` calls across 18 `describe` blocks.

## Goals & Scope Boundaries

### Goals

- Split all four monolithic slow test files into focused, self-contained sibling test files (`<= 812` lines each, 100% green under `.github/scripts/check-test-file-size.mjs`) so Vitest parallelizes them across workers and shards.
- Extract shared test harness and fixture setup into collocated non-test helper modules to minimize boilerplate and keep net PR test growth well below the 2,000-line advisory threshold of `.github/scripts/check-test-growth.mjs` (`+940` net test lines, `isFlagged: false`, `isBlocked: false`).
- Preserve **100% exact test-case and test-title parity** (`326 === 326` `it`/`it.each` calls, zero dropped, zero renamed, zero skipped).

### Non-Goals / Out of Scope

- Changing test assertions, runtime behavior, or production code.
- Editing `.github/**`, `scripts/**`, or `package.json`.
- Refreshing `scripts/ci/linux-unit-weights.json` (the sequencer defaults unseen split files to weight `0` and ignores removed keys; weights are refreshed from post-merge JUnit artifacts in a follow-up).

## Proposed Solution

Following the proven pattern from PR #22424, each monolithic suite keeps its original filename for the first topic slice, moves shared setup into a non-test helper recognized by CI guards, keeps `vi.mock()` declarations at top level of the test files that need them, and preserves every `it` / `it.each` / `describe` block verbatim.

| Original Monolithic File                                                                  | Baseline Time / Weight | Baseline Lines | Baseline `it`/`test` Calls | Shared Helper                                                                                   | Split Test Files (All <= 812 Lines)                                                                                                                                                                                                                                                                                                                                                              | Parity      |
| ----------------------------------------------------------------------------------------- | ---------------------: | -------------: | -------------------------: | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| `packages/serve/src/inbox/readonly-diagnosis.process.test.ts`                             |         ~185s (48h CI) |            969 |                          4 | `src/inbox/__tests__/readonly-diagnosis-process-fixture.ts` (586L)                              | 4 files: base (152L), `.re-diagnosis.process` (91L), `.forbidden-tool.process` (144L), `.head-mismatch.process` (86L)                                                                                                                                                                                                                                                                            | 4 === 4     |
| `packages/core/src/mods/runtime.test.ts`                                                  |     245.0s (weight #1) |          1,837 |                         61 | `src/mods/runtime-test-fixtures.ts` (120L, extended with `createModRuntimeHelpers` & `turnEnd`) | 4 files: base (427L), `.session-and-clock` (437L), `.turns-and-prompts` (528L), `.prompt-submit-and-worker` (413L)                                                                                                                                                                                                                                                                               | 61 === 61   |
| `packages/serve/src/server.test.ts`                                                       |        167.0s (weight) |          1,988 |                         82 | Reuses existing `src/__tests__/server-test-fixture.ts`                                          | 4 files: base (366L), `.fs-factory` (587L), `.auth-middleware` (462L), `.cors-and-errors` (620L)                                                                                                                                                                                                                                                                                                 | 82 === 82   |
| `packages/web-shell/client/components/sidebar/WebShellSidebar.workspace-removal.test.tsx` |         ~149s (48h CI) |          9,289 |                        179 | `client/test/workspaceRemovalSidebarHarness.tsx` (956L)                                         | 13 files: base (753L), `.actions` (781L), `.export-and-primary` (742L), `.rename-and-secondary` (729L), `.lifecycle-and-controls` (812L), `.split-and-group-menu` (548L), `.archive-and-entries` (658L), `.source-switch` (741L), `.source-switch-channels` (702L), `.notices-and-live` (812L), `.export-and-dedupe` (601L), `.standalone-grouping` (762L), `.markers-and-archived-panel` (515L) | 179 === 179 |

## Design Decisions & Rationale

1. **Passing `baseEnv` into `readonly-diagnosis-process-fixture.ts`**: `packages/serve/src/process-env-guard.test.ts` scans every non-`*.test.ts` file under `packages/serve/src/` for direct `process.env` access. Accepting `baseEnv: NodeJS.ProcessEnv` as a parameter from each `*.process.test.ts` file keeps `process-env-guard.test.ts` completely clean without adding allowlist entries.
2. **Placing the Web Shell harness under `packages/web-shell/client/test/workspaceRemovalSidebarHarness.tsx`**: `packages/web-shell/tsconfig.json`, `scripts/ts-file-size-ratchet.mjs`, and `.github/scripts/check-test-growth.mjs` already treat `client/test/**` as non-production test harness code (matching the existing `client/test/sidebarHarness.ts`), while `packages/web-shell/vitest.config.ts` does not execute it as a test file.
3. **Preserving `vi.mock()` hoisting and dynamic `await import(...)` in Web Shell split files**: Each split file retains the two top-level `vi.mock(...)` calls delegating to `createDaemonSdkMock()` / `createSessionCatalogHooksMock()`, followed by `await import('../../i18n')` and `await import('./WebShellSidebar')`, matching the original file's module-load order.
4. **Naming setup helpers `setup*` instead of `use*`**: Avoids false positives from `react-hooks/rules-of-hooks` when registering Vitest lifecycle hooks at module top level.

## Constraints, Risks & Mitigations

- **Test-case drop or rename risk**: Mitigated via a TypeScript compiler-API AST parity script comparing `origin/main` against `HEAD` across all 4 tracks (`4 + 61 + 82 + 179 = 326 === 326` exact call kind + title parity).
- **Unused-import / type-only import / formatting lint regressions**: Mitigated by running an AST import/binding audit (0 unused imports, 0 type-only value imports, 0 broken relative paths, 0 comma-joined `let` declarations) and `prettier --check` across all 28 touched/created files.
- **CI test-size & test-growth gates**: Every split test file is `<= 812` lines (`red: []`, `yellow: []` in `check-test-file-size.mjs`) and net test growth across `packages/` is `+940` lines (below the 2,000-line advisory threshold in `check-test-growth.mjs`).

## Validation Plan

- TypeScript AST test-case parity check (`origin/main` vs `HEAD`): exact `326 === 326` parity across all 4 tracks.
- TypeScript AST parse and import hygiene audit across all 28 touched/created `.ts`/`.tsx` files.
- `node .github/scripts/check-test-file-size.mjs --base origin/main --head HEAD --json` verifying `red: []` and `yellow: []`.
- `.github/scripts/check-test-growth.mjs` `tally(parseNumstat(...))` verifying net test growth `< 2,000` lines and `0` production lines.
- `prettier --check` on all modified/created files and design docs.
- Full Vitest execution verified on CI Linux unit-test lanes once pushed.

## Acceptance Criteria & Follow-Up Work

### Acceptance Criteria

- [x] All four slowest monolithic unit/process test files split into 25 focused sibling test files, each `<= 812` lines.
- [x] Exact `326 === 326` `it`/`it.each` parity verified via AST against `origin/main`.
- [x] `check-test-file-size.mjs` reports `red: []`, `yellow: []`, and `check-test-growth.mjs` stays below the 2,000-line advisory threshold.
- [x] Synchronized English and Chinese design docs committed together.

### Follow-Up Work

1. After merge, refresh `scripts/ci/linux-unit-weights.json` via `scripts/ci/refresh-unit-weights.py` from post-merge JUnit artifacts so the shard sequencer balances the 25 new sibling files using observed durations.

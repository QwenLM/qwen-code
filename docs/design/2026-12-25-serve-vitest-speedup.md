# `packages/serve` Vitest Speedup & Slow-File Split

[English](2026-12-25-serve-vitest-speedup.md) | [简体中文](2026-12-25-serve-vitest-speedup.zh-CN.md)

- **Date**: 2026-12-25
- **Status**: Implemented (local branch `perf/serve-vitest-speedup`; CI workflow wiring deferred until PR #22402 merges)
- **Scope**: `packages/serve/**`, `scripts/tests/unit-vitest-configs.test.ts`

## Problem Statement & Baseline Measurements

`packages/serve` runs 1,305 unit and process test files across the Linux CI unit-test lane (`run-unit-test-lanes.sh` with 2 shards). Two structural bottlenecks dominate its wall-clock and runner-minute cost:

1. **Per-worker module collection tax (~1,889s cumulative `collect`)**: `packages/serve/vitest.config.ts` aliases 53 workspace specifiers — including `@qwen-code/qwen-code-core` (root, `omni`, 16 named subpaths, and `/*`), `@qwen-code/acp-bridge` (21 named subpaths), `@qwen-code/settings/*`, `@qwen-code/acp-protocol/*`, and `@qwen-code/network-policy` — directly to raw TypeScript source (`../core/src/**/*.ts`, etc.) while keeping `test.server.deps.inline: [/@qwen-code\/qwen-code-core/]`. Every worker therefore hits Vite/esbuild TypeScript transformation and `.js` -> `.ts` filesystem fallback resolution across 459 imported core specifiers (3,855 import statements) plus transitive workspace dependencies.
2. **Tail latency from four >95s monolithic test files**: Vitest schedules work per file. Four oversized sequential files pin individual workers long after sibling files finish:
   - `packages/serve/src/server/worktree-orphan-cleanup.test.ts`: **162.7s**, 1,924 lines, 36 `it`/`it.each` calls (43 runtime cases)
   - `packages/serve/src/hosted-workspace-tool-turn.test.ts`: **144.7s**, 16,392 lines, 332 `it`/`it.each` calls (657 runtime cases)
   - `packages/serve/src/server/worktree-retention.test.ts`: **104.3s**, 3,459 lines, 68 `it`/`it.each` calls (88 runtime cases)
   - `packages/serve/src/managed-runtime-session-worker.process.test.ts`: **99.2s**, 503 lines, 6 `it`/`it.each` calls (7 runtime cases)

## Root Cause & `vi.mock` Safety Audit

Before changing `packages/serve/vitest.config.ts`, every `@qwen-code/*` import and `vi.mock` / `vi.doMock` call across `packages/serve/src/` was audited against Vitest 3.2.7 (`vite-node` 3.2.4) and `packages/core/package.json` `exports`:

- **Core specifier audit**: `packages/serve/src/` and `packages/serve/test-setup.ts` reference **459** unique `@qwen-code/qwen-code-core` specifiers: **12** named exports declared in `packages/core/package.json` `exports` and **447** `.js` subpath imports matching `packages/core/dist/src/*.js`. Zero `.test.` or non-`.js` unexported specifiers exist. All 17 named core aliases in `packages/serve/vitest.config.ts` map 1:1 to `packages/core/package.json` `exports` under `dist/src/*.js`.
- **Workspace dependency audit**: `@qwen-code/settings` (33 unique specifiers), `@qwen-code/acp-protocol` (2 unique specifiers), `@qwen-code/network-policy`, and all 21 aliased `@qwen-code/acp-bridge/*` subpaths map 1:1 to their compiled `dist/*.js` outputs. `@qwen-code/sdk` is kept on source aliases because `packages/sdk-typescript/package.json` exports neither a runtime JS entry for `./daemon/types` nor `./daemon/ui/transcript`.
- **Why `server.deps.inline: [/@qwen-code\/qwen-code-core/]` MUST remain enabled**: Auditing `packages/serve/src/**/*.test.ts` found **164** `vi.mock` / `vi.doMock` calls targeting **62** unique `@qwen-code/qwen-code-core` specifiers. Externalizing `@qwen-code/qwen-code-core` to native Node ESM (`import()`) fails in three concrete ways:
  1. **Core-to-core internal mocking bypass**: Native Node ESM imports inside externalized `packages/core/dist/**` do not route through `VitestExecutor.dependencyRequest()`, so `vi.mock()` would not intercept core-internal imports of heavily mocked modules:
     - `utils/debugLogger.js` (mocked 10x in serve, imported by 364 core production files)
     - `config/storage.js` (mocked 6x in serve, imported by 118 core production files)
     - `managed-runtime/managed-session-records.js` (mocked 11x in serve, imported by 84 core production files)
     - `utils/atomicFileWrite.js` / `atomicFileWrite` (mocked 4x in serve, imported by 79 core production files)
     - `utils/no-follow-open.js` / `noFollowOpen` (mocked 1x in serve, imported by 41 core production files)
     - `telemetry/session-tracing.js` (mocked 2x including `{ spy: true }` in `hosted-harness-session.approval-parking.test.ts`, imported by 7 core production files)
  2. **Cross-package `acp-bridge -> core` mocking**: `packages/serve/src/workspace-service/__tests__/facade.test.ts` explicitly mocks `@qwen-code/qwen-code-core` so `@qwen-code/acp-bridge/status` loads against the stubbed `SkillError`.
  3. **Singleton state leakage across isolated test files**: Vitest reuses worker processes across multiple test files; `isolate: true` clears `vite-node`'s module cache between files, not Node's native ESM module cache. Over 20 `packages/serve` test files mutate process-level `Storage.setRuntimeBaseDir(...)` and core singletons; externalizing core risks cross-file state contamination or split-brain `AsyncLocalStorage` instances under partial externalization.

## Goals & Scope Boundaries

### Goals

- Provide a zero-regression, opt-in CI fast path (`QWEN_CI_USE_BUILT_CORE=1`) in `packages/serve/vitest.config.ts` that redirects workspace aliases (`core`, `acp-protocol`, `settings`, `network-policy`, `acp-bridge`) to compiled `dist/*.js` when present on disk, eliminating Vite/esbuild TS compilation and `.js` -> `.ts` dual-stat overhead while preserving 100% `vi.mock` identity and isolation.
- Split all four >95s monolithic test files in `packages/serve/src/` into balanced, topic-scoped `kebab-case.test.ts` sibling files, keeping every resulting test file under the 1,000-line green threshold of `.github/scripts/check-test-file-size.mjs` with exact test-count and behavioral parity.
- Pin the new config contract in `scripts/tests/unit-vitest-configs.test.ts`.

### Non-Goals / Out of Scope

- Editing `.github/workflows/ci.yml` (deferred to post-PR #22402 wiring to avoid workflow merge conflicts).
- Editing `scripts/ci/linux-unit-weights.json` (the sequencer defaults unseen split files to weight `0` and ignores removed keys; weights can be refreshed in a follow-up run).
- Editing `packages/web-shell/**` or `packages/cli/vitest.config.ts`.

## Proposed Solution

### 1. Opt-In Built-Workspace Alias Fast Path (`packages/serve/vitest.config.ts`)

`packages/serve/vitest.config.ts` exports `resolveServeWorkspaceAliases({ env, existsSync })` and builds `resolve.alias` from single-source-of-truth maps (`CORE_NAMED_SUBPATH_ALIASES`, `ACP_BRIDGE_NAMED_SUBPATH_ALIASES`):

- **Activation**: Enabled only when `QWEN_CI_USE_BUILT_CORE === '1'`. Each workspace package (`core`, `acp-protocol`, `settings`, `network-policy`, `acp-bridge`) independently checks `existsSync(...)` on its compiled `dist/` entrypoints and falls back cleanly to `src/*.ts` if `dist/` is absent.
- **Canonical mock identity**: Both named exports (e.g., `@qwen-code/qwen-code-core/atomicFileWrite`) and subpath exports (e.g., `@qwen-code/qwen-code-core/utils/atomicFileWrite.js`) resolve to the exact same physical file (`packages/core/dist/src/utils/atomicFileWrite.js`), preserving Vitest `vi.mock()` matching across both spellings.
- **Global-setup compatibility**: Quoted `'@qwen-code/...':` keys are preserved verbatim so `scripts/vitest-global-setup.js`'s `aliasedSpecifiers()` lexical extractor returns the exact same specifier set.
- **Inlining preserved**: `test.server.deps.inline: [/@qwen-code\/qwen-code-core/]` stays enabled unconditionally so all 164 core mocks and `isolate: true` resets remain intact.

### 2. Slow Monolithic Test File Splits

Each monolithic suite keeps its original filename for the first topic slice, moves shared non-mock harness code into a collocated `__tests__/*-fixture.ts` module (excluded from `scripts/ts-file-size-ratchet.mjs` and `.github/scripts/check-test-file-size.mjs`), keeps hoisted `vi.mock()` declarations at top-level of only the test files that need them, and preserves every `it` / `it.each` / `it.skipIf` / `describe` block verbatim.

| Original Monolithic File                                            | Baseline Time | Baseline Lines | Baseline `it`/`test` Calls (Runtime Cases) | Shared Fixtures / Mock Helpers                                                               | Split Files (All <= 1,000 Lines)                                                                 | Parity                |
| ------------------------------------------------------------------- | ------------: | -------------: | -----------------------------------------: | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------- |
| `packages/serve/src/managed-runtime-session-worker.process.test.ts` |         99.2s |            503 |                                      6 (7) | `src/__tests__/managed-runtime-session-worker-fixture.ts` (added `descendantArgs`)           | 3 files: `.process`, `.cancel.process`, `.post-hook.process`                                     | 6 calls (7 cases)     |
| `packages/serve/src/server/worktree-orphan-cleanup.test.ts`         |        162.7s |          1,924 |                                    36 (43) | `src/server/__tests__/worktree-orphan-cleanup-fixture.ts`                                    | 3 files: base, `.carry-overlay`, `.capture-and-sparse`                                           | 36 calls (43 cases)   |
| `packages/serve/src/server/worktree-retention.test.ts`              |        104.3s |          3,459 |                                    68 (88) | `src/server/__tests__/worktree-retention-fixture.ts`, `worktree-retention-mocks.ts`          | 4 files: base, `.ownership-and-protection`, `.binding-and-capture`, `.tasks-and-reconfiguration` | 68 calls (88 cases)   |
| `packages/serve/src/hosted-workspace-tool-turn.test.ts`             |        144.7s |         16,392 |                                  332 (657) | `src/__tests__/hosted-workspace-tool-turn-fixture.ts`, `hosted-workspace-tool-turn-mocks.ts` | 19 topic files: base + 18 sibling `hosted-workspace-tool-turn.<topic>.test.ts` files             | 332 calls (657 cases) |

## Design Decisions & Rationale

1. **Why explicit `QWEN_CI_USE_BUILT_CORE=1` instead of auto-enabling on `CI=true`?**
   `.github/workflows/qwen-autofix.yml` explicitly passes `CI=true` into `run-autofix-review-verification.sh`, which runs detached pre-round baseline and bite-check legs where `src/` is reverted while gitignored `dist/` still holds the round's compiled build. Auto-enabling `dist/` resolution on `CI=true` would leak round-built `packages/core/dist/` into baseline legs. Explicit opt-in (`QWEN_CI_USE_BUILT_CORE=1`) avoids that confound while letting `ci.yml` enable the fast path cleanly on freshly archived `unit-test-tree.tar.xz` runs.
2. **Why retain `server.deps.inline: [/@qwen-code\/qwen-code-core/]`?**
   As established by the 164-mock audit above, externalizing core breaks core-to-core mocks (`debugLogger`, `storage`, `managed-session-records`, `atomicFileWrite`, `session-tracing { spy: true }`), breaks `acp-bridge -> core` mocking (`facade.test.ts`), and risks native-ESM singleton leakage across reused workers. Switching aliases to compiled `dist/*.js` while keeping core inlined is the minimal safe optimization with zero broken mocks.
3. **Why keep local `let` state bindings + fixture accessors in split `hosted-workspace-tool-turn` files?**
   Each split file keeps the 8 local `let` bindings (`root`, `session`, `harness`, `turn`, `commit`, `messageFitsInline`, `waiters`, `expectWritesStopped`) connected via getter/setter accessors to `setupHostedWorkspaceToolTurnFixture(...)`. This lets all 332 test cases move verbatim without rewriting identifiers inside 16,392 lines of test bodies, avoiding any risk of corrupting shadowed local variables.
4. **Why keep every split file under 1,000 lines and minimize net test growth?**
   `.github/scripts/check-test-file-size.mjs` enforces a 2,500-line hard CI block and a 1,000-line soft advisory target on new test files, while `.github/scripts/check-test-growth.mjs` emits an advisory warning at `>= 2,000` net test lines and hard-blocks at `> 4,000`. Extracting zero-dependency mock factory helpers (`hosted-workspace-tool-turn-mocks.ts`, `worktree-retention-mocks.ts`) keeps all 29 split serve test files `<= 986` lines (plus `scripts/tests/unit-vitest-configs.test.ts` `<= 990` lines — 100% green in `check-test-file-size.mjs`) AND brings total net test growth across `packages/` down from `+4,491` (blocked) to `+2,218` lines (advisory-only, well below the `4,000` hard ceiling) while reducing tail latency from ~100–163s down to ~10–55s.

## Constraints, Risks & Mitigations

- **Stale local `dist/` risk**: Mitigated because `QWEN_CI_USE_BUILT_CORE` is opt-in and off by default; local development and autofix verification keep reading live `.ts` sources.
- **Unbuilt checkout with `QWEN_CI_USE_BUILT_CORE=1`**: Mitigated by per-package `existsSync` checks that fall back cleanly to `src/*.ts`.
- **Fixture circularity with `vi.mock()`**: Mitigated by keeping every `vi.hoisted()` and `vi.mock()` directly at top-level of each test file, routing mock factory bodies through zero-dependency `*-mocks.ts` modules that never import mocked modules at top level, and omitting `vi.mock()` altogether from split files whose tests never exercise the mocked hooks (`worktree-orphan-cleanup` slices 2–3 and `worktree-retention.ownership-and-protection`).
- **`vi.spyOn` on ESM module exports**: Preserved by retaining `vi.mock('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js', ...)` in `worktree-retention.tasks-and-reconfiguration.test.ts` where `vi.spyOn(snapshotService, 'captureWorktreeSnapshot')` is asserted.

## Validation Plan

- Static TypeScript syntax and strict import/binding verification on all touched/created files (zero syntax errors, zero unused imports, zero missing original-scope bindings).
- AST test-call and test-title parity verification confirming exact 1:1 preservation across all 4 split tracks (`6`, `36`, `68`, `332` `it`/`it.each`/`test` calls = `442` total calls, matching `origin/main` verbatim).
- Verification that `scripts/vitest-global-setup.js`'s `aliasedSpecifiers('packages/serve/vitest.config.ts')` output is unchanged (`44 === 44`).
- Verification that all 30 changed test files pass `.github/scripts/check-test-file-size.mjs` in the green bucket (`<= 1,000` lines, max `986`), total net test growth passes `.github/scripts/check-test-growth.mjs` without blocking (`+2,218 < 4,000` hard limit, advisory only), all files follow `kebab-case.ts` / `kebab-case.test.ts` naming, and all touched files pass Prettier formatting (`prettier --check`).
- Pure Node / static verification of `resolveServeWorkspaceAliases()` branches (default source mode, `CI=true` without opt-in, `QWEN_CI_USE_BUILT_CORE=1` with `dist` present + `packages/core/package.json` `exports` parity, and `QWEN_CI_USE_BUILT_CORE=1` fallback when `dist` is absent).

## Acceptance Criteria & Follow-Up Work

### Acceptance Criteria

- [x] `packages/serve/vitest.config.ts` supports opt-in `QWEN_CI_USE_BUILT_CORE=1` built-workspace resolution with fail-safe `src/` fallback and preserved `server.deps.inline`.
- [x] `scripts/tests/unit-vitest-configs.test.ts` pins all branches of `resolveServeWorkspaceAliases()` and `packages/core/package.json` `exports` parity.
- [x] All four >95s test files split cleanly with exact test-count/title parity and every test file `<= 1,000` lines.
- [x] Synchronized English and Chinese design docs committed together.

### Follow-Up Work

1. After PR #22402 merges, set `QWEN_CI_USE_BUILT_CORE: '1'` in `.github/workflows/ci.yml` for the unit-test job (where `unit-test-tree.tar.xz` guarantees fresh compiled `dist/` outputs) and measure the resulting `collect` wall-clock delta in CI.
2. Refresh `scripts/ci/linux-unit-weights.json` via `scripts/ci/refresh-unit-weights.py` from post-merge JUnit artifacts so the 2-shard sequencer balances the new sibling files using observed durations.

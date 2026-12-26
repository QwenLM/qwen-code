# Wave 2 CI Wiring and Demand-Driven Lint Dependency Installation

[English](2026-12-26-ci-wave2-wiring-and-demand-install.md) | [简体中文](2026-12-26-ci-wave2-wiring-and-demand-install.zh-CN.md)

- **Status**: Implemented
- **Date**: 2026-12-26
- **Scope**: `.github/workflows/ci.yml`, `.github/scripts/ci/`, `scripts/tests/ci-platform-lanes.test.js`

## Problem Statement

Wave 2 landed four standalone CI acceleration primitives on `main` without activating them in `.github/workflows/ci.yml`:

1. `#22423` added opt-in `vite preview` serving (`WEB_SHELL_E2E_USE_PREVIEW=1`) for Web Shell Playwright E2E smoke runs, while `web_shell_e2e_smoke` still booted `vite dev` on every shard despite already unpacking `packages/web-shell/dist/` from `unit-test-tree.tar.xz`.
2. `#22422` added per-workspace unit-test pass digest caching (`scripts/ci/workspace-test-cache.mjs`), while `test` and `.github/scripts/ci/run-unit-test-lanes.sh` neither recorded trusted `main` markers nor skipped unchanged workspaces on PRs.
3. `#22444` added a standalone value-only reverse-import test selector (`scripts/ci/select-affected-tests.mjs`), while `test` still executed every test file in every affected workspace.
4. `#22424` added the opt-in built-core Vitest alias fast path (`QWEN_CI_USE_BUILT_CORE=1`) in `packages/serve/vitest.config.ts`, while `test` did not enable it after unpacking fresh `dist/`.

In addition, `lint_and_static` still executed a full `corepack pnpm install --frozen-lockfile` (~90–120 s) on every `docs_only` and `github_ci_only` pull request solely to supply `prettier` and `yaml` (for `Run Prettier`, `Check lint gate freshness`, and `Run lint gate freshness tests`), even when ESLint had zero targets.

## Goals and Non-Goals

### Goals

- Activate `#22423`, `#22422`, `#22444`, and `#22424` in `.github/workflows/ci.yml` and `.github/scripts/ci/run-unit-test-lanes.sh` with strict fail-closed fallbacks.
- Enforce strict trust boundaries on workspace test caching: `push` to `refs/heads/main` always runs full tests and is the sole writer; `pull_request` (including forks) is strictly read-only.
- Handle small affected-test subsets (`M < SHARD_TOTAL`) deterministically across Vitest shards so no shard fails with Vitest's "No test files found" exit.
- Make `lint_and_static` dependency installation demand-driven without hardcoded file-extension rules, skipping full `pnpm install` whenever only locked zero-dependency `prettier` and `yaml` are required.

### Non-Goals

- Changing `push: main` or `merge_group` test completeness (both continue running full unskipped suites).
- Modifying `qwen-autofix.yml` or other workflows that run against unbuilt checkouts.
- Hardcoding `.md` or path-extension lists inside the lint install decision.

## Design Decisions

### 1. Web Shell E2E Preview Mode (`#22423`)

- `test_build` builds `packages/web-shell` (`dist/index.html`, `sw.js`, `assets/*`) and packages it into `unit-test-tree.tar.xz` via `node scripts/ci-build-cache.mjs paths`.
- `web_shell_e2e_smoke` unpacks `unit-test-tree.tar.xz` before `Run web-shell browser smoke`.
- Setting `WEB_SHELL_E2E_USE_PREVIEW: '1'` on `Run web-shell browser smoke` activates `vite preview` when `packages/web-shell/dist/index.html` exists, blocks production service worker caching, and lazily serves `/e2e/*` harnesses via `createE2eHarnessPreviewMiddleware`. If `dist/index.html` is absent, `playwright.config.ts` falls back to `npm run dev`.

### 2. Per-Workspace Unit Test Cache (`#22422`)

- **Shard-scoped cross-arch `v2` keys & workspace-relative path**: Each shard (`matrix.shard` of `2`) uses key `qwen-unit-test-cache-v2-${{ runner.os }}-shard-${{ matrix.shard }}-of-2-<sha>` and stores `.qwen-unit-test-cache/passed.json` (git-ignored and excluded from `collectRepoFiles()` / signature hashing in `scripts/ci/workspace-test-cache.mjs`) so `actions/cache` v4 hashes an identical path across all self-hosted ECS runner slots.
- **Cross-arch sharing with native fail-closed carve-out**: `runner.arch` is omitted from the Actions cache key and from global runtime-context rejection (`platform`, `nodeMajor`, `shard`, and `coverage` remain strictly enforced globally) so Linux X64 `push: main` runs warm pure JS/TS workspace digests for the Linux ARM64 `ecs-qwen-ephemeral` runners that serve untrusted fork PRs (unit-test shards on `main` and on trusted PRs both run on the X64 `ecs-qwen` fleet). Workspaces that compile or load native binaries or addons (`ARCH_SENSITIVE_WORKSPACES`: `packages/audio-capture`, `packages/core`, `packages/cua-driver/typescript`, `packages/harness/cli`, `packages/harness/core`, `packages/node-repl`, `packages/qwen-live`) remain strictly pinned to `process.arch` inside their workspace signatures and fail closed across architectures; `packages/core` qualifies because its unit tests execute the prebuilt `sharp`/libvips and `@lydell/node-pty` binaries it depends on.
- **Trusted writer (`push` to `refs/heads/main` only)**:
  - Runs the full test suite unconditionally (never sets `QWEN_CI_TEST_CACHE_FILE`).
  - Only after `steps.unit_tests.outcome == 'success'`, `Record workspace test cache` runs `workspace-test-cache.mjs record-passed` with `QWEN_CI_COVERAGE=''` and `UNIT_TEST_SHARD='${{ matrix.shard }}/2'` (so runtime context matches PR runs while `main` ran the full coverage superset) and `Save workspace test cache` publishes the marker via `actions/cache/save`.
- **Read-only reader (`pull_request` only)**:
  - `Restore workspace test cache` runs `actions/cache/restore` (`continue-on-error: true`, `timeout-minutes: 2`). `ci.yml` never saves test cache on `pull_request`.
  - `QWEN_CI_TEST_CACHE_FILE` is populated with `.qwen-unit-test-cache/passed.json` only when `github.event_name == 'pull_request'` and `restore_test_cache` matched a key.
  - Inside `run-unit-test-lanes.sh`, `filter_cached_workspaces` double-checks `GITHUB_EVENT_NAME == 'pull_request'`, verifies `cacheValid === true` from `workspace-test-cache.mjs filter-passed --json`, logs `[cache-hit] <workspace>` for verified skips, returns early without calling root `npm run test:ci` if all workspaces in the lane hit, and fails closed to running all workspaces on any error or mismatch.

### 3. Value-Only Affected Test Selection and Sharding (`#22444`)

- **PR-only step**: `Select affected unit tests` runs only on `pull_request` when `ci_profile == 'full'`, `affected_workspaces != ''`, and `skip_unit_tests != 'true'`.
- **Trusted diff source**:
  - In `classify_pr`, the 3-dot GitHub Compare API call (`repos/$GITHUB_REPOSITORY/compare/$SCOPE_BASE...$SCOPE_HEAD`) always returns `merge_base(base, head)..head` pinned on both SHAs. Because downstream jobs trial-merge latest base via `merge-base-tip.sh`, `classify_pr` validates `.merge_base_commit.sha` as a 40-hex SHA and `.files` as an array (rather than requiring `base_commit.sha == merge_base_commit.sha`) so behind-base PRs retain `isolated_workspace`, `affected_workspaces`, and `run_ci_meta_tests` scoping while missing/invalid responses still fail closed to `[]`.
  - In `Select affected unit tests`, when `merge-base-tip.sh` trial-merged `BASE_TIP_SHA` into `HEAD`, runs `node scripts/ci/select-affected-tests.mjs --base "${BASE_TIP_SHA}" --head HEAD --workspaces "${AFFECTED_WORKSPACES}" --timings`.
  - Otherwise (PR head already contains latest base or trial merge was skipped), pipes the trusted 3-dot GitHub Compare API file list (`repos/${GITHUB_REPOSITORY}/compare/${SCOPE_BASE}...${SCOPE_HEAD}`) into `select-affected-tests.mjs`, with a defense-in-depth jq `error(...)` guard unless `.merge_base_commit.sha` is a valid 40-hex SHA and `.files` is a non-empty array (`select-affected-tests.mjs` also fails closed on `[]`); any failure leaves `affected_tests_file` unset (and `QWEN_CI_AFFECTED_TESTS_FILE` empty) so the lane falls back to full workspace unit suites.
- **Deterministic shard partitioning (`.github/scripts/ci/resolve-affected-shard.mjs`)**:
  - Converts repo-relative paths (`packages/cli/src/foo.test.ts`) to workspace-relative paths (`src/foo.test.ts`), rejecting any path traversal or mismatched workspace prefix by failing closed to `FULL`.
  - When `mode === 'selected'` and `files.length === 0`, skips the workspace cleanly (`[affected-tests] <ws>: 0 affected test files (skipping)`) only when the workspace's `test:ci` script is a plain single Vitest command (`isPlainVitestTestCi`); workspaces whose `test:ci` includes a non-Vitest preamble (such as `typecheck:public-surface` or `npm run build`) fail closed to `FULL` in `resolve-affected-shard.mjs`.
  - When `files.length > 0` and `--shard=K/N` is active, partitions the sorted unique files round-robin (`idx % N === K - 1`). Shards assigned zero files skip cleanly without spawning Vitest; shards assigned one or more files invoke `run_suite npm run test:ci --workspace=<ws> -- <files...> <non-shard-args...>` (retaining `--passWithNoTests`, `--retry`, RPC retry handling, and `report_workspace_times` duration reporting into `$GITHUB_STEP_SUMMARY`, without re-sharding).
  - Any error, malformed JSON, missing workspace entry, or `mode !== 'selected'` fails closed to full workspace `test:ci`. `QWEN_CI_EXTRA_TESTS` remains preserved in all modes.

### 4. Built-Core Vitest Alias Fast Path (`#22424`)

- `Run tests and generate reports` in `test` exports `QWEN_CI_USE_BUILT_CORE: '1'` immediately after unpacking fresh `unit-test-tree.tar.xz`.
- `packages/serve/vitest.config.ts` checks per-package `dist/` sentinels and falls back per-package to `src/` if absent. Detached or unbuilt workflows (`qwen-autofix.yml`) do not set this variable.

### 5. Demand-Driven `need_node_modules` in `lint_and_static`

- `.github/scripts/ci/lint-needs-install.mjs` (strictly Node-builtin-only plus `scripts/lint-scope.js`) computes `need_node_modules`:
  - Returns `false` **only** when `eventName === 'pull_request'`, `ciProfile` is `docs_only` or `github_ci_only`, `pnpm-lock.yaml` unambiguously pins root `devDependencies` versions of `prettier` and `yaml`, and (for `github_ci_only`) `getLintScope()` returns `!scope.full && scope.eslint.length === 0`.
  - Fails closed to `true` on `full`, `ci_meta_only`, `java_only`, `push`, `merge_group`, `workflow_dispatch`, any ESLint target, full-lint fallback, or any error.
- When `need_node_modules == 'false'`, `Provision lightweight lint tools` (`continue-on-error: true`) installs only the exact lockfile-pinned zero-dependency `prettier` and `yaml` packages (`--ignore-scripts`, cached under trusted `XDG_DATA_HOME` on persistent runners or run-local `RUNNER_TEMP` on ephemeral/hosted runners), symlinks `node_modules/{prettier,yaml,.bin/prettier}`, and verifies ESM imports.
- `Install dependencies` runs whenever `need_node_modules != 'false' || steps.lightweight_lint_tools.outcome != 'success'`, guaranteeing automatic fail-closed fallback to full `corepack pnpm install --frozen-lockfile`.

## Constraints and Risks

- **Security / Cache Poisoning**: Fork PRs never write to `actions/cache` for unit test markers and never share `XDG_DATA_HOME` for lightweight lint tools (`Create isolated HOME` sets `XDG_DATA_HOME` only on the trusted persistent pool).
- **Workflow Size & Budget**: Changes keep `ci.yml` within `.ci-budget` (0 new jobs, 0 timeout growth) and update `.github/workflows/.size-baseline` if the byte count exceeds the 4,096-byte allowance.
- **Lint Gate Freshness**: Both new `lint_and_static` steps remain outside `CI_PLUMBING_STEPS` so changes to the demand-driven install gate continue to participate in freshness validation.

## Validation Plan

- Pure-Node unit tests:
  - `node --test .github/scripts/ci/lint-needs-install.test.mjs`
  - `node --test .github/scripts/ci/run-unit-test-lanes.test.mjs`
  - Existing dep-free suites under `.github/scripts/ci/*.test.mjs` and `scripts/ci/*.test.mjs`
- Static & workflow guards:
  - `node --check` on all new/edited `.mjs` files
  - `bash -n .github/scripts/ci/run-unit-test-lanes.sh`
  - `shellcheck -x --check-sourced --enable=all --exclude=SC2002,SC2129,SC2310 --severity=warning .github/scripts/ci/run-unit-test-lanes.sh`
  - `yamllint -c .yamllint.yml .github/workflows/ci.yml`
  - `actionlint`
  - `bash .github/scripts/check-workflow-size.sh`
  - `node .github/scripts/check-ci-budget.mjs`

## Acceptance Criteria

1. `web_shell_e2e_smoke` sets `WEB_SHELL_E2E_USE_PREVIEW: '1'` after unpacking `unit-test-tree.tar.xz`.
2. `test` restores workspace test cache read-only on `pull_request` and saves only on passing `push` to `refs/heads/main`; `run-unit-test-lanes.sh` logs `[cache-hit]` and skips unchanged workspaces on PRs while never skipping on `push`/`merge_group`.
3. `test` selects affected unit tests on scoped PRs and shards small file lists cleanly without Vitest zero-file shard failures, failing closed on any error.
4. `test` sets `QWEN_CI_USE_BUILT_CORE: '1'`.
5. `lint_and_static` skips full `pnpm install` on `docs_only` and ESLint-free `github_ci_only` PRs using locked zero-dep `prettier` + `yaml`, failing closed to full install on any error or ESLint target.
6. All pure-Node tests, workflow size/budget guards, `yamllint`, `shellcheck`, and `actionlint` pass.

# Speed up PR CI and scope test execution to affected workspaces

[English](2026-12-25-ci-speedup-and-scoped-testing.md) | [简体中文](2026-12-25-ci-speedup-and-scoped-testing.zh-CN.md)

## Problem

Live measurements on `QwenLM/qwen-code` (`ci.yml`, `2026-12-25`) show that a
normal PR waits **42–58 minutes** on the required `Test (ubuntu-latest)` gate
and **70–113 minutes** for the full `ci.yml` workflow to finish, even when the
PR changes a single package or a few unit tests:

- **Narrow scope isolation**: `.github/scripts/ci/isolated-workspace.mjs` only
  exempted `packages/web-shell/client/` and four tiny leaf packages. Any edit
  to `packages/cli`, `packages/serve`, a channel adapter, a leaf package such
  as `packages/worker-gateway` or `packages/node-repl`, or a pure `*.test.ts`
  change fell back to the full 35-workspace unit suite (~4,700 test files),
  all 287 `scripts/tests` files, and all 84 no-AK integration test files.
- **CI meta-tests on every product PR**: 135+ suites in `scripts/tests` test
  GitHub workflows, release automation, triage/autofix/verify-pr bots, and
  benchmarks (`qwen-triage-workflow.test.js` 207s,
  `qwen-autofix-weakening-workflow.test.js` 192s, `strict-pr-verifier.test.js`
  116s, etc.), adding **7–12 minutes per unit shard** to product PRs that never
  touch `.github/` or `scripts/`. Likewise, `Run .github/scripts helper tests`
  adds **~74s** to `Lint & Static` on every product PR.
- **Slow pre-shard build and archive**: `Build unit-test tree` takes
  **7.3–9.6 minutes** before any downstream shard can start. Nearly 74% of the
  build step (`~190s`) was spent running five `packages/web-shell` build steps
  serially (`vite build`, `vite.lib`, `transcript`, `tsc`, and
  `generate:notices`, which `Lint & Static` already verifies), and archiving
  the built tree with `XZ_OPT='-3 -T2'` took **42–53s**.
- **Serial and overly broad `web-shell E2E Smoke`**: The 4-shard Playwright
  smoke job (~1,250 `@smoke` tests, 30–55m per shard) waited for `test_ubuntu`
  to finish before starting and ran on unrelated channel adapters and pure
  unit-test edits.

## Design

- **Trusted PR test scope classifier (`.github/scripts/ci/pr-test-scope.mjs`)**:
  Reuses the existing trusted-base compare listing in `classify_pr` (zero extra
  GitHub API calls) and fails closed on empty, malformed, or 300-entry
  truncated listings.
  - `run_ci_meta_tests`: `false` only when every non-doc change is under
    `packages/`, `integrations/`, or `integration-tests/`, touches no
    `package.json` or `qwen-extension.json`, and touches none of the explicit
    product files read by CI/workflow meta-tests.
  - `affected_workspaces`: For changes confined to workspace source trees
    (`<dir>/src/` or `packages/web-shell/client/`), computes the transitive
    reverse-dependency closure from trusted workspace manifests plus audited
    non-manifest runtime edges (`packages/web-shell -> cli/serve/core`).
    Foundation changes touching `packages/core` production sources keep the
    full unit suite. Pure unit-test-only PRs (`*.test.*`, `*.spec.*`,
    `__snapshots__/`) restrict unit tests to only the directly touched
    workspace(s).
  - `skip_no_ak_integration`: `true` only for pure unit-test-only PRs or
    scoped closures that do not touch any package exercised by the no-AK
    integration suite.
- **Product-only `scripts/tests` selector (`.github/scripts/ci/select-scripts-tests.mjs`)**:
  When `QWEN_CI_SKIP_WORKFLOW_TESTS=1`, `run-unit-test-lanes.sh` filters out
  CI/workflow/release/autofix/triage/verify-pr/Java-CI/benchmark meta-tests
  while keeping every product-contract script test. `Lint & Static` likewise
  gates `Run .github/scripts helper tests` on `run_ci_meta_tests != 'false'`.
  Post-merge `main` pushes, `merge_group`, `workflow_dispatch`, and any PR
  touching `.github/`, `scripts/`, manifests, or CI-referenced files keep the
  full meta-test and helper batteries.
- **Parallel affected-workspace execution in `run-unit-test-lanes.sh`**:
  When `QWEN_CI_AFFECTED_WORKSPACES` is set, heavy workspaces (`packages/serve`,
  `packages/core`) run in the main lane concurrently with secondary workspaces
  (`packages/cli`, channels, leaves) in the side lane, and
  `test:standalone:runtimes:ci` runs only when `cli`/`core`/`serve` production
  sources are in scope.
- **Parallel `packages/web-shell` build and faster built-tree archive**:
  `packages/web-shell/scripts/build-steps.mjs` cleans `dist/` once and runs the
  app Vite build, library Vite build, transcript Vite build (staging library
  and transcript outputs under `os.tmpdir()` outside Vite's root so neither
  `staticCompression` nor `@tailwindcss/vite`'s Oxide content scanner can race
  with or scan another pass's emitted JS, keeping `transcript.js` hermetic and
  byte-identical to serial builds), and `tsc -p tsconfig.lib.json` concurrently
  before merging into `dist/`. When `QWEN_CI_TEST_TREE=1`, it skips the
  redundant `generate:notices` step already verified by `Lint & Static`.
  `test_build` uses `XZ_OPT='-0 -T4'` for the ephemeral `unit-test-tree.tar.xz`
  handoff archive.
- **Parallel & tighter `web-shell E2E Smoke`**:
  `web_shell_e2e_smoke` now depends on `[classify_pr, test_build, lint_and_static]`
  so it starts alongside unit and integration shards once lint and build pass.
  `classify-web-shell-smoke.mjs` excludes non-browser unit tests and narrows
  channel triggers to `packages/channels/{base,email,github}/`.

## Acceptance & Verification

- Unit tests cover `pr-test-scope.mjs`, `select-scripts-tests.mjs`, and the
  tightened `classify-web-shell-smoke.mjs` rules (including fail-closed cases).
- CI workflow contract tests (`ci-platform-lanes.test.js`,
  `ci-isolated-workspace.test.js`, `web-shell-managed-host-workflow.test.js`,
  `check-ci-budget.mjs`, and `check-workflow-size.sh`) pass with updated
  expectations and `.size-baseline`.
- Full-repo `main` push / `merge_group` / `workflow_dispatch` coverage remains
  100% intact.

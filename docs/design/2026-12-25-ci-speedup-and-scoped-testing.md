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
    `packages/` or `integrations/`, touches no `package.json` or
    `qwen-extension.json`, and touches none of the explicit product files read
    by CI/workflow meta-tests (including `integration-tests/**`,
    `packages/web-shell/playwright*.config.ts`,
    `packages/web-shell/client/e2e/visuals/`,
    `packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts`, Java
    roots, and satellite trees).
  - `affected_workspaces` & `extra_tests`: For changes confined to workspace
    source trees (`<dir>/src/`, `packages/web-shell/client/`, plus non-`src/`
    workspace test/conformance/E2E trees `packages/sdk-typescript/test/`,
    `packages/acp-protocol/conformance/`, `packages/qwen/e2e/`,
    `packages/cua-driver/typescript/test/`, and
    `integrations/external-context-mem0/test/`), computes the transitive
    reverse-dependency closure from trusted workspace manifests plus audited
    non-manifest runtime edges (`packages/web-shell -> cli/serve`). Instead of
    adding `packages/core` to `EXTRA_REVERSE_EDGES['packages/web-shell']`
    (which previously triggered the full suite for every
    `acp-bridge`, `acp-protocol`, `sdk-typescript`, `channels/*`, and
    `web-shell+serve` PR), emits the single cross-package core contract test
    (`packages/core:src/managed-runtime/managed-event-envelope.test.ts`) via
    `extra_tests` (`QWEN_CI_EXTRA_TESTS`). Pure
    unit-test-only PRs (`*.test.*`, `*.spec.*`, `__snapshots__/`) restrict unit
    tests to only the directly touched workspace(s). Test-free Markdown outside
    `docs/` (such as `packages/web-shell/README.md`) is treated as inert in both
    `isolated-workspace.mjs` and `pr-test-scope.mjs`, and pure `java_only` or
    satellite files are ignored when scoping TypeScript workspaces on mixed PRs
    (while keeping `run_ci_meta_tests: true`).
  - **Core production edits**. For additions and modifications confined to
    ordinary JS/TS files in `packages/core/src/`, the trusted classifier sends
    every workspace with `test:ci` to the reverse-import selector. This includes
    consumers without a manifest dependency, so these runs bypass the
    manifest-based pass cache. Selection also follows the path-based launches
    of the fuzzy search worker, Code Mode host, sandbox file worker and both
    sandbox relays.
    These links affect test selection only. The cycle check uses module imports.
    The managed event envelope source scan, standalone runtime checks and
    no-AK integration stay enabled. Root exports,
    declarations, assets, deletions, renames, mixed production changes and
    indirect dependencies on Core retain full suites. An unmapped Core source
    or a selector error also runs all suites. Setup dependencies, large runtime
    cycles and selections above 65% retain the existing workspace fallbacks.
  - **Core cycles**. Approval-mode derivation and extension lifecycle telemetry
    no longer form a runtime cycle with `config/config.ts`, and remaining leaf
    cycles in `llm-chat`, `mcp-pool-key`, and `telemetry/sdk` are broken. CI
    enforces a single unified ceiling of 6 files across all of `packages/core`
    (failing closed if no Core production files are discovered), well below the
    selector's 20-file large-SCC fallback threshold.
  - `skip_unit_tests` & `skip_no_ak_integration`: Dedicated lightweight scopes
    handle `integration-tests/**`-only PRs (`skip_unit_tests: true`,
    `run_ci_meta_tests: true`, keeping `test_build` + `integration_no_ak` +
    `typecheck:integration` + `scripts/tests` + `HELPER_TESTS`),
    `packages/web-shell/client/e2e/**` (+ `playwright*.config.ts`)-only PRs
    (`skip_unit_tests: true`, `skip_no_ak_integration: true`, keeping
    `test_build` + `web_shell_e2e_smoke`, plus `mockDaemon-fixture.test.ts` via
    `extra_tests` when `playwright.config.ts` or `global-setup.ts` changes, and
    `run_ci_meta_tests: true` for `playwright*.config.ts`, `client/e2e/visuals/`,
    and `sessionListDensityFixture.ts`), and pure `TEST_READ_MARKDOWN` /
    helper-read Markdown PRs such as `AGENTS.md` + `CONTRIBUTING.md` or
    `docs/users/configuration/settings.md` (`skip_unit_tests: true`,
    `skip_no_ak_integration: true`, running only the exact audited product
    Vitest files via `extra_tests`, with key-parity and repo-wide fs-read drift
    guards in `pr-test-scope.test.mjs` run on every `full` PR by a dedicated
    `lint_and_static` step — the helper battery that also carries that suite
    skips when `run_ci_meta_tests` is false, which is exactly the product PR
    that adds a new Markdown read — and keeping `run_ci_meta_tests: true`
    whenever any changed Markdown file is read by `HELPER_TESTS` or
    `scripts/tests`). A scoped Markdown or web-shell E2E path beside a direct
    `packages/core/src` change no longer fails Core's direct-source check, so
    that pair keeps file selection instead of falling back to every suite.
    Mapped scoped-Markdown tests stay in `extra_tests` even when their
    workspace is already in the affected closure, because the file selector
    can narrow that workspace to `selected` tests rather than its full suite.
    `skip_no_ak_integration` is also `true` for pure unit-test-only PRs or
    scoped closures that do not touch any package exercised by the no-AK
    integration suite.
- **`ci_meta_only` profile, narrowed Java carve-out, and `java_only` lint trimming (`.github/scripts/ci/classify-profile.mjs` + `ci.yml`)**:
  - Introduces `ci_meta_only` (strictly fail-closed) for PRs confined to
    non-core-CI `.github/workflows/*.yml` (excluding `ci.yml`, `e2e.yml`,
    `codeql.yml`, `build-*.yml`, and `qwen-autofix.yml`), non-core-CI
    `.github/scripts/**` (including pure PR classifier and scope-selection
    scripts whose `classify_pr` execution always runs the trusted base copy and
    whose coverage lives entirely in `HELPER_TESTS` and `scripts/tests`, while
    still excluding `ci.yml`'s build/runner/full-lint-gate scripts and
    product-read scripts), non-`dist` CI-meta `scripts/tests`,
    `CI_META_READ_MARKDOWN` (the 30 verified Markdown files read only by
    `scripts/tests` / `.github/scripts`), and audited non-workspace satellite
    trees (`packages/sdk-python/`, `packages/mobile-shell/` excluding
    `gradle/wrapper/` which `check-desktop-isolation.js` verifies,
    `packages/desktop/`, `packages/live-host/`, `packages/cua-driver/python/`,
    `docs-site/`, `deploy/`). `ci_meta_only` skips `test_build`, unit shards,
    `integration_no_ak`, and `web_shell_e2e_smoke`, while running
    ESLint/Prettier/actionlint/shellcheck/yamllint, full `HELPER_TESTS`, and
    the referencing `scripts/tests` suites (`select-scripts-tests.mjs
--ci-meta-for-files`, fed by `git diff --name-only --no-renames`) inside
    `lint_and_static`.
  - Removes the verified path-string false-positive READMEs from
    `TEST_READ_MARKDOWN` and upgrades `classify-profile.test.mjs` to enforce
    fs-reading test coverage across every profile boundary.
  - Narrows `JAVA_FILES_READ_BY_TYPESCRIPT` from all of
    `packages/managed-agent-server/contracts/` to the exact TS-read paths
    (OpenAPI resources, `WorkspaceToolProfiles.java`,
    `DefaultManagedExtensionPermissionPolicy.java`, `ManagedLoopSkill.java`,
    and `verification/src/test/resources/`).
  - Trims JS-only steps (`Audit critical runtime dependencies`,
    `Check lockfile`, `Check package boundaries`, `Run i18n check`,
    Web Shell/VS Code notices, and `Run .github/scripts helper tests`) on
    `java_only` inside `lint_and_static` while preserving Flyway, schema,
    contract, incremental lint/Prettier, and Java-referencing `scripts/tests`
    checks (mixing Java with helper-tested `.github` files fails closed to
    `full`).
- **Product-only & CI-meta `scripts/tests` selector (`.github/scripts/ci/select-scripts-tests.mjs`)**:
  When `QWEN_CI_SKIP_WORKFLOW_TESTS=1`, `run-unit-test-lanes.sh` filters out
  CI/workflow/release/autofix/triage/verify-pr/Java-CI/benchmark meta-tests
  while keeping every product-contract script test. On `ci_meta_only`,
  `select-scripts-tests.mjs --ci-meta-for-files` selects only the non-`dist`
  `scripts/tests` suites edited by or referencing the PR diff (failing closed
  to `--ci-meta` when the base diff is unavailable). `Lint & Static` gates
  `Run .github/scripts helper tests` on `(full || ci_meta_only) && scripts_unit
!= 'true' && run_ci_meta_tests != 'false'`. Post-merge `main` pushes,
  `merge_group`, `workflow_dispatch`, and any PR touching core CI files keep
  the full meta-test and helper batteries.
- **Parallel affected-workspace and targeted extra-test execution in `run-unit-test-lanes.sh`**:
  When `QWEN_CI_SKIP_UNIT_TESTS=1`, skips all workspace unit suites and runs
  only `QWEN_CI_EXTRA_TESTS` (if set) plus `scripts/tests` when CI-meta tests
  are required. When `QWEN_CI_AFFECTED_WORKSPACES` is set, heavy workspaces
  (`packages/serve`, `packages/core`) run in the main lane concurrently with
  secondary workspaces (`packages/cli`, channels, leaves) and targeted
  `QWEN_CI_EXTRA_TESTS` specs in the side lane, and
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

- A covered Core leaf schedules each matching Core and downstream test once
  across three shards. Adding an unmapped source to that PR runs all suites.
- Every runtime cycle in `packages/core` stays at or below the unified 6-file
  ceiling (with no `config/config.ts` exception); growth above the ceiling or
  an empty Core graph fails CI.
- Changes to either relay's status parser include the shared Linux relay test.
  Changes to worker (including `sandbox/file-worker.ts`) or host code reach
  their tests through scoped launcher selection.
- Unit tests cover `pr-test-scope.mjs`, `select-scripts-tests.mjs`, and the
  tightened `classify-web-shell-smoke.mjs` rules (including fail-closed cases).
- CI workflow contract tests (`ci-platform-lanes.test.js`,
  `ci-isolated-workspace.test.js`, `web-shell-managed-host-workflow.test.js`,
  `check-ci-budget.mjs`, and `check-workflow-size.sh`) pass with updated
  expectations and `.size-baseline`.
- Full-repo `main` push / `merge_group` / `workflow_dispatch` coverage remains
  100% intact.

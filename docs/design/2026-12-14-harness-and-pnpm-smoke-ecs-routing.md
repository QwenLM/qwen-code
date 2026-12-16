# Routing Harness CI and pnpm Worktree Smoke onto ECS Runners

[English](2026-12-14-harness-and-pnpm-smoke-ecs-routing.md) | [简体中文](2026-12-14-harness-and-pnpm-smoke-ecs-routing.zh-CN.md)

**Status:** Implemented in this PR (local gates and `actionlint` passed; live ARM64 `ecs-qwen` execution verified on `ecs-qwen-hz18-17` and `ecs-qwen-hz14-3` in PR #20515)
**Date:** 2026-12-14

## Problem Statement

With 100+ pull requests merging daily on `QwenLM/qwen-code`, GitHub-hosted runner capacity is routinely saturated, leaving trusted maintainer pull requests queued for minutes before execution starts. An audit of `origin/main` established that `ci.yml` (`classify_pr` and `pick_runner`) already routes trusted authors (`OWNER`, `MEMBER`, `COLLABORATOR`), same-repository pull requests, `push`, and `merge_group` to self-hosted ECS runners, whereas several credential-free PR workflows were never connected to the ECS pool:

- `.github/workflows/harness-ci.yml` (`build-and-test`) always ran on `ubuntu-latest` (~14 runs/day), and because `ci.yml` maps `harness_only` PRs to `github_ci_only`, every Harness/qwen maintainer PR spent all of its build, typecheck, unit, and headless E2E compute on hosted runners.
- `.github/workflows/pnpm-worktree-smoke.yml` (`install` matrix) always ran its `ubuntu-latest` leg on GitHub-hosted runners (~67–69 runs/day across PRs and pushes to `main`).

## Goals and Scope Boundaries

### Goals

- Shift trusted `harness-ci.yml` runs and the trusted Linux (`ubuntu-latest`) leg of `pnpm-worktree-smoke.yml` onto the persistent `["self-hosted", "linux", "x64", "ecs-qwen"]` pool, saving ~80–85 hosted Linux jobs per day.
- Preserve hosted fallbacks for untrusted fork PRs, fork repositories (`github.repository != 'QwenLM/qwen-code'`), and the `vars.MAINTAINER_ECS_RUNNER_DISABLED == 'true'` kill-switch.
- Enforce persistent-pool hygiene: per-run isolated `HOME` and `COREPACK_HOME`, shared per-runner `XDG_DATA_HOME`, pre-checkout ownership heal and Git metadata reset, disk floor gate, and post-run Husky hook and home cleanup.
- Preserve existing check names (`Install (ubuntu-latest)`), `pnpm-worktree-smoke.yml` matrix/concurrency/path contracts pinned by `scripts/tests/package-scripts.test.js`, and `.github/workflows/.ci-budget` (`1 20 0` for both workflows).

### Explicitly Out of Scope

- **`ECS_RELEASE_HOST_RUNNER_ENABLED` (remains `false`)**: Repository-level runner inventory (`286` runners) contains zero `ecs-qwen-release-host` runners (org-level runner API returned `HTTP 403` without `admin:org`, while PR #20375 independently confirmed zero online `ecs-qwen-release-host` runners). Enabling the switch would queue release OSS jobs indefinitely, and reusing `ecs-qwen` violates the credential isolation boundary documented in `docs/design/2026-10-16-release-jobs-off-hosted-pool.md`.
- **`.github/workflows/verify-landlock-helper.yml` and `.github/workflows/verify-session-scan-helper.yml`**: Live runner inspection showed that the 240+ online `ecs-qwen-hz7..23` hosts carry read-only `ARM64` CPU labels with a custom `X64` label. Sending native `x64` binary verification to `["self-hosted", "linux", "x64", "ecs-qwen"]` would land on ARM64 hosts and fail to execute `x64` binaries; additionally, `verify-landlock-helper.yml` runs `sudo apt-get install` and `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, which is unsuitable for bare shared persistent runners.
- **`.github/workflows/ci.yml` routing logic**: Audited PR #20271's `Classify PR` log (job `151450554454`) confirmed hosted execution came from an explicit `DISPATCH_LINUX_RUNNER: hosted` dispatch input rather than a routing regression. Changing `ci.yml` routing would yield zero daily hosted savings; the only edit to `.github/workflows/ci.yml` in this PR registers the split sibling routing test suite in `HELPER_TESTS`.
- **macOS and Windows legs of `pnpm-worktree-smoke.yml`**: Kept on `macos-latest` and `windows-latest` because no macOS ECS pool exists and zero `ecs-win` runners are online.

## Proposed Solution

### 1. `.github/workflows/harness-ci.yml`

- Replace static `runs-on: 'ubuntu-latest'` on `build-and-test` with the repository's standard trusted-PR ECS expression:
  - `github.repository == 'QwenLM/qwen-code'`
  - `vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true'`
  - `github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository || contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.pull_request.author_association)`
  - Resolves to `["self-hosted", "linux", "x64", "ecs-qwen"]` when true, otherwise `["ubuntu-latest"]`.
- Keep `timeout-minutes: 20` unchanged (no `.ci-budget` growth).
- Add `defaults.run.shell: 'bash'` and the self-hosted prelude/postlude:
  1. `Isolate runner HOME (self-hosted)`: sets `HOME` and `USERPROFILE` to `${RUNNER_TEMP}/qwen-harness-home-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}`, `COREPACK_HOME` inside that per-run home, and `XDG_DATA_HOME` to `${RUNNER_TOOL_CACHE}/qwen-ci-data`.
  2. `Restore workspace ownership`: restores UID/GID ownership, write permissions, and marks `$GITHUB_WORKSPACE` as a `safe.directory` in the per-run gitconfig.
  3. `Recreate runner Git metadata`: removes `$GITHUB_WORKSPACE/.git` directly before `actions/checkout` (with `persist-credentials: false`).
  4. Node selection: `actions/setup-node` gated on `runner.environment == 'github-hosted'`; `./.github/actions/self-hosted-node` gated on `runner.environment == 'self-hosted'`.
  5. `Disk floor gate (self-hosted)`: runs `bash .github/scripts/check-disk-floor.sh "${GITHUB_WORKSPACE}" "${RUNNER_TEMP:-/tmp}"`.
  6. `Install dependencies`: uses `corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only`.
  7. `Clean isolated HOME (self-hosted)`: `always() && runner.environment == 'self-hosted'` invoking `.github/scripts/ci/reap-isolated-home.sh` with an `rm -rf` fallback.

### 2. `.github/workflows/pnpm-worktree-smoke.yml`

- Keep `strategy.matrix.os` (`['ubuntu-latest', 'macos-latest', 'windows-latest']`), `name: 'Install (${{ matrix.os }})'`, `concurrency`, `on.*.paths`, `timeout-minutes: 20`, and the three smoke verification steps intact so every contract in `scripts/tests/package-scripts.test.js` continues to hold.
- Guard the `runs-on` expression with `matrix.os == 'ubuntu-latest'` plus the same repository, kill-switch, and trusted-author clauses, falling back to `matrix.os` for `macos-latest`, `windows-latest`, untrusted forks, fork repositories, and kill-switch runs.
- Declare `shell: 'bash'` explicitly on every newly added self-hosted `run:` step because the cross-OS matrix has no job-level shell default.
- Add the same pre-checkout isolation, ownership heal, Git metadata reset, `persist-credentials: false` checkout, Node selection, and disk floor gate.
- Add `Clean isolated HOME and Husky hook config (self-hosted)` after `Ensure bootstrap keeps the worktree clean` (`if: "${{ always() && runner.environment == 'self-hosted' }}"`): unsets local `core.hooksPath` in `$GITHUB_WORKSPACE/.git/config`, deletes `$GITHUB_WORKSPACE/.husky/_`, and reaps/removes the per-run home directory.

## Design Decisions and Rationale

- **Throughput policy, not a security boundary**: Under `pull_request`, GitHub executes the PR's own workflow file. The `author_association` and `head.repo.full_name` clauses route trusted load onto the persistent pool and keep untrusted forks hosted by default, matching `ci.yml`, `tui-parity.yml`, and `serve-ab.yml`; neither workflow carries secrets (`permissions: contents: read`).
- **`["self-hosted", "linux", "x64", "ecs-qwen"]` over `["self-hosted", "linux", "arm64"]`**: Five online hosts on `hz12`/`hz13` carry `ARM64` + `ecs-review` without `ecs-qwen`. Naming `ecs-qwen` keeps PR build traffic off dedicated review hosts and matches sibling trusted-PR workflows.
- **Per-run `HOME` + `COREPACK_HOME` with per-runner `XDG_DATA_HOME`**: `pnpm-store.yml` documents `MODULE_NOT_FOUND` crashes caused by incomplete entries in a shared `$HOME/.cache/node/corepack`, and `packages/qwen/src/legacy-transcript/legacy-paths.ts` defaults to `os.homedir()`. Isolating `HOME` and `COREPACK_HOME` per run while pointing `XDG_DATA_HOME` at `${RUNNER_TOOL_CACHE}/qwen-ci-data` (already warmed per runner by `ci.yml`'s `lint_and_static`) avoids both corepack corruption and cold 2,376-package refetches.
- **No `NODE_USE_ENV_PROXY=1` on bare ECS hosts**: Local Node v22.23.4 testing confirmed `corepack` uses `globalThis.fetch` and ignores `HTTP_PROXY` without `NODE_USE_ENV_PROXY=1`, matching `ci.yml`'s `lint_and_static` on bare hosts (where `lint-hz17` completed corepack resolution in ~1.5s without that flag). Conversely, on hosts that already export `NODE_USE_ENV_PROXY=1` (`hz21`/`hz23`), local testing under Node v22.23.4 with proxy env + `NODE_USE_ENV_PROXY=1` confirmed all `harness-ci.yml` build, typecheck, unit, and headless E2E tests pass because `packages/qwen/e2e/helpers/sandbox.ts` allowlists `INHERITED_ENV = ['PATH', 'LANG', 'LC_ALL', 'TERM']` and strips `NODE_USE_ENV_PROXY`.
- **Explicit Husky hook cleanup in `pnpm-worktree-smoke.yml`**: Executing `node scripts/setup-worktree.js` in a clean repository writes `core.hooksPath = .husky/_` to `.git/config` and creates `.husky/_/*`. As documented in `scripts/tests/trusted-workflow-run-runners.test.js`, leftover Git hook configuration is a shared-pool hazard for subsequent jobs that do not wipe `.git`; cleaning it in an `always()` step after the porcelain-clean assertion removes that residue without weakening the smoke check.
- **No `ecs-qwen-ephemeral` branch and no hosted `pnpm-store-cache`**: Untrusted fork PRs stay on `ubuntu-latest` so they neither contend for the 14-slot ephemeral pool nor require changing `timeout-minutes` to an unbounded expression in `.ci-budget`. Hosted legs omit `pnpm-store-cache` to avoid evicting `pnpm-store-triage-*` from the 10 GB repository cache cap.

## Constraints and Risks

- **Architecture and store-warmth shift on trusted Linux runs**: Because online `ecs-qwen` hosts are physical ARM64 machines, `Install (ubuntu-latest)` and `harness-ci.yml` execute on Linux ARM64 for trusted runs (matching `ci.yml` with `LINUX_RUNNER_FLEET=arm64`). When `pnpm-lock.yaml` is unchanged, `setup-worktree.js` hits the warm per-runner store via `--offline` instead of doing a full cold registry download; when `pnpm-lock.yaml` adds packages, it exercises both `--offline` and the `--prefer-offline` fallback. Full cold-install and x64 coverage remain on the hosted macOS, Windows, and untrusted-fork legs.
- **Rollback**: Setting repository variable `MAINTAINER_ECS_RUNNER_DISABLED=true` reverts both workflows immediately to `ubuntu-latest` without a code change.
- **Workflow size ratchet**: Adding self-hosted hygiene steps grew `pnpm-worktree-smoke.yml` past its `2489 + 4096` byte allowance (`7060` bytes) and brought `harness-ci.yml` to `5358` bytes; `.github/workflows/.size-baseline` is updated for both files in this PR.

## Files Changed

- `.github/workflows/harness-ci.yml`
- `.github/workflows/pnpm-worktree-smoke.yml`
- `.github/workflows/ci.yml`
- `.github/workflows/.size-baseline`
- `.github/scripts/ci-runner-routing.harness-pnpm-smoke.test.mjs`
- `scripts/tests/qwen-runner-checkout-workflow.test.js`
- `docs/design/2026-12-14-harness-and-pnpm-smoke-ecs-routing.md`
- `docs/design/2026-12-14-harness-and-pnpm-smoke-ecs-routing.zh-CN.md`

## Validation Plan and Acceptance Criteria

### Acceptance Criteria

1. Trusted `pull_request` (same-repo head or `OWNER`/`MEMBER`/`COLLABORATOR`), `push` (`pnpm-worktree-smoke.yml`), and `workflow_dispatch` runs on `QwenLM/qwen-code` resolve to `["self-hosted", "linux", "x64", "ecs-qwen"]` for `harness-ci.yml` and the `ubuntu-latest` leg of `pnpm-worktree-smoke.yml`.
2. Untrusted fork PRs, fork repositories, and `MAINTAINER_ECS_RUNNER_DISABLED=true` runs resolve to `ubuntu-latest`; `macos-latest` and `windows-latest` in `pnpm-worktree-smoke.yml` always resolve to `macos-latest` and `windows-latest`.
3. Both jobs enforce `Isolate runner HOME` → `Restore workspace ownership` → `Recreate runner Git metadata` → `Checkout (persist-credentials: false)` → mutually exclusive Node setup → `Disk floor gate` → workload → `always()` cleanup, with explicit `shell: 'bash'` on every new self-hosted step in `pnpm-worktree-smoke.yml`.
4. `pnpm-worktree-smoke.yml`'s cleanup step removes `core.hooksPath`, `.husky/_`, and the isolated `HOME` directory on both success and failure paths, and exits `0` idempotently when `.git` is absent.
5. All workflow contract, routing, checkout-hygiene, budget, size-ratchet, and formatting checks pass locally and in PR CI.

### Validation Steps

- `actionlint .github/workflows/harness-ci.yml .github/workflows/pnpm-worktree-smoke.yml .github/workflows/ci.yml`
- `node .github/scripts/check-ci-budget.mjs`
- `bash .github/scripts/check-workflow-size.sh`
- `measure` / `evaluateTestFileSizes` from `.github/scripts/check-test-file-size.mjs` against `77b7fea67ec6..HEAD`
- `node --test .github/scripts/ci-runner-routing.harness-pnpm-smoke.test.mjs`
- `node --test .github/scripts/check-test-file-size.test.mjs .github/scripts/check-lint-gate-freshness.test.mjs .github/scripts/check-ci-budget.test.mjs .github/scripts/harness-skip-parity.test.mjs .github/scripts/check-reusable-workflow-permissions.test.mjs`
- `npx vitest run --config ./scripts/tests/vitest.config.ts --coverage.enabled=false scripts/tests/qwen-runner-checkout-workflow.test.js scripts/tests/ci-platform-lanes.test.js scripts/tests/package-scripts.test.js scripts/tests/workflow-size.test.js scripts/tests/trusted-workflow-run-runners.test.js`
- `npx prettier --check` and `npx eslint` on all touched files
- Live PR CI verification of `harness-ci.yml` and `pnpm-worktree-smoke.yml` executing on online ARM64 `ecs-qwen` hosts

## Follow-up Work

- Provision genuine x64 Linux runners (or containerized non-`sysctl` execution) if `verify-landlock-helper.yml` / `verify-session-scan-helper.yml` x64 legs are later moved off GitHub-hosted runners; `verify-session-scan-helper.yml`'s `arm64-linux` leg (~99 runs/day) can be evaluated independently once Rust toolchain isolation on persistent ECS is verified.
- Provision online `ecs-qwen-release-host` runners before enabling `ECS_RELEASE_HOST_RUNNER_ENABLED`, and address the zero-online `ecs-win` pool currently stalling nightly Windows CI runs.

# PR CI Trial Merge Against Latest Base Branch Tip

[English](2026-12-14-pr-ci-trial-merge-base.md) | [简体中文](2026-12-14-pr-ci-trial-merge-base.zh-CN.md)

**Status:** Proposed / Implemented in PR  
**Date:** 2026-12-14

## Problem Statement

`QwenLM/qwen-code` merges 100+ pull requests per day into `main`. Because
`.github/workflows/ci.yml` explicitly checks out
`github.event.pull_request.head.sha` (avoiding GitHub's asynchronously rebuilt
`refs/pull/<N>/merge` ref, which can lag pushes and break attribution) and
neither `strict_required_status_checks_policy` nor a serial merge queue is
viable at 100+ daily merges with ~38-minute unit shards, PR CI routinely tests a
stale tree many commits behind `main`.

In a 25-PR sample on 2026-12-14, 25/25 merged PRs were behind `main` at merge
time (median 15 commits behind, max 52). As a result, cross-PR semantic
conflicts — removed exports, changed function arity, missing imports, duplicate
Flyway versions, or incompatible shared contract updates — passed PR CI green on
the old branch tree and broke `main` immediately upon merge.

## Goals

1. Validate every Linux PR CI lane (`test_build`, `test`, `lint_and_static`,
   `web_shell_e2e_smoke`, `integration_no_ak`) against the combined tree of the
   PR head and the current base-branch tip at workflow start — without enabling
   a serial merge queue or expanding runner shard counts.
2. Guarantee **byte-for-byte identical trees across all jobs** in the same
   workflow run, even if `main` advances between `test_build` and downstream
   test shards.
3. Preserve shallow `fetch-depth: 1` checkouts so self-hosted ECS runners and
   the squid egress proxy never absorb full-history clones.
4. Keep PR-scoped diff guards (`Check test file size`, `Check TypeScript file
sizes`, `Report test growth`, incremental lint, workflow-size ratchet)
   scoped accurately so unrelated upstream commits are neither blamed on the PR
   nor scanned unnecessarily.
5. Fail closed on merge conflicts so conflicting PRs cannot pass CI on an old
   branch tip.

## Non-Goals

- Enabling GitHub Merge Queue or `strict_required_status_checks_policy: true`.
- Expanding Linux unit-test shard counts.
- Modifying `macOS` / `Windows` / `integration_cli` triggers (those lanes do not
  run on `pull_request` events).

## Proposed Solution

### 1. Pin `(merge_base_tip_sha, merge_base_sha)` once in `classify_pr`

During `pull_request` runs, `classify_pr` resolves two immutable 40-character
hex SHAs once via GitHub REST API:

- `merge_base_tip_sha`: current tip commit of `github.event.pull_request.base.ref`
  (`GET /repos/{owner}/{repo}/branches/{encoded_base_ref}`).
- `merge_base_sha`: merge-base between `merge_base_tip_sha` and
  `github.event.pull_request.head.sha`
  (`GET /repos/{owner}/{repo}/compare/{tip}...{head}?per_page=1`).

If `merge_base_sha == merge_base_tip_sha` (the PR already contains the latest
base tip), `classify_pr` emits empty strings so all downstream jobs skip the
merge with zero extra git fetches. If the GitHub API query fails transiently,
`classify_pr` warns and emits empty strings (fail-open fallback to testing
`head.sha`).

### 2. Deterministic O(1) trial merge via `git merge-tree`

An inline `bash` step invoking `.github/scripts/ci/merge-base-tip.sh` (or
fetching `BASE_TIP_SHA` and piping `git show "${BASE_TIP_SHA}:.github/scripts/ci/merge-base-tip.sh"`
into `bash` when the PR head predates the script) runs immediately after
`Verify checkout includes expected head commit` in all 5 Linux PR jobs
(`test_build`, `test`, `lint_and_static`, `web_shell_e2e_smoke`,
`integration_no_ak`):

1. Validates `HEAD_SHA`, `BASE_TIP_SHA`, `MERGE_BASE_SHA` are 40-char lowercase
   hex SHAs and asserts `git rev-parse HEAD == HEAD_SHA`.
2. Fetches only the missing pinned commits at `--no-tags --depth=1` from
   `origin` (with one retry on transient egress failure, then failing closed so
   downstream shards can never silently diverge from `test_build`).
3. Runs `git merge-tree --write-tree --name-only --messages --merge-base=<merge_base_sha> <head_sha> <base_tip_sha>`:
   - On conflict (non-zero exit): prints the conflicting file paths in an
     `::error::` annotation and exits non-zero, leaving the checkout clean.
   - On clean merge: creates a synthetic merge commit with deterministic
     author/committer metadata (`1970-01-01T00:00:00Z`) and parents
     `[head_sha, base_tip_sha]`, then `git reset --hard` to that commit.
4. Appends `WORKFLOW_SIZE_BASE_SHA=<base_tip_sha>` to `GITHUB_ENV` so
   `check-workflow-size.sh` and `scripts/tests/workflow-size.test.js` treat
   main-side baseline drift as unchanged from base.

### 3. Align downstream cache and diff-scoped checks

- **`test_build` build cache (`BASE_SHA`)**: prefers `merge_base_tip_sha`,
  restoring warm workspace caches from latest `main` rather than a stale base
  commit.
- **`lint_and_static` (`LINT_BASE_SHA`)**: prefers `merge_base_tip_sha` while
  keeping `github.event.pull_request.base.sha` as fallback. Because the
  synthetic merge commit's second parent is `merge_base_tip_sha`,
  `git diff merge_base_tip_sha HEAD` isolates the PR's files on top of latest
  `main`.
- **`Check test file size` (`.github/scripts/check-test-file-size.mjs`)**:
  switches its default line reader from working-tree `readFileSync` to
  `git show <headSha>:<path>` (matching `scripts/ts-file-size-ratchet.mjs`),
  so PR-diff line budgets always measure `headSha` even when the working tree
  contains trial-merged upstream commits.

## Constraints and Risks

- **Git version requirement**: `git merge-tree --write-tree --merge-base`
  requires Git >= 2.40 (`--merge-base` was added in Git 2.40.0; `--write-tree`
  arrived earlier in 2.38). Verified on both `ubuntu-latest` and self-hosted
  ECS runners (Git 2.53.0).
- **In-flight staleness window**: this change validates against `main` at the
  start of each PR CI run, not at the instant of merge. A narrow race remains
  if two conflicting PRs run CI concurrently; follow-up work covers
  dependency-aware freshness checks and post-merge bisect/auto-revert.
- **Lint gate freshness**: editing `classify_pr` and `lint_and_static` in
  `ci.yml` updates the lint gate slice intentionally so in-flight PRs pick up
  the stricter trial-merge gate on their next rebase/merge.

## Validation Plan and Acceptance Criteria

1. Unit and real-git integration tests in
   `.github/scripts/ci/merge-base-tip.test.mjs` (registered in both
   `HELPER_TESTS_DEP_FREE` and `HELPER_TESTS`) verify:
   - Clean trial merge from a `--depth=1` shallow clone yields identical commit
     SHAs across two independent clones, clean `git status`, expected merged
     contents, `WORKFLOW_SIZE_BASE_SHA` export, and PR-only incremental lint
     diff against `base_tip_sha`.
   - Already up-to-date PR skips cleanly as a no-op.
   - Text merge conflict fails closed with conflicting file paths and clean
     working tree.
   - `HEAD` mismatch and malformed SHAs fail closed.
   - All 5 Linux PR jobs in `.github/workflows/ci.yml` wire the action and base
     SHA overrides correctly.
2. `.github/scripts/check-test-file-size.test.mjs` verifies `measure()` reads
   line counts from `headSha` rather than a trial-merged working tree.
3. Existing workflow meta-tests (`check-lint-gate-freshness.test.mjs`,
   `ci-platform-lanes.test.js`, `no-ak-integration-ci.test.js`,
   `workflow-size.test.js`, `check-ci-budget.test.mjs`,
   `ci-isolated-workspace.test.js`, `ci-build-cache.test.js`) all pass.

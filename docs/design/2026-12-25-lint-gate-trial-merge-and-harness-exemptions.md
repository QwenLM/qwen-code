# Trial-Merge-Aware Lint Gate Freshness & `harness`/`qwen` Test-Size Exemptions

[English](2026-12-25-lint-gate-trial-merge-and-harness-exemptions.md) | [简体中文](2026-12-25-lint-gate-trial-merge-and-harness-exemptions.zh-CN.md)

**Status:** Implemented in PR  
**Date:** 2026-12-25

## Problem Statement

Two CI friction sources inside `Lint & Static` routinely force unnecessary
rebases, full-matrix reruns, or manual bypass labels on valid pull requests:

1. **Stale lint-gate false positives after trial merge.** Since
   [2026-12-14-pr-ci-trial-merge-base.md](2026-12-14-pr-ci-trial-merge-base.md),
   `lint_and_static` runs `Merge latest base branch into checkout`
   (`.github/scripts/ci/merge-base-tip.sh`) immediately after checkout,
   synthesizing a deterministic 3-way merge of `head.sha` and the pinned base
   tip before `Install dependencies`, `Run ESLint`, and `Run Prettier`. However,
   `Check lint gate freshness` (`.github/scripts/check-lint-gate-freshness.mjs`)
   still checks all 10 `GATE_FILES` against `head.sha` alone. Whenever `main`
   updates a path-scoped entry in `eslint.config.js` (for example commit
   `2abd0016292a`, which added a single `managed-agent-server` glob), every
   in-flight PR fails `Check lint gate freshness` even though its trial-merged
   checkout already contains that commit — short-circuiting downstream test
   shards and forcing authors to merge `main` and re-run the entire CI matrix.
2. **Test-growth and test-file-size blocks on `packages/harness` and
   `packages/qwen`.** `.github/scripts/check-test-growth.mjs` (2,000-line
   advisory / 4,000-line hard limit) and
   `.github/scripts/check-test-file-size.mjs` (1,000-line advisory / 2,500-line
   hard limit) evaluate every package under `packages/`. However:
   - `packages/harness` is an upstream-synced mirror whose unit tests do not run
     in this repository's CI and cannot be directly edited here
     (`check-harness-direct-edits.mjs`). Routine upstream syncs (e.g. `#22141`,
     +35,818 net test lines) inevitably trip the 4,000-line ceiling and require
     a manual `large-test-approved` label and rerun.
   - `packages/qwen` is actively being built out under the isolated `Harness CI`
     workflow and is already excluded from `scripts/ts-file-size-ratchet.mjs`
     and `scripts/check-folder-shape.mjs`.

## Goals

1. Recognize the trial-merged base tip in `check-lint-gate-freshness.mjs` for
   all working-tree gate files so PRs whose checkout already incorporates the
   latest `main` lint configuration pass without manual merges or reruns.
2. Keep `.github/workflows/ci.yml` checked against `head.sha` (never satisfied
   by the trial merge), because GitHub Actions evaluates workflow definitions
   from `head.sha` before the runner starts.
3. Exempt `packages/harness` and `packages/qwen` from `check-test-growth.mjs`
   and `check-test-file-size.mjs` without weakening checks on any other package.

## Scope Boundaries

In scope:

- `.github/scripts/check-lint-gate-freshness.mjs` and
  `.github/scripts/check-lint-gate-freshness.test.mjs`
- `.github/scripts/check-test-growth.mjs` and
  `.github/scripts/check-test-growth.test.mjs`
- `.github/scripts/check-test-file-size.mjs` and
  `.github/scripts/check-test-file-size.test.mjs`

Out of scope:

- Modifying `.github/workflows/ci.yml` (trial-merge detection reads git `HEAD`
  directly, avoiding workflow churn and applying immediately to in-flight PRs).
- Changing `GATE_FILES`, `CI_PLUMBING_STEPS`, or the existing `ci.yml` slice
  narrowing.
- Modifying `check-harness-direct-edits.mjs` or production file-size ratchets
  (which already exclude `packages/harness` and `packages/qwen`).

## Proposed Solution

### 1. Detect the CI trial merge directly from git `HEAD`

Add `detectTrialMergeBaseTip(headSha)` in
`.github/scripts/check-lint-gate-freshness.mjs`:

- Runs `git log -1 --format=%H%n%P%n%s HEAD`.
- Returns `parents[1]` (the trial-merged base tip SHA) if and only if:
  - `headSha` is a 40-char lowercase hex SHA,
  - `HEAD !== headSha`,
  - `HEAD` has exactly two parents with `parents[0] === headSha` and
    `parents[1]` matching a 40-char lowercase hex SHA, and
  - the commit subject matches `CI trial merge ${baseTipSha} into ${headSha}`
    verbatim (as created by `.github/scripts/ci/merge-base-tip.sh`).
- Fails closed to `null` on any mismatch or git error, preserving the existing
  `headSha`-only behavior whenever no trial merge occurred.

### 2. Split working-tree gate files from workflow gate files

Define `WORKFLOW_GATE_FILES = new Set(['.github/workflows/ci.yml'])`.

In `findStaleGateFiles({ ..., trialMergeBaseTipSha = null })`:

- For `.github/workflows/ci.yml` (or whenever `trialMergeBaseTipSha` is null):
  run the exact existing containment compare against `headSha` and existing
  narrowings.
- For the remaining 9 working-tree gate files when `trialMergeBaseTipSha` is a
  valid 40-char SHA:
  - If `candidate.sha === trialMergeBaseTipSha`, treat the file as contained
    with zero compare API calls.
  - Otherwise compare `${candidate.sha}...${trialMergeBaseTipSha}` and treat
    `ahead` / `identical` as contained.
  - If `main` advanced past `trialMergeBaseTipSha` during the run
    (`diverged` / `behind`), fail closed without running `headSha`-based
    narrowings, because `headSha` no longer reflects the working-tree file on
    disk; re-running `Lint & Static` picks up the newer base tip.

### 3. Exempt `packages/harness` and `packages/qwen` from test-size guards

- In `.github/scripts/check-test-growth.mjs`, export
  `EXEMPT_PACKAGES = new Set(['harness', 'qwen'])` and skip entries belonging
  to those packages in `tally()`.
- In `.github/scripts/check-test-file-size.mjs`, export
  `EXEMPT_PACKAGE_PREFIXES = ['packages/harness/', 'packages/qwen/']` and return
  `false` from `isTrackedTestFile()` for paths under those prefixes.

## Constraints and Risks

- **Workflow changes still require incorporating `main`.** Because GitHub
  Actions loads `.github/workflows/ci.yml` from `head.sha`, trial-merging `main`
  into the checkout cannot add new workflow steps. Keeping `ci.yml` in
  `WORKFLOW_GATE_FILES` preserves this invariant.
- **No extra dependencies.** `check-test-growth.mjs` and
  `check-test-file-size.mjs` stay `node:*` builtin-only for
  `HELPER_TESTS_DEP_FREE`; `check-lint-gate-freshness.mjs` adds no new imports.
- **Temporary `packages/qwen` exemption.** Once `packages/qwen` stabilizes,
  removing `'qwen'` / `'packages/qwen/'` re-enables both limits while keeping
  `packages/harness` permanently exempt.

## Validation Plan

1. Run `node --test` on:
   - `.github/scripts/check-lint-gate-freshness.test.mjs`
   - `.github/scripts/check-test-growth.test.mjs`
   - `.github/scripts/check-test-file-size.test.mjs`
   - `.github/scripts/ci/merge-base-tip.test.mjs`
2. Verify all existing wiring/meta-test pins remain green.
3. Verify formatting and ESLint on every modified file.

## Acceptance Criteria

- A trial-merged checkout whose base tip contains a base-side change to
  `eslint.config.js` (or any other working-tree gate file) passes
  `findStaleGateFiles()` with zero stale entries.
- A base-side lint-gate change to `.github/workflows/ci.yml` still fails
  `findStaleGateFiles()` even when `trialMergeBaseTipSha` contains that commit.
- A base-side working-tree gate change newer than `trialMergeBaseTipSha` fails
  closed without invoking `headSha`-based narrowings.
- `detectTrialMergeBaseTip()` detects real trial-merge commits matching
  `merge-base-tip.sh` and returns `null` for unmerged checkouts, ordinary merge
  commits, mismatched parents, or wrong subjects.
- `check-test-growth.mjs` and `check-test-file-size.mjs` ignore files under
  `packages/harness/` and `packages/qwen/` while keeping all existing limits on
  all other packages.

## Open Questions

None.

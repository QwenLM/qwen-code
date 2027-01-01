# CI Linux Unit Tests 3-Shard Scaling & `docs_only` Light Checkout

> Language: English | [中文](./2026-12-28-ci-linux-3-shards-and-lite-checkout.zh-CN.md)

## Background & Problem

Two cohesive bottlenecks in `.github/workflows/ci.yml` inflate pull-request wall time:

1. **Linux unit tests (`test`) run on only 2 shards**: On contended self-hosted ECS runners and full-suite runs, each 1/2 shard runs roughly half of `packages/cli`, `packages/serve`, `packages/core`, and all secondary workspaces, pushing wall time close to the 60-minute step cap. Scaling the Linux unit test matrix from 2 to 3 shards cuts per-shard work by ~1/3 while keeping runner fan-out well below the historical 8-shard overhead.
2. **`docs_only` PRs in `lint_and_static` perform a full 16,600+ file checkout**: Even though `docs_only` PRs already skip `test_build`, `test`, `integration_no_ak`, `web_shell_e2e_smoke`, and full `pnpm install` (via `lint-needs-install.mjs`), `lint_and_static` still materializes the entire repository tree (including 10,000+ `packages/` and `integrations/` files), making `Checkout` + `Merge latest base branch into checkout` dominate the job duration (~134s P50).

## Design

### Part A: Scale Linux Unit Tests from 2 to 3 Shards

1. **Matrix & shard spec (`.github/workflows/ci.yml`)**:
   - Expand `jobs.test.strategy.matrix.shard` from `[1, 2]` to `[1, 2, 3]`.
   - Update `jobs.test.name` to `Linux unit tests (shard ${{ matrix.shard }}/3)`.
   - Update `UNIT_TEST_SHARD` to `${{ matrix.shard }}/3` in both `Run tests and generate reports` and `Record workspace test cache`.
   - Update workspace test cache `v2` `key` and `restore-keys` from `-of-2-` to `-of-3-` in `Restore workspace test cache` and `Save workspace test cache` so shard-keyed pass caches never collide across shard counts.
   - Keep shard-1-only tasks (`QWEN_CI_SKIP_STANDALONE_RUNTIMES`, `Package and scan Chrome extension artifacts`) on `matrix.shard == 1`.
2. **Duration-balanced sequencer (`scripts/ci/linux-unit-sequencer.ts`)**:
   - Generalize `LinuxUnitSequencer.shard()` from `shard?.count !== 2` to `!shard || shard.count < 2`.
   - For each chunk of `count = shard.count` files sorted by descending historical duration (and path tie-breaker), assign heavier files to lighter shards in deterministic index order. This preserves identical behavior for 2 shards and balances file counts and durations evenly across 3 shards.
3. **Budget, reporting & weight scripts**:
   - Update `.github/workflows/.ci-budget` for `ci.yml` expanded matrix legs from `24` to `25` (+1 shard leg).
   - Update `scripts/ci/weekly-report.py` (`SHARDS`) and `scripts/ci/refresh-unit-weights.py` to expect shards `1/3`, `2/3`, `3/3`.
4. **Affected-test sharding (`resolve-affected-shard.mjs` & `run-unit-test-lanes.sh`)**:
   - Already supports arbitrary `K/N` round-robin sharding, stripping `--shard` for selected files and cleanly skipping shards assigned 0 files when `M < 3`.

### Part B: `docs_only` Light Checkout in `lint_and_static`

1. **Fail-closed split checkout in `lint_and_static`**:
   - Keep the existing `Checkout` step unchanged for all non-`docs_only` profiles (`full`, `ci_meta_only`, `java_only`, `github_ci_only`) and all non-PR events (`push`, `merge_group`, `workflow_dispatch`):
     `needs.classify_pr.outputs.skip_ci != 'true' && !(github.event_name == 'pull_request' && needs.classify_pr.outputs.ci_profile == 'docs_only')`
   - Add a mutually exclusive `Checkout (docs-only sparse)` step gated strictly on:
     `needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' && needs.classify_pr.outputs.ci_profile == 'docs_only'`
   - Use `fetch-depth: 1`, `filter: 'blob:none'`, `sparse-checkout-cone-mode: false`, and an explicit allowlist covering every file read by active `docs_only` steps:
     - `/.github/actions/`, `/.github/scripts/`, `/.github/workflows/` (local actions, workflow size, CI budget, freshness, test-growth/size guards, trial-merge script)
     - `/docs/` and root documentation files (`/*.md`, `/*.txt`, `/*.rst`, `/README*`, `/CONTRIBUTING*`, `/CHANGELOG*`, `/LICENSE*`, `/SECURITY*`, `/CODE_OF_CONDUCT*`, `/SUPPORT*`, `/NOTICE*`)
     - `/scripts/lint*.js`, `/scripts/check-*.js`
     - Root lint/package configs & fallback workspace manifests (`/.editorconfig`, `/.gitattributes`, `/.gitignore`, `/.npmrc`, `/.pnpmfile.mjs`, `/.prettierignore`, `/.prettierrc*`, `/package.json`, `/pnpm-lock.yaml`, `/pnpm-workspace.yaml`, `/patches/`, `/packages/**/package.json`, `/integrations/**/package.json`) so even a fail-closed fallback to `corepack pnpm install` succeeds cleanly.
2. **Trial merge compatibility**:
   - `Verify checkout includes expected head commit` and `Merge latest base branch into checkout` (`merge-base-tip.sh`) remain active and unchanged; with `filter: 'blob:none'` + non-cone sparse checkout, `git merge-tree --write-tree` and `git reset --hard` materialize only the sparse-included paths while still detecting conflicts across the full repository tree.

## Constraints & Acceptance Criteria

- `node .github/scripts/check-ci-budget.mjs` and `.github/scripts/check-workflow-size.sh` pass.
- `run-unit-test-lanes.test.mjs` verifies 3-shard round-robin execution (`1/3`, `2/3`, `3/3`), including `M < 3` empty-shard skipping, and pins `UNIT_TEST_SHARD: '${{ matrix.shard }}/3'` and `-of-3-` cache keys.
- `merge-base-tip.test.mjs` verifies trial merge on a blobless non-cone sparse checkout.
- `ci-platform-lanes.test.js` pins `matrix.shard: [1, 2, 3]`, the fail-closed `Checkout` guard, and `Checkout (docs-only sparse)` patterns.
- `linux-unit-sequencer.test.js` verifies deterministic 3-shard duration balancing.

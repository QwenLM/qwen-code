# Cross-Workflow Redundant Build Deduplication

[English](2026-12-25-ci-workflow-build-dedup.md) | [简体中文](2026-12-25-ci-workflow-build-dedup.zh-CN.md)

Status: Implemented

## Problem Statement

An empirical CI audit across 119 recent PRs identified redundant TypeScript and bundle builds executing concurrently across sibling GitHub Actions workflows, multiplying runner-minutes and CPU/memory contention on the shared ECS pool:

1. **`.github/workflows/sdk-java.yml`**: On every full-tier run (maintainer approval via `managed-agent-gate.yml`, nightly schedule, manual dispatch, and `release-sdk-java.yml`), **10 concurrent job executions** independently ran `corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only` without `QWEN_SKIP_PREPARE=1`, triggering 10 separate full monorepo `prepare` builds (`npm run build && npm run bundle`):
   - `mysql-integration` × 4 (`unit-1`, `unit-2`, `integration`, `persistence`)
   - `hosted-harness-mysql` × 4 (`workspace`, `runtime-relay`, `workflow-extensions`, `public-workspace`)
   - `hosted-failover-e2e` × 1
   - `event-transport-multi-node` × 1
2. **`.github/workflows/web-shell-managed-host.yml`**: On `origin/main`, the workflow already excludes `**/*.md`, `**/*.test.*`, `**/*.spec.*`, `**/__tests__/**`, and `**/__snapshots__/**` from its path triggers, but on every PR touching `packages/web-shell/client/**` it still rebuilt `@qwen-code/qwen-code-core`, `@qwen-code/acp-bridge`, `@qwen-code/sdk-protocol`, and `@qwen-code/sdk` from scratch even when those four upstream workspaces were unchanged from `main` and already cached by `ci.yml`.
3. **`.github/workflows/harness-ci.yml`**: Triggered on any edit under `packages/serve/**` or `packages/settings/**`, including 1,343 unit test, spec, snapshot, and Markdown files that are never imported by `@qwen-code/qwen-code-next` and are already built, typechecked, and tested by `ci.yml`'s full profile.

## Goals and Non-Goals

### Goals

- Build workspace `dist/` outputs and `dist/cli.js` **once** per full-tier `sdk-java.yml` run instead of 10 times, while leaving the `fast` tier completely untouched.
- Reuse `ci.yml`'s existing read-only content-addressed build caches (`qwen-dist-v1-*` and `qwen-build-v4-*`) in both `sdk-java.yml`'s `build-cli-bundle` job and `web-shell-managed-host.yml` on non-push events, failing closed to clean local builds on any hash mismatch, missing sentinel, or unreadable cache.
- Exclude non-runtime test, snapshot, and Markdown paths under `packages/serve/**` and `packages/settings/**` from `harness-ci.yml` without relaxing coverage on `packages/qwen/**` or `packages/harness/**`.
- Preserve all workflow permissions, ECS runner-routing rules, pre-checkout hygiene, CI budgets, and existing meta-test contracts, updating only the one `.size-baseline` entry the size ratchet requires this PR to bump (see Risks).

### Non-Goals

- Modifying `.github/workflows/ci.yml`, `.github/workflows/managed-agent-gate.yml`, PR classification scripts, or `packages/web-shell/*` (owned by sibling CI optimization PRs).
- Changing `.github/workflows/.ci-budget`, or any `.github/workflows/.size-baseline` entry other than the single `sdk-java.yml` line the ratchet requires in the same PR.
- Writing to `ci.yml`'s build caches from `sdk-java.yml` or `web-shell-managed-host.yml` (both workflows perform read-only `actions/cache/restore` calls only).

## Design

### 1. Single Upstream `build-cli-bundle` Job in `sdk-java.yml`

- Add `build-cli-bundle` gated by `if: "${{ inputs.tier != 'fast' }}"` with the exact same ECS pool routing, `DISK_FLOOR_MIN_FREE_KB: '8388608'`, pre-checkout hygiene (`*sdk_java_restore_workspace`, `*sdk_java_clean_stale_qwen`, `Recreate runner Git metadata`), and `actions/checkout` ref pinning as the other full-tier jobs.
- `test` and `flyway-migrations` do not depend on `build-cli-bundle`, so `tier == 'fast'` runs identically with zero added jobs or latency.
- Inside `build-cli-bundle`:
  1. Run `corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only` with `QWEN_SKIP_PREPARE: '1'` and the existing 3-attempt transient-retry loop.
  2. Probe whether `.github/scripts/ci/build-cache-key.sh` and `scripts/ci-build-cache.mjs` exist on the checked-out ref (preserving compatibility with older immutable release tags checked out by `release-sdk-java.yml`). When present, restore `ci.yml`'s split (`qwen-dist-v1-*`) and tree (`qwen-build-v4-*`) caches read-only and run `node scripts/ci-build-cache.mjs build .qwen-build-cache`; otherwise run `npm run build && npm run bundle`.
  3. Verify `dist/cli.js` is non-empty, pack the built outputs into `${RUNNER_TEMP}/sdk-java-built-tree.tar.xz` (using `node scripts/ci-build-cache.mjs paths`, or a `git ls-files` fallback on older tags), and upload `sdk-java-built-tree` (`compression-level: 0`, `retention-days: 1`).
- Downstream consumers (`mysql-integration`, `hosted-harness-mysql`, `hosted-failover-e2e`, `event-transport-multi-node`) all declare `needs: ['build-cli-bundle']` and download + unpack `sdk-java-built-tree` (verifying `test -s dist/cli.js`):
  - `mysql-integration`, `hosted-harness-mysql`, and `hosted-failover-e2e` keep `corepack pnpm install` for runtime `tsx`/`vitest` usage, now with `QWEN_SKIP_PREPARE: '1'` (~30s instead of ~5m).
  - `event-transport-multi-node` only spawns `node dist/cli.js` and Node-builtin scripts (`choose-rocketmq-ports.mjs`, `check-failsafe-reports.js`), so it drops `pnpm install` completely.
  - Because `sdk-java-built-tree` archives the full workspace `dist/` tree (`dist/`, `packages/core/dist`, `packages/serve/dist`, `packages/cli/dist`, `packages/channels/email/dist`, etc.), every cross-workspace consumer (`run-managed-pr-watch-e2e.mjs`, `run-managed-local-smoke.mjs`, `hosted-channel-fault-driver.ts`, `HostedDeliverableEndToEndTest`, and `tool-v3-interop-server.mjs`) receives the exact outputs it expects.
- Permissions remain unchanged at `permissions: { contents: 'read' }`.

### 2. Fail-Closed Upstream Build Cache Reuse in `web-shell-managed-host.yml`

- Audit confirmed that `web-shell-managed-host.yml` on `origin/main` already excludes `**/*.md`, `**/*.test.*`, `**/*.spec.*`, `**/__tests__/**`, and `**/__snapshots__/**`.
- On `github.event_name != 'push'`, add read-only cache restoration steps before the four upstream `Build ...` steps:
  1. Run `.github/scripts/ci/build-cache-key.sh` (without `BASE_SHA` fetch overhead) to compute `parts`, `key`, and `fallback`.
  2. Restore `packages/core/dist` from `qwen-dist-v1-${{ runner.os }}-core-<hash>` and `.qwen-build-cache` from `qwen-build-v4-*`.
  3. Run `.github/scripts/ci/restore-workspace-dists.mjs .qwen-build-cache`, which uses `hashWorkspaces()` from `scripts/ci-build-cache.mjs` to recompute exact transitive SHA-256 hashes, verifies archive entry path safety, extracts only exact-hash-matching workspace `dist/` directories (`acp-bridge`, `sdk-protocol`, `sdk-typescript`, plus auxiliary `acp-protocol` and `network-policy`), checks non-empty sentinel outputs (`index.js` / `index.d.ts` / `daemon/index.js` / `index.mjs`), and writes `core_hit`, `acp_bridge_hit`, `sdk_protocol_hit`, and `sdk_hit` to `GITHUB_OUTPUT`.
  4. Gate each of the four existing upstream `Build ...` steps on `steps.cached_dists.outputs.<key> != 'true'`, preserving every existing step name, command, build order, and bundle verification step (keeping `scripts/tests/web-shell-managed-host-workflow.test.js` green without modification).
- On `push: main`, cache restore steps are skipped so all outputs are `''` (`!= 'true'`), guaranteeing a clean post-merge build from scratch.
- On any hash mismatch, missing sentinel, path-traversal entry, or corrupt archive, `restore-workspace-dists.mjs` logs a warning, removes any partial directory, and emits `false` so the normal `pnpm --filter ... build` step runs cleanly.

### 3. Scoped Test and Markdown Path Exclusions in `harness-ci.yml`

- Add ordered path negations strictly scoped to `packages/serve/**` and `packages/settings/**`:
  - `!packages/serve/**/*.md`, `!packages/serve/**/*.test.*`, `!packages/serve/**/*.spec.*`, `!packages/serve/**/__tests__/**`, `!packages/serve/**/__snapshots__/**`
  - `!packages/settings/**/*.md`, `!packages/settings/**/*.test.*`, `!packages/settings/**/*.spec.*`, `!packages/settings/**/__tests__/**`, `!packages/settings/**/__snapshots__/**`
- Static grep confirmed zero non-test imports of test/spec/snapshot files and zero non-test `.md` reads inside `packages/serve/` and `packages/settings/`.
- `packages/qwen/**` and `packages/harness/**` are intentionally **not** negated because `ci.yml` skips `harness_only` PRs (making `harness-ci.yml` their sole test/typecheck gate) and `packages/harness/core/src/skills/builtin/*/SKILL.md` are runtime bundled assets.

## Risks and Mitigations

| Risk                                                                              | Mitigation                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Older release tag in `release-sdk-java.yml` predates `scripts/ci-build-cache.mjs` | `build-cli-bundle` checks for script existence and falls back to `npm run build && npm run bundle` plus a `git ls-files` archive list.                                                                                                                                                                      |
| Stale or corrupt cache in `web-shell-managed-host.yml` skips a needed rebuild     | `restore-workspace-dists.mjs` validates exact transitive `hashWorkspaces()` SHA-256 digests, checks archive path safety, verifies non-empty sentinel outputs, and fails closed to `false` on any anomaly.                                                                                                   |
| `hosted-failover-e2e` blocked by a failing `hosted-harness-mysql`                 | `hosted-failover-e2e` depends only on `build-cli-bundle`, never on `hosted-harness-mysql` (pinned by `scripts/tests/hosted-process-ci.test.js`).                                                                                                                                                            |
| Workflow size ratchet or PR CI budget regressions                                 | `sdk-java.yml` ends up 6,833 B over its recorded baseline, past the ratchet's +4,096 B allowance, so this PR re-records that one `.size-baseline` entry (177,512 → 184,345); `harness-ci.yml` (+969 B) and `web-shell-managed-host.yml` (+3,534 B) stay within the allowance and `.ci-budget` is untouched. |

## Validation Plan and Acceptance Criteria

- Pure-Node unit and workflow contract tests pass:
  - `node --test .github/scripts/ci/restore-workspace-dists.test.mjs`
  - `node --test .github/scripts/check-reusable-workflow-permissions.test.mjs`
  - `node --test .github/scripts/ci-runner-routing.test.mjs`
  - `node --test .github/scripts/ci-runner-routing.harness-pnpm-smoke.test.mjs`
  - `node --test .github/scripts/harness-skip-parity.test.mjs`
  - `node --test .github/scripts/check-ci-budget.test.mjs`
- Workflow static linters and guards pass:
  - `bash .github/scripts/check-workflow-size.sh`
  - `node .github/scripts/check-ci-budget.mjs`
  - `node .github/scripts/check-test-file-size.mjs --base origin/main --head HEAD`
  - `actionlint`, `yamllint`, and `node --check` on all edited workflow/script/test files
- Updated Vitest workflow meta-tests (`sdk-java-workflow.test.js`, `hosted-process-ci.test.js`, `qwen-runner-checkout-workflow.test.js`) stay aligned and syntax-checked, and `web-shell-managed-host-workflow.test.js` remains untouched and compatible.

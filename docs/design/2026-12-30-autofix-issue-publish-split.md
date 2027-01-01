# Autofix Issue-Lane Credential Isolation (Batch 3 — Slice 5b-1)

[English](2026-12-30-autofix-issue-publish-split.md) | [简体中文](2026-12-30-autofix-issue-publish-split.zh-CN.md)

Status: Implemented (Batch 3 Slice 5b-1; follows #22033 and #22239; tracks #20563 and #19346)
Date: 2026-12-30

## Background

After Batch 3 Slice 5a (#22033) and the repair clean-child hardening (#22239), `.github/workflows/qwen-autofix.yml` routed all four agent steps through the host-side `docker-bridge` OpenAI proxy and removed `CI_DEV_BOT_PAT` from the agent steps themselves. However, the issue lane (`issue-autofix`) still ran untrusted LLM assessment (`Assess candidates`), agent development (`Develop fix`), and host-side PR-code verification (`Verification gate`) inside the **same job** as PAT-bearing GitHub write steps (`Check bot credentials`, `Read decision`, `Claim issue`, `Publish PR`, and `Withdraw claim on failure`).

In addition, `.github/workflows/qwen-autofix.yml` sat within 1 KB of the repository's 470 KB workflow-size gate (GitHub refuses to start workflow runs above 500 KB), so adding four inline jobs to `qwen-autofix.yml` would exceed the hard ceiling.

## Goals and Scope

### In Scope

- Extract the issue-autofix lane into a dedicated reusable workflow, `.github/workflows/qwen-autofix-issue.yml`, called by `qwen-autofix.yml`'s `issue-autofix` job with explicit least-privilege secrets (`CI_DEV_BOT_PAT`, `AUTOFIX_OPENAI_API_KEY`, `AUTOFIX_OPENAI_BASE_URL`, `OPENAI_BASE_URL`).
- Preserve the outer `issue-autofix` `needs`, `if`, and `concurrency` group (`qwen-autofix-issue-*`) on the caller job so the entire `scan -> assess -> claim -> develop -> publish` lifecycle stays serialized as a single atomic unit while reclaiming ~55 KB from `qwen-autofix.yml`.
- Split the issue lane into five jobs with strict trust boundaries:
  - **`scan`** (GitHub-hosted `ubuntu-latest`, zero repo checkout/code execution): fails fast on `CI_DEV_BOT_PAT` actor validation, runs read-only `Find candidate issues` with `secrets.GITHUB_TOKEN`, runs `Fast-track decision` for explicit dispatch / `issues` events, and uploads `autofix-issue-scan`.
  - **`assess`** (`ecs-autofix` with hosted fallback, `permissions: contents: read`, **zero `CI_DEV_BOT_PAT`**): runs only when candidates exist and are not fast-tracked; stages and SHA-256-verifies the `docker-bridge` OpenAI proxy, runs `Assess candidates`, and uploads `autofix-issue-decision`.
  - **`claim`** (GitHub-hosted `ubuntu-latest`, zero repo checkout/code execution, `CI_DEV_BOT_PAT`): validates `candidates.json` and `decision.json` as regular non-symlink JSON files, revalidates live issue state/labels, applies `autofix/skip` to permanently skipped candidates, and atomically claims `go_issue` (`autofix/in-progress`, removing `autofix/approved`, posting claim comment).
  - **`develop`** (`ecs-autofix` with hosted fallback, `permissions: contents: read`, **zero `CI_DEV_BOT_PAT`**): runs `Develop fix` behind the staged `docker-bridge` proxy and `Verification gate`, then exports a verified git bundle (`autofix.bundle`) anchored to the pre-agent staged `base_sha`, emits `base_sha` / `head_sha` / `bundle_sha256` / `has_bundle`, and uploads `autofix-issue-artifacts`.
  - **`publish`** (GitHub-hosted `ubuntu-latest`, `if: always() && needs.claim.outputs.claimed == 'true' && inputs.dry_run != 'true'`, zero repo checkout/code execution, `CI_DEV_BOT_PAT`): downloads `autofix-issue-artifacts` with `continue-on-error: true` so claim withdrawal always runs even if `develop` is killed before upload; on verified success validates issue/branch/SHA formats, regular non-symlink artifacts, bundle SHA-256 digest, `git bundle verify`, `ACTUAL_HEAD == EXPECTED_HEAD_SHA`, and descendant check inside a fresh `git init --bare` temp repo before pushing `--no-verify` via a one-shot credential helper and opening the PR + E2E comment; on any failure, cancellation, missing bundle, or publish error runs `Withdraw claim on failure`.
- Keep existing `CI_DEV_BOT_PAT` bot authentication (GitHub Apps are unavailable in this deployment; credential isolation relies on strict job/runner separation rather than App minting).
- Add structural and executable real-git fail-closed tests in `scripts/tests/qwen-autofix-token-isolation.test.js` and update the workflow contract suites and `.github/workflows/.size-baseline`.

### Out of Scope

- Splitting `review-address` (`prepare -> address -> publish`, removing the PAT-bearing background heartbeat, and encapsulating per-PR matrix legs in a reusable workflow): tracked as Batch 3 Slice 5b-2 under #20563.
- Disposable host-level runner isolation for `Verification gate`: tracked in Batch 2 (#20562 / #16514 / #17311).

## Design Decisions and Rationale

1. **Reusable workflow caller preserves atomic concurrency**: Placing `scan -> assess -> claim -> develop -> publish` inside `.github/workflows/qwen-autofix-issue.yml` called by `qwen-autofix.yml`'s `issue-autofix` job keeps the existing `qwen-autofix-issue-*` concurrency group covering the entire lifecycle. A newer scheduled run cannot interleave between `assess` and `claim`, and `publish` / claim withdrawal cannot be evicted from a shared concurrency queue.
2. **Hosted zero-checkout trust boundary for PAT jobs**: Running `scan`, `claim`, and `publish` on fresh `ubuntu-latest` VMs without `actions/checkout` eliminates shared self-hosted runner residue (planted `~/.gitconfig`, `~/.config/gh`, or `/tmp` watchers) while keeping each trusted job fast (~10–20s). Every `GH_CONFIG_DIR` mint is guarded and cleaned up on `EXIT`.
3. **Pre-agent staged `base_sha` + digest-bound `git bundle`**: `develop` records `base_sha` from `git rev-parse HEAD` in `stage` before any agent code runs, exports `BASE_SHA..refs/heads/autofix/issue-<N>` to `autofix.bundle`, and passes `base_sha`, `head_sha`, and `bundle_sha256` through job outputs. `publish` verifies the SHA-256 digest and `git bundle verify` inside a clean bare repo, checks ancestry and exact head match, and pushes via a transient `-c credential.helper` without exposing the PAT in argv or git config.
4. **Fail-safe claim withdrawal**: `publish` runs with `if: always()` whenever `claim` claimed an issue (and `dry_run != 'true'`), with `continue-on-error: true` on artifact download, guaranteeing `autofix/in-progress` is removed and the claim comment deleted even when `develop` crashes, times out, or is cancelled before uploading artifacts.

## Constraints and Residual Risks

- `develop` still produces `autofix.bundle`, `pr-title.txt`, `pr-body.md`, and `e2e-report.md`; compromising `develop` could influence proposed PR content on `autofix/issue-<N>`, which still goes through human/CI PR review on `main`, while `develop` has zero access to `CI_DEV_BOT_PAT` and cannot push directly, label issues, or modify other branches.
- `review-address` still holds `CI_DEV_BOT_PAT` in the same job until Batch 3 Slice 5b-2 lands.

## Verification and Acceptance Criteria

- `scripts/tests/qwen-autofix-token-isolation.test.js` confirms zero `CI_DEV_BOT_PAT` across the full `assess` and `develop` jobs, hosted zero-checkout isolation for `scan`/`claim`/`publish`, and real-git fail-closed bundle verification (happy path, tampered digest, mismatched head SHA, symlinked artifact).
- All affected autofix and workflow guard suites pass (`qwen-autofix-workflow`, `qwen-autofix-runner-workflow`, `qwen-autofix-routing-probes-workflow`, `qwen-autofix-guardrails-workflow`, `qwen-autofix-verification-contracts-workflow`, `qwen-runner-checkout-workflow`, `workflow-size`).
- `actionlint`, `.github/scripts/check-workflow-size.sh`, `.github/scripts/check-ci-budget.mjs`, and `.github/scripts/check-reusable-workflow-permissions.test.mjs` pass cleanly.

# CI/CD Credential Isolation — Batch 0 Event Contract & Single-Writer Ownership

[English](2026-12-14-ci-credential-isolation-event-contract.md) | [简体中文](2026-12-14-ci-credential-isolation-event-contract.zh-CN.md)

Status: Implemented (Batch 0 of #19346; tracks #20561)
Date: 2026-12-14

## Problem statement

Several static, build, typecheck, and unit-test jobs in release workflows still inherited `OPENAI_API_KEY`, `OPENAI_BASE_URL`, and `OPENAI_MODEL` through shared YAML anchors or legacy test step templates even though those jobs never call an upstream model API. At the same time, GitHub write capabilities (issue creation, PR creation, and review publication) were spread across workflows without a frozen single-writer ownership contract that downstream batches (Batch 2, Batch 3, and Batch 4) can enforce.

## Goals and scope boundaries

### In scope (Batch 0)

- Remove unused upstream model credentials (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`) from static, build, typecheck, unit-test, and script-test jobs in `.github/workflows/release.yml` and `.github/workflows/release-vscode-companion.yml`.
- Freeze the single-writer ownership and untrusted-execution vs. trusted-publisher event contract for issue creation, PR creation, and review publication across GitHub Actions workflows.
- Add workflow regression tests that fail closed if model credentials are re-added to those non-integration jobs.

### Out of scope (tracked in sibling batches / issues)

- SDK release credential-free integration tests (`.github/workflows/release-sdk.yml`, `.github/workflows/release-sdk-python.yml`): tracked in PR #18909.
- `tui-parity.yml` `noflicker`: `QWEN_API_KEY` is actively used on same-repo PRs (with an offline fallback when absent on forks).
- Batch 2 (verify & fork execution boundary, disposable runners): tracked in #16514, #17311, and #20562.
- Batch 3 (bot workflow untrusted/publisher splits and loopback model proxy adoption across `repo-hygiene.yml`, `qwen-autofix.yml`, `qwen-issue-followup-bot.yml`, `qwen-ci-flaky-rerun.yml`, and `resolve-pr`): tracked in #20563.
- Batch 4 (production release build vs. signing/publication separation and preview/prod IAM isolation): tracked in #20564.

## Design decisions and single-writer event contract

### 1. Secret-free static, build, and unit-test jobs

Jobs that only execute lint, build, typecheck, unit tests, or script meta-tests MUST NOT receive upstream model keys (`OPENAI_API_KEY`, `AUTOFIX_OPENAI_API_KEY`, `REVIEW_OPENAI_API_KEY`) or long-lived GitHub write PATs (`CI_BOT_PAT`, `CI_DEV_BOT_PAT`, `CI_REVIEW_BOT_PAT`).

In `.github/workflows/release.yml`:

- `quality_static`, `quality_build`, `quality_typecheck`, `workspace_tests`, and `quality_scripts` run without `&release_test_env`.
- `&release_test_env` is anchored directly on `integration_none` and reused only by `integration_docker`.

In `.github/workflows/release-vscode-companion.yml`:

- `prepare` (`Run Tests`, running `npm run test:ci` inside `packages/vscode-ide-companion`) runs without `OPENAI_API_KEY`, `OPENAI_BASE_URL`, or `OPENAI_MODEL`.

### 2. Single-writer ownership table

Every GitHub write surface listed below has one designated publisher responsibility; Batch 0 freezes only the surfaces named in this table. Untrusted execution jobs (any job that executes PR code, runs dependency lifecycle scripts, or runs an LLM agent over repository/external text) MUST NOT hold write PATs, and MUST NOT hold raw upstream model keys except the live-model integration jobs §1 requires to keep them (`integration_none`, `integration_docker`); they emit structured artifacts that a dedicated trusted publisher job validates before writing.

| Write surface                                     | Authoritative writer job(s)                                                                                                                                                                        | Execution / producer job(s)                                                                          | Artifact / handoff boundary                                           | Target credential boundary                                                                                                                                                                   |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PR review comments & verdicts                     | `qwen-code-pr-review.yml` (`publish-review`, `fallback-comment`)                                                                                                                                   | `review-pr` (fork lane behind loopback proxy + unprivileged UID)                                     | Signed/structured review payload artifact; `COMMENT`-only on forks    | Write token only in publisher job; read-only job token + loopback proxy in execution                                                                                                         |
| PR triage, verify & tmux reports                  | `qwen-triage.yml` (`publish-triage`, `publish-verify`, `publish-tmux`), `qwen-triage-finalize.yml`                                                                                                 | `triage`, `verify`, `tmux-testing`                                                                   | Draft markdown & verdict artifacts                                    | Execution clears `GH_TOKEN`/`GITHUB_TOKEN` and uses loopback proxy; Batch 2 removes remaining pre-step PAT reads inside `verify`/`tmux-testing`                                              |
| Visual / A-B benchmark PR comments                | `serve-ab-publish.yml`, `web-shell-visuals-publish.yml`                                                                                                                                            | `serve-ab.yml`, `web-shell-visuals.yml`                                                              | `workflow_run` artifact bundle                                        | Read-only `GITHUB_TOKEN` in producer; write token only in `workflow_run` publisher                                                                                                           |
| Main CI failure issues & PR failure reports       | `main-ci-failure-issue.yml` (`file_issue`, `report_pr`), `main-ci-failure-resolve.yml` (`resolve`)                                                                                                 | `ci.yml` (`workflow_run` completion)                                                                 | Workflow run metadata & logs                                          | Dedicated issue & PR-report writer; no execution of PR code                                                                                                                                  |
| Release failure issues & reconciliation           | `release.yml` (`notify_failure`, `reconcile_failure`) and fan-out `report-failure` / `reconcile-failure`                                                                                           | Release build/publish jobs                                                                           | `needs.<job>.result` & `RELEASE_VERSION` outputs                      | Scoped job `GITHUB_TOKEN` (`issues: write`); never leaks into build jobs                                                                                                                     |
| Automated bot PR creation & branch push           | Dedicated publisher jobs in `repo-hygiene.yml` (Batch 3), `qwen-autofix.yml` (Batch 3), `qwen-code-pr-review.yml` (`publish-resolution`)                                                           | Sandboxed agent & verification jobs (`scan`, `fix`, `issue-autofix`, `review-address`, `resolve-pr`) | Verified git bundle / patch + structured title/body/findings artifact | Zero `CI_DEV_BOT_PAT` / `CI_BOT_PAT` in agent jobs; model traffic routed through host-side `review-openai-proxy.cjs`; publisher validates branch pattern and SHA without executing repo code |
| Automated bot issue creation & follow-up comments | Dedicated publisher jobs in `repo-hygiene.yml`, `qwen-issue-followup-bot.yml`, `qwen-ci-flaky-rerun.yml` (`act`)                                                                                   | Read-only / sandboxed classification jobs                                                            | Validated JSON / markdown decision artifact                           | Write PAT / scoped GitHub App token restricted strictly to publisher job                                                                                                                     |
| Production release tags, packages & release PRs   | Release publisher jobs (`release.yml` `publish`, `finalize-release.yml`, `desktop-release.yml`, `live-host-release.yml`, `release-vscode-companion.yml` `publish`, `release-chrome-extension.yml`) | Build & verification jobs                                                                            | Verified release artifacts + candidate SHA binding                    | Batch 4 separates build from signing/publication and isolates preview vs. production secrets/IAM                                                                                             |

### 3. Publisher validation invariants

Any trusted publisher job adopting this contract must enforce:

1. **No untrusted code execution**: Publisher jobs must not run `pnpm install`, `npm run build`, repository git hooks (`--no-verify` + `GIT_CONFIG_GLOBAL=/dev/null` + `GIT_CONFIG_SYSTEM=/dev/null`), or agent-authored scripts.
2. **Fail-closed structured input validation**: Branch names, issue/PR numbers, commit SHAs, and artifact schemas are validated strictly before any write API call.
3. **Minimum-scoped tokens**: Read-only queries (`gh pr list`, `gh issue view`, `gh pr view`) use `secrets.GITHUB_TOKEN` with `read` permissions rather than write PATs.

## Constraints and risks

- **Risk**: A unit test in `release.yml` (`workspace_tests` or `quality_scripts`) or `release-vscode-companion.yml` might unexpectedly depend on `OPENAI_API_KEY` at runtime.
  - **Mitigation**: Static inspection confirmed `packages/vscode-ide-companion` tests only assert hardcoded fixture strings (`sk-old`, `sk-openai`, `manual-key`), and `release.yml`'s `quality_static` / `quality_build` / `quality_typecheck` / `workspace_tests` / `quality_scripts` run non-live checks; live integration jobs (`integration_none`, `integration_docker`) retain `&release_test_env`.
- **Constraint**: Existing workflow meta-tests in `scripts/tests/release-workflow.test.js` and `scripts/tests/release-fanout-workflows.test.js` must remain green. The model-key half of §1's boundary is pinned by `scripts/tests/release-workflow.batch0-credentials.test.js` (every `release.yml` job plus workflow-level `env`) and by the `release-vscode-companion credential scoping (Batch 0)` block in `scripts/tests/release-fanout-workflows.test.js`; both scan `OPENAI_API_KEY`, `OPENAI_BASE_URL`, and `OPENAI_MODEL` only. §1's write-PAT prohibition is a Batch 0 inspection result rather than a tested one (`publish` is the only `release.yml` job holding `CI_BOT_PAT`, and the five quality jobs hold no secret at all). Pinning it fail-closed needs a publisher allowlist instead of the current job enumeration, which belongs to Batch 3 / Batch 4.

## Validation plan and acceptance criteria

- Run `npx vitest run scripts/tests/release-workflow.batch0-credentials.test.js scripts/tests/release-fanout-workflows.test.js scripts/tests/release-workflow.test.js`.
- Verify every job in `.github/workflows/release.yml` other than `integration_none` and `integration_docker` is free of `OPENAI_API_KEY`, `OPENAI_BASE_URL`, and `OPENAI_MODEL`, and that those two jobs still define all three.
- Verify no job in `.github/workflows/release-vscode-companion.yml` references `OPENAI_API_KEY`, `OPENAI_BASE_URL`, or `OPENAI_MODEL`.
- Verify both English and Chinese design documents exist with reciprocal links and aligned sections.

## Follow-up work

- Batch 2 (#20562): Remove pre-step `CI_BOT_PAT` reads from untrusted `verify`/`tmux-testing` jobs and complete disposable runner isolation (#16514, #17311).
- Batch 3 (#20563): Migrate `repo-hygiene.yml`, `qwen-autofix.yml`, `qwen-issue-followup-bot.yml`, `qwen-ci-flaky-rerun.yml`, and `resolve-pr` to the untrusted-execution + trusted-publisher split with `review-openai-proxy.cjs`.
- Batch 4 (#20564): Separate production release build jobs from signing/publishing jobs and replace long-lived release PATs with minimum-scoped GitHub Apps and isolated IAM roles.

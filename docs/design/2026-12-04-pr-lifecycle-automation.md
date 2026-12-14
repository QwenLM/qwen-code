# Route PR lifecycle automation through Qwen Triage

[English](2026-12-04-pr-lifecycle-automation.md) | [简体中文](2026-12-04-pr-lifecycle-automation.zh-CN.md)

## Problem

The repository's Actions event policy permits `pull_request_target` for Qwen Triage. The seven other workflows subscribed to that event fail before any job starts. The Approval gate can still re-evaluate reviews and handle dispatches, but it no longer reacts automatically to a new PR head. [Issue #19131](https://github.com/QwenLM/qwen-code/issues/19131)

## Design

Qwen Triage receives the GitHub PR event on the default branch and calls reusable workflows from the same commit. GitHub passes the original event context to each called workflow, including the PR number, head SHA, sender, and push SHAs. The entry point routes only the PR actions needed by each workflow.

| PR actions                                                                 | Workflows                                    |
| -------------------------------------------------------------------------- | -------------------------------------------- |
| Open, synchronize, reopen, ready for review                                | Approval gate and owner assignment           |
| Open, edit, reopen, synchronize                                            | Self-report label                            |
| Synchronize                                                                | Force-push reminder                          |
| Open, synchronize, reopen, ready for review, request the review bot, close | Automated review and review cancellation     |
| Close                                                                      | Verify cancellation and legacy asset cleanup |

The approval check runs independently of triage and deep verification. Its job-level concurrency group serializes updates from lifecycle, review, and manual events for the same PR. The existing implementation reads the live head and review state before posting the required `Approval gate` status. The review call keeps a separate per-PR queue. Bot review requests have their own group, and closing a PR cancels its lifecycle review. AutoFix probes the called review jobs in Qwen Triage as well as the standalone review checks.

## Trust boundary

The event policy and main branch ruleset stay in effect. Privileged jobs keep their token permissions, with only the named secrets needed for the lifecycle call. The approval gate and its review signal now run on the maintainer-provided ECS pool behind the `MAINTAINER_ECS_RUNNER_DISABLED` kill-switch (falling back to hosted). The credential-bearing gate adopts the same workspace/git reset and pinned `gh` configuration as the other pool-hosted credential-bearing jobs; the signal stays a permissions-less echo step with no checkout, so it needs no such hardening. The router passes GitHub's event context directly. It accepts no artifacts or dispatch payloads from PR workflows. Approval evaluation checks out the default branch. Review keeps its existing fork precheck, runner routing, and publishing gates. Cleanup uses the original close event and the verify sweep excludes its own run.

### Triage authorization

Automatic triage accepts same-repository PRs or a positive fork precheck on `opened` / `ready_for_review`. For `synchronize` / `reopened`, the fork precheck runs only as a candidate gate for non-draft author-owned personal `User` forks whose author holds an `OWNER`/`MEMBER`/`COLLABORATOR` association (and when `QWEN_VERIFY_ON_PUSH_DISABLED != 'true'`), and `authorize` admits those fork events only when `precheck-pr` reports API-verified `verified_write_permission == 'true'`. External fork pushes skip both `precheck-pr` and `authorize`. Automatic verify accepts same-repository PRs and write-access maintainers' author-owned personal `User` forks (requiring write permission on both PR author and event sender, snapping `verify_head_oid` at authorize time, re-checking live fork ownership at execution time, and downgrading to `external` controls if the fork head moved while queued).

A `/triage` comment uses the commenter's permission. The `/tmux` comment and `tmux_pr` dispatch use the PR author's permission because the job executes that author's code. A `/verify` comment checks both the commenter who requests compute and the author whose code will run. Plain issue triage and dispatch with only a triage number do not use the agent authorization job.

The authorization job reads event metadata and uses GitHub APIs with a pinned host and a private CLI configuration directory. It runs no agent or repository code. It uses ECS for same-repository PRs, forks whose authors were verified to have write access by the precheck, and comment or dispatch events. Other forks use GitHub-hosted runners. Authorization runs before its own permission result exists. The downstream triage, tmux, and verify jobs use that result to choose their controls.

### Run operations

Lifecycle jobs now share the Qwen Triage run. Cancelling or rerunning that entire run affects its other jobs. The PR-close sweep still cancels entire runs that have an unfinished verify job for the closed PR. Publishers use their own artifact names and job outputs. Shared run IDs mean those names are in the same run-level artifact namespace.

## Acceptance

- An in-repository PR and a fork PR each get an `Approval gate` status on the current head after open or synchronize. A qualifying current-head approval passes the check, and a new head starts pending until approved.
- Manual gate dispatch, review-triggered evaluation, and merge queue handling continue to work.
- A PR edit refreshes the self-report label. A push evaluates the force-push reminder. The review request and close routes retain their action filters. Closing a PR cancels its outstanding review and runs with unfinished verification and cleans up its legacy asset refs. Runs for other PRs stay active.
- Hosted acceptance requires the migrated workflow definitions on the default branch. The pre-merge CI run can check the workflow contract and cannot demonstrate that the repository's event policy routes the new definitions.

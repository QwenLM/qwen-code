# Route PR lifecycle automation through Qwen Triage

[English](2026-12-04-pr-lifecycle-automation.md) | [简体中文](2026-12-04-pr-lifecycle-automation.zh-CN.md)

## Problem

The repository's Actions event policy permits `pull_request_target` for Qwen Triage. The seven other workflows subscribed to that event fail before any job starts. The Approval gate can still re-evaluate reviews and handle dispatches, but it no longer reacts automatically to a new PR head. [Issue #19131](https://github.com/QwenLM/qwen-code/issues/19131)

## Design

Qwen Triage receives the GitHub PR event on the default branch and calls reusable workflows from the same commit. GitHub passes the original event context to each called workflow, including the PR number, head SHA, sender, and push SHAs. The entry point routes only the PR actions needed by each workflow.

| PR actions | Workflows |
| --- | --- |
| Open, synchronize, reopen, ready for review | Approval gate and owner assignment |
| Open, edit, reopen, synchronize | Self-report label |
| Synchronize | Force-push reminder |
| Open, synchronize, reopen, ready for review, request the review bot, close | Automated review and review cancellation |
| Close | Verify cancellation and legacy asset cleanup |

The approval check runs independently of triage and deep verification. Its job-level concurrency group serializes updates from lifecycle, review, and manual events for the same PR. The existing implementation reads the live head and review state before posting the required `Approval gate` status. The review call keeps a separate per-PR queue. Bot review requests have their own group, and closing a PR cancels its lifecycle review. AutoFix probes the called review jobs in Qwen Triage as well as the standalone review checks.

## Trust boundary

The event policy and main branch ruleset stay in effect. Privileged jobs get the same runner and token permissions as before, with only the named secrets needed for the lifecycle call. The router passes GitHub's event context directly. It accepts no artifacts or dispatch payloads from PR workflows. Approval evaluation checks out the default branch. Review keeps its existing fork precheck, runner routing, and publishing gates. Cleanup uses the original close event and the verify sweep excludes its own run.

## Acceptance

- An in-repository PR and a fork PR each get an `Approval gate` status on the current head after open or synchronize. A qualifying current-head approval passes the check, and a new head starts pending until approved.
- Manual gate dispatch, review-triggered evaluation, and merge queue handling continue to work.
- A PR edit refreshes the self-report label. A push evaluates the force-push reminder. The review request and close routes retain their action filters. Closing a PR cancels only its outstanding review and verification and cleans up its legacy asset refs.
- Hosted acceptance requires the migrated workflow definitions on the default branch. The pre-merge CI run can check the workflow contract and cannot demonstrate that the repository's event policy routes the new definitions.

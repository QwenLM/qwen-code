# PR Watches management in Web Shell

[English](pr-watches-management.md) | [简体中文](pr-watches-management.zh-CN.md)

## Problem and scope

Expanded cards make it hard to scan a long list. Starting all open PRs can affect PRs outside the current filter, and users cannot tell when the list last synced. This design describes the Web Shell implementation, not verified results. It changes neither daemon scheduling nor GitHub polling or merge criteria.

## Design

- **Scan first.** Combine `watch`, `link-only` and `catalog-only` rows in one compact list. Show the PR and status by default; expand individual rows for details and available actions. A live watch owned outside Web Shell has no stop action here.
- **Prioritize attention.** Sort by approved but blocked, needs a person, abnormal watch, known PR problem, executing, waiting, then healthy. Merged, closed or ended items always rank last. Preserve input order within a rank. This is display order, not queue order.
- **Start only selected PRs.** Select all applies only to visible, eligible PRs. Recheck that intersection on submission; an empty selection never means all. Exclude active, queued or pending starts, unavailable workspaces, unreadable PRs and ambiguous matches across independent clones. Identify PRs by host, repository and number. Show progress and failures; retry only failures still visible and eligible. Keep the page open and retain the legacy session fallback when direct start returns `404`.
- **Show list freshness.** Manual refresh joins an in-flight watch list request for the same workspace set. Keep previous lists for failed workspaces, update successful ones and advance `lastSyncedAt` only on complete success. On a list error, show retry and revoke batch selection so retained data cannot authorize a new batch. The timestamp does not indicate a fresh GitHub check.

## Validation and acceptance

Use unit tests for ranking ties, same-number PRs across repositories, workspace readiness, duplicate submissions and partial refresh failures. In Playwright, check compact rows at 1440×900 and 390×844 without horizontal scrolling, and verify owner-only stop controls. Select two PRs, filter to one and assert only that session receives a start. Repeat with one failed start and confirm retry skips the success. A `503` on refresh must keep rows visible until recovery without starting a watch.

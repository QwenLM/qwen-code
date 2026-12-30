# Inbox GitHub PR contracts

[English](inbox-pr-contracts.md) | [简体中文](inbox-pr-contracts.zh-CN.md)

## Scope

Existing PR attention rows describe sessions, not deliveries. Add operator-only `serve.eventInbox.githubPrTasks` independently of Inbox model settings. Tasks and both actions (`review`, `verify-pr`) default off. Declare optional model service IDs, repository-to-workspace mappings, concurrency 1–16 (default 1) and only `latest-head-wins`. No ingestion, scheduling or execution.

## Snapshot and verification

`pr_push`, `pr_closed` and `pr_reopened` require a delivery ID, repository, PR number, head SHA, matching workspace and action, but no worker session. Derive `host/owner/repo#number:action` so delivery and head changes preserve identity. Reject misplaced payloads. Verify settings bounds and generated schema, then round-trip snapshots with visibility, published numbers and history intact. Existing attention and agent event rules must not change.

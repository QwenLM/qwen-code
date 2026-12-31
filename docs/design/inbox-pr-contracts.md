# Inbox GitHub PR contracts

[English](inbox-pr-contracts.md) | [简体中文](inbox-pr-contracts.zh-CN.md)

## Scope

Existing PR attention rows describe sessions, not deliveries. Add operator-only `serve.eventInbox.githubPrTasks` independently of Inbox model settings. Tasks and both actions (`review`, `verify-pr`) default off. Declare optional model service IDs, repository-to-workspace mappings, concurrency 1–16 (default 1) and only `latest-head-wins`. No ingestion, scheduling or execution.

## Snapshot and verification

`pr_push`, `pr_closed` and `pr_reopened` require a delivery ID, repository, PR number, head SHA, matching workspace and action, but no worker session. Normalize repository spelling by lowercasing and removing the URL scheme, leading `www.` prefixes, trailing slashes and trailing `.git` suffixes. Event payloads and repository mapping keys share the canonical `host/owner/repo` format. Each part uses lowercase ASCII letters, digits, dots, underscores or hyphens. Derive `host/owner/repo#number:action` so delivery, head changes and repeated snapshot restores preserve identity.

Reject misplaced payloads and worker-session PR rows. Keep these operator task events out of Inbox Agent triage candidates. The settings schema and startup diagnostics flag invalid repository mapping keys. Verify settings bounds and generated schema, then round-trip snapshots with visibility, published numbers and history intact. The TypeScript SDK validates new response fields when present and accepts legacy events. Existing attention and agent event rules must not change.

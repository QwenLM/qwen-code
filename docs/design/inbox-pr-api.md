# Inbox PR evidence and operator APIs

[English](inbox-pr-api.md) | [简体中文](inbox-pr-api.zh-CN.md)

## Scope

Wave 3 persists private reviews but offers no inspection or configuration surface. Add strict primary-only REST and SDK access under `/daemon/inbox`. No execution, publication or credential editing.

## Decisions and verification

`github-pr-tasks` requires an explicit workspace ID and a matching running service mapping. Recheck active trusted generation and task/session identity after private report or usage reads. Verify receipt digest and project only bounded counts, budgets and known failures. Reject links, public files and malformed records without exposing errors. `github-pr-settings` edits only the User JSONC subtree with a revision check; managed scopes win. Offer only operator catalog IDs, review, GitHub.com and concurrency 1–16. Changes require restart. Test revoked access, stale saves, unknown usage, credential gates and SDK projections with local fixtures.

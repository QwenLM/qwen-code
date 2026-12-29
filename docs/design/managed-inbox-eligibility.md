# Managed Inbox response display eligibility

[English](managed-inbox-eligibility.md) | [简体中文](managed-inbox-eligibility.zh-CN.md)

## Problem and decision

Read access and tool names cannot identify safe inline controls. Add optional `inboxResponseEligible` to `WebShellPermissionAction` and `WebShellQuestionAction` only. Only literal `true` suggests inline display; missing or false means open the Session. This is not authorization. A reader may see the control and still receive 403. Submission retains all existing admission and conflict checks.

## Evidence and scope

`AgentStoreRows` carries positive evidence of a public root outside plan mode from the existing full row into `StoreModels.SessionRecord`. Partial projections default to unproven. `ManagedActionService` reuses the readable Session for query, batch and get, never applying a parent's facts to a child. No extra SQL, resource reads, migrations, new routes or UI changes.

Only active files profiles (`FILES`, `FILES_V3`, `FILES_V4`, `EXTERNAL_FILES`) qualify. Require a pending, unexpired, revisioned request. Accept validated v4 `ask_user_question` or v3 allow/deny `write_file` with the complete native input (nonblank `file_path` and string `content` only). Exclude Shell, plans, extensions, unknowns and truncated previews. This intentionally misses other tools rather than guessing argument semantics.

## Acceptance

Compare signed HTTP/H2 single, batch and detail reads including direct and aggregated children, malformed inputs, expiry and reader denial. Compare query counts with the public projection. Verify unchanged Public and ACP behavior and regenerate Web Shell types. No open policy decisions.

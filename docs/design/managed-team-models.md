# Local team models and monthly reminders

[English](managed-team-models.md) | [简体中文](managed-team-models.zh-CN.md)

## Scope

Extend [restricted chat](managed-team-text-chat.md) without remote providers, secrets, execution, or billing enforcement. The operator sets `QWEN_TEAM_CHAT_MODELS` to a JSON list such as `[{"id":"small","model":"local-small","port":11434},{"id":"large","model":"local-large","port":11434}]`. Only trusted, tool-free loopback servers are supported. Keep IDs stable for reporting. Never combine this setting with the original port/model pair. That pair remains available to all eligible members as `default`.

## Decisions

Only deployment configuration chooses endpoints. New catalog entries require an administrator grant in Web Shell. Bind grants to the exact ID, model and port. Saving grants requires the administrator's original selection to match the current grants. On a conflict, reload the grants and ask the administrator to review them. The caller can choose an authorized ID, not an endpoint. Recheck access before dispatch and commit, abort revoked requests. Web Shell updates the available models and preserves the member's login and draft when a model is denied. The first authorized entry is the default.

The serve gateway stores grants and usage separately under the locked team directory in `team-catalog.json` and `team-usage.json`. Back these up separately while stopped. Only aggregate counts are retained, never prompts. Count valid model replies, not committed messages. Group by UTC month, member, workspace and model ID. Missing or invalid usage increments an unknown counter. Administrators see team totals; members see their own rows. Recurring monthly Token budgets are reminders only, not charges or hard limits. No Java schema change.

Missing or damaged usage storage does not block gateway startup. If a usage write fails, including at the 8 MiB file limit, leave the existing usage history in place and allow the valid reply to be saved. The gateway logs the failed write to stderr. Usage totals can be incomplete until the operator addresses the storage problem.

## Acceptance

Verify opt-out, legacy mode, two local models, grant/revoke, direct selection rejection, isolation between accounts, metered and unknown replies, month boundaries, restart and continued chat beyond budget. Check keyboard and narrow layouts.

Verify that a stale grant edit cannot undo a revocation, that revocation preserves the member's draft and login, and that a full usage file leaves chat operational. A row with both zero-token and unknown replies must display zero known tokens.

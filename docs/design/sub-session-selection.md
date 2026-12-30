# Model selection for local sub-sessions

[English](sub-session-selection.md) | [简体中文](sub-session-selection.zh-CN.md)

Status: Implemented in PR #20909 (`22f85d3929f5`), with review follow-ups in PR #20949. Explicit `reasoningEffort` on `create_sub_session` is specified below.

## Problem and scope

Omitting `model` in `create_sub_session` starts a fresh agent with workspace defaults. After a session-only switch this can send work to another provider or use a different reasoning budget. New same-workspace tool launches, including worktrees, should take a snapshot of the caller's live selection. This does not enable nested delegation or change permissions.

Agents also need to set thinking intensity on a new sub-session without relying on parent inheritance or workspace `serve.subSessionEffort` policy. Follow-ups, scheduled-task UI, and human Welcome-page sends are out of scope for that per-call parameter.

## Decision

The daemon launcher uses the ACP model identifier, not a display name or credentials, and the selected reasoning effort. Apply the selection before the first prompt without changing workspace defaults. If the caller has no live model selection to inherit, omit `startupConfig` and keep workspace defaults; if applying an inherited selection fails or is unconfirmed, use launch rollback rather than sending to a fallback provider. Keep explicit `model` handling, follow-ups, scheduled runs, human sends and other workspaces or daemons independent. Update the core tool description; no new user setting or ongoing synchronization.

### Explicit `reasoningEffort`

`create_sub_session` accepts optional `reasoningEffort`: `none`, `default`, `low`, `medium`, `high`, `xhigh`, or `max` — the same values as the session `reasoning_effort` config option.

- New sub-sessions only. It cannot be combined with `sessionId` (same rule as `model` and `name`).
- The value wins over inherited effort and `serve.subSessionEffort`. It does not change workspace defaults.
- Apply it through ACP `startupConfig` on whatever model the launch would otherwise use (explicit `model`, then the model selected by workspace policy or inheritance, then the target workspace’s default model). `startupConfig` requires a model id; if effort is set and no model can be resolved, refuse the launch.
- Specifying `model` without `reasoningEffort` still does not inherit effort.
- An unsupported effort for the target model is refused (`startup_config_rejected`) and rolled back. Policy-derived effort still clamps; an explicit tool value does not.
- Linked daemons advertise `supportsRequestedReasoningEffort`. If the caller sets `reasoningEffort` and the target lacks that capability, refuse rather than dropping the field (unknown keys fail closed on the launch route).

## Acceptance

Switch the parent away from the default, then compare the child's first request with the parent's endpoint, model and effort. Check duplicate model names, parallel worktrees, explicit overrides and cross-workspace isolation. A rejected inherited selection must send no prompt. Later parent changes must not retarget an existing child.

For explicit effort: a same-workspace launch with `reasoningEffort` and no `model` uses the inherited or policy model at that effort; a launch with both `model` and `reasoningEffort` applies both; a follow-up that includes `reasoningEffort` is rejected; an unsupported effort sends no prompt.

# Model selection for local sub-sessions

[English](sub-session-selection.md) | [简体中文](sub-session-selection.zh-CN.md)

Status: Implemented in PR #20909 (`22f85d3929f5`), with review follow-ups in PR #20949.

## Problem and scope

Omitting `model` in `create_sub_session` starts a fresh agent with workspace defaults. After a session-only switch this can send work to another provider or use a different reasoning budget. New same-workspace tool launches, including worktrees, should take a snapshot of the caller's live selection. This does not enable nested delegation or change permissions.

## Decision

The daemon launcher uses the ACP model identifier, not a display name or credentials, and the selected reasoning effort. Apply the selection before the first prompt without changing workspace defaults. If the caller has no live model selection to inherit, omit `startupConfig` and keep workspace defaults; if applying an inherited selection fails or is unconfirmed, use launch rollback rather than sending to a fallback provider. Keep explicit `model` handling, follow-ups, scheduled runs, human sends and other workspaces or daemons independent. Update the core tool description; no new user setting or ongoing synchronization.

## Acceptance

Switch the parent away from the default, then compare the child's first request with the parent's endpoint, model and effort. Check duplicate model names, parallel worktrees, explicit overrides and cross-workspace isolation. A rejected inherited selection must send no prompt. Later parent changes must not retarget an existing child.

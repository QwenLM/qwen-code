# PR suggestions in Web Shell

[English](web-shell-pr-suggestions.md) | [简体中文](web-shell-pr-suggestions.zh-CN.md)

## Problem and scope

Model follow-ups describe the last turn, not PR activity arriving later. Use the current daemon session's existing PR snapshots in `App.tsx` without new polling, model calls or persistent header controls. Do not infer automated verdicts from comment text or send to unrelated sessions.

## Decisions

Use `prAttention` and the watch index to select one actionable open PR. Prefer a combined action for multiple issues. Ordinary new comments only warrant analysis. Active watches own repairs. `FollowupSuggestions` displays localized labels (two on compact screens, three otherwise) instead of model suggestions while actionable. Only a click submits the corresponding prompt with a validated PR URL, never comment text. Preserve drafts and suppress the submitted action for unchanged signals. Push actions must name that effect. The agent must recheck live state because snapshots may lag.

## Acceptance

Exercise late updates, stale comments, conflicts, review requests, CI failures, watch suppression, session switching, duplicate clicks and draft retention. With no actionable PR, retain model follow-ups. Check desktop and narrow layouts and verify the actual submitted prompt.

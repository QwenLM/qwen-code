# PR suggestions in Web Shell

[English](web-shell-pr-suggestions.md) | [简体中文](web-shell-pr-suggestions.zh-CN.md)

## Status

Shipped in [#20862](https://github.com/QwenLM/qwen-code/pull/20862). S6 (structured automated verification report suggestions) remains deferred: the daemon snapshot has no generic report shape for blocked/suggestion verdicts, and CI status is not used as a substitute.

## Problem and scope

Model follow-ups describe the last turn, not PR activity arriving later. Use the current daemon session's existing PR snapshots in `App.tsx` without new polling, model calls or persistent header controls. Do not infer automated verdicts from comment text or send to unrelated sessions.

## Decisions

Use `prAttention` and the watch index to select one actionable open PR. Prefer a combined action for multiple issues. Ordinary new comments only warrant analysis. Active watches own repairs. `FollowupSuggestions` shows all eligible PR shortcuts in place of the ranked model list at every width. The single inline completion remains available. Below a reply, selecting the label adds the full prompt with a validated PR URL to the draft without sending. Never include comment text. PR header details retain direct send and preview. Only submitting there suppresses the action for unchanged signals. Push actions must name that effect. The agent must recheck live state because snapshots may lag.

## Acceptance

Exercise late updates, stale comments, conflicts, review requests, CI failures, watch suppression, session switching, duplicate clicks and draft retention. With no actionable PR, retain model follow-ups. Check the full list on desktop and narrow layouts with or without a built-in header and verify the actual submitted prompt. Keep zh-TW copy free of Simplified-only glyphs.

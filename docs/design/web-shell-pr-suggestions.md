# PR suggestions in Web Shell

[English](web-shell-pr-suggestions.md) | [简体中文](web-shell-pr-suggestions.zh-CN.md)

## Status

Shipped in [#20862](https://github.com/QwenLM/qwen-code/pull/20862). S6 (structured automated verification report suggestions) remains deferred: the daemon snapshot has no generic report shape for blocked/suggestion verdicts, and CI status is not used as a substitute.

## Problem and scope

Model follow-ups describe the last turn, not PR activity arriving later. Use the current daemon session's existing PR snapshots in `App.tsx` without new polling, model calls or persistent header controls. Do not infer automated verdicts from comment text or send to unrelated sessions.

## Decisions

Use `prAttention` and the watch index to select one actionable open PR. Prefer a combined action for multiple issues. Ordinary new comments only warrant analysis. Active watches own repairs. `FollowupSuggestions` displays localized labels instead of model suggestions while actionable. Compact screens show two labels only when the built-in header PR details surface can show the full list; otherwise every action stays in the tail, including when the header is omitted, replaced by a custom header, or hidden behind another panel. Below a reply, selecting the label adds the full prompt with a validated PR URL to the draft without sending. Never include comment text. PR header details retain direct send and preview. Only submitting there suppresses the action for unchanged signals. Push actions must name that effect. The agent must recheck live state because snapshots may lag.

## Acceptance

Exercise late updates, stale comments, conflicts, review requests, CI failures, watch suppression, session switching, duplicate clicks and draft retention. With no actionable PR, retain model follow-ups. Check desktop and narrow layouts, including a hidden header PR entry, omitted header or custom header retaining every action, and verify the actual submitted prompt. Keep zh-TW copy free of Simplified-only glyphs.

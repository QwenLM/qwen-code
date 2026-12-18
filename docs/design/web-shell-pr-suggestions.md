# PR suggestions in Web Shell

[English](web-shell-pr-suggestions.md) | [简体中文](web-shell-pr-suggestions.zh-CN.md)

## Status

Shipped in [#20862](https://github.com/QwenLM/qwen-code/pull/20862). S6 (structured automated verification report suggestions) remains deferred: the daemon snapshot has no generic report shape for blocked/suggestion verdicts, and CI status is not used as a substitute.

## Problem and scope

Model follow-ups describe the last turn, not PR activity arriving later. Use the current daemon session's existing PR snapshots in `App.tsx` without new polling, model calls or persistent header controls. Do not infer automated verdicts from comment text or send to unrelated sessions.

## Decisions

Use `prAttention` and the watch index to select one actionable open PR. Prefer a combined action for multiple issues. Ordinary new comments only warrant analysis. Active watches own repairs. While actionable, the transcript tail renders a compact PR suggestion bar instead of model suggestions: a single header displays `PR #<N>` with a concise summary derived strictly from existing `PrAttentionState` fields (failing CI count, running indicator when checks are pending, conflict, changes requested, unresolved review count, and new comment joined by `·`), followed by bordered pill actions without repeating the `PR #<N>:` prefix on each button. Below a reply, selecting a pill adds the full prompt with a validated PR URL to the composer draft without sending, never includes comment text, and keeps all actions reachable on both desktop and mobile viewports (compact viewports render a single horizontal scrollable pill strip beneath the header rather than truncating the 3rd action). A right-aligned dismiss button on the tail bar records the dismissed `owner -> key` locally, hides PR suggestions immediately without falling back to generic PR status links so model follow-ups can resurface, and lets suggestions reappear when a new `headSha` or changed attention key arrives. The header PR details popover/sheet renders the same deduplicated bordered split-pill actions without repeating the header or dismiss control, retaining direct send and an attached `FollowupEditor` preview/edit trigger separated by a hairline divider with `>= 44px` coarse-pointer hit targets; only submitting from PR details suppresses the action for unchanged signals while preserving drafts. Push actions must name that effect. The agent must recheck live state because snapshots may lag.

## Acceptance

Exercise late updates, stale comments, conflicts, review requests, CI failures (including failing + running checks), watch suppression, session switching, duplicate clicks, dismiss and key-change resurfacing, draft insertion below a reply without sending, and direct/edited submission with draft preservation in PR details. With no actionable PR or after dismissing the current PR key, retain model follow-ups. Check desktop and narrow layouts, including single-header deduplication, attached split-pill preview/edit in PR details, compact vertical footprint with all 3 actions reachable, and verify the actual drafted and submitted prompts. Keep zh-TW copy free of Simplified-only glyphs.

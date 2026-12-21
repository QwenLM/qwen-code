# PR suggestions in Web Shell

[English](web-shell-pr-suggestions.md) | [简体中文](web-shell-pr-suggestions.zh-CN.md)

## Status

Shipped in [#20862](https://github.com/QwenLM/qwen-code/pull/20862), refined to a compact context-bearing composer bar with structured verification, behind-base, noise filtering, persistent fingerprint dismissal, and Watch handoff.

## Problem and scope

Model follow-ups describe the last turn, not PR activity arriving later. Use the current daemon session's existing PR snapshots in `App.tsx` without new polling, model calls or persistent header controls. Do not infer automated verdicts from comment text or send to unrelated sessions.

## Decisions

Use `prAttention` and the watch index to select one actionable open PR. Prefer a combined action for multiple issues, incorporate structured head-matching `verification` failures/findings (`verify`) and clean behind-base branches (`behind`, when CI is not pending), filter known automated lifecycle/release notification comments, and downgrade procedural `changes_requested` while CI is pending with zero fresh unresolved threads to read-only analysis. Active or locally-started/queued watches own repairs.

Render PR suggestions above the composer as a single compact bar (`PrSuggestionBar`) rather than stacking three reply-tail rows: show `#number` and the triggering reason summary (clicking opens read-only PR details), a read-only summarize button, a split primary-fix button with a dropdown for deep verification, an optional Watch trigger when watch state permits starting/resuming, and an always-reachable dismiss (`×`) button persisted by `(workspace, session, PR URL)` + state fingerprint so unchanged states stay dismissed while new signals reappear. Keeping PR suggestions above the composer preserves ranked model follow-ups below the reply as well as inline completion.

Selecting a bar action fills the composer draft with the validated PR URL and safe structured snapshot clues (failing check names, unresolved thread count, verification status/reason — never raw comment text) without sending. PR snapshots remain actionable past five minutes with a stale indicator rather than vanishing silently, while still instructing the agent to recheck live state. PR header details retain direct send and preview; submitting there hides the action for unchanged signals. Push actions must name that effect.

## Acceptance

Exercise late updates, stale comments, bot/release comment filtering, procedural pending-CI `changes_requested`, conflicts, review requests, CI failures, head-matching verification failures/findings, behind-base sync, watch start/suppression, persistent fingerprint dismissal and state-change reappearance, >5m stale indication without disappearance, session switching, duplicate clicks, coexistence with model follow-ups and inline completion, and draft retention. Check desktop and narrow layouts with or without a built-in header and verify the actual submitted prompt. Keep zh-TW copy free of Simplified-only glyphs.

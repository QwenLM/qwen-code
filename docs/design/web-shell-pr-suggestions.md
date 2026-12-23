# PR suggestions in Web Shell

[English](web-shell-pr-suggestions.md) | [简体中文](web-shell-pr-suggestions.zh-CN.md)

## Status

Shipped in [#20862](https://github.com/QwenLM/qwen-code/pull/20862), refined to a compact context-bearing composer bar with structured verification, behind-base, noise filtering, persistent fingerprint dismissal, and Watch handoff.

## Problem and scope

Model follow-ups describe the last turn, not PR activity arriving later. Use the current daemon session's existing PR snapshots in `App.tsx` without new polling, model calls or persistent header controls. Do not infer automated verdicts from comment text or send to unrelated sessions.

## Decisions

Use `prAttention` and the watch index to select an actionable open PR. Prefer a combined action for multiple issues, incorporate structured head-matching `verification` failures/findings (`verify`) and clean behind-base branches (`behind`, when CI is not pending), filter automated bot comments (`*[bot]` accounts, known lifecycle/CI/review bots, and release/publish notices), and downgrade procedural `changes_requested` while CI is pending with zero fresh unresolved threads to read-only analysis. Active watches and externally queued/admitted starts own repairs; a recoverable `idle` watch belonging to the current session remains eligible and offers a one-click `Resume watch` action, except under Strict mode where the protocol cannot resume an existing task — the button is then shown disabled with an inline status explaining unavailability instead of dispatching a new watch start.

Render PR suggestions above the composer as a single compact bar (`PrSuggestionBar`) rather than stacking three reply-tail rows: show `#number` and the triggering reason summary (with a minimum width and overflow clipping so narrow touch viewports wrap cleanly without overlapping action buttons; clicking opens read-only PR details), a read-only summarize button, a split primary-fix button with a dropdown for deep verification, an optional Watch/Resume trigger when watch state permits starting/resuming, and an always-reachable dismiss (`×`) button persisted by `(workspace, session, PR URL)` + state fingerprint (including comment ids only when an actionable comment is present) so unchanged states stay dismissed while new signals reappear. Dismissing one PR falls through to other actionable PRs in the same session, keeps header PR details available, and continues suppressing every other dismissed PR's status intent regardless of binding order. Bar-initiated watch starts keep the bar mounted in a disabled `Starting…` state while pending and retain errors in hook state only for the currently displayed bar state; changing the effective PR state or losing the suggestion clears the stale error so it cannot revive when the same failure returns later. Keeping PR suggestions above the composer preserves ranked model follow-ups below the reply as well as inline completion.

Selecting a bar action fills the composer draft with the validated PR URL and safe structured snapshot clues framed as untrusted metadata (failing check names sanitized against ASCII/Unicode control, format, bidi, and line/paragraph separator characters, unresolved thread count, verification status/reason — never raw comment text) without sending. PR snapshots remain actionable past five minutes with a stale indicator rather than vanishing silently, while still instructing the agent to recheck live state. PR header details retain direct send and preview; submitting there hides the action for unchanged signals. Push actions must name that effect.

## Acceptance

Exercise late updates, stale comments, bot/release comment filtering, procedural pending-CI `changes_requested`, conflicts, review requests, CI failures, head-matching verification failures/findings, behind-base sync, watch start/suppression, Strict-mode resume unavailability, persistent fingerprint dismissal and state-change reappearance for both PR binding orders, >5m stale indication without disappearance, stale watch-error clearing across state changes, session switching, duplicate clicks, coexistence with model follow-ups and inline completion, and draft retention. Check desktop and narrow layouts with or without a built-in header and verify the actual submitted prompt. Keep zh-TW copy free of Simplified-only glyphs.

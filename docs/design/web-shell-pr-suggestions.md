# PR suggestions in Web Shell

[English](web-shell-pr-suggestions.md) | [简体中文](web-shell-pr-suggestions.zh-CN.md)

## Status

Initial list UI shipped in [#20862](https://github.com/QwenLM/qwen-code/pull/20862). Updated with a compact composer-adjacent PR event strip (`PrEventStrip`) and stale-with-refresh lifecycle so unresolved PR work no longer disappears at the 5-minute snapshot boundary. S6 (structured automated verification report suggestions) remains deferred: the daemon snapshot has no generic report shape for blocked/suggestion verdicts, and CI status is not used as a substitute.

## Problem and scope

Model follow-ups describe the last turn, not PR activity arriving later. Rendering PR suggestions as three plain follow-up links hid why they appeared and dropped them after 5 minutes (colliding with the 5-minute default PR refresh cycle). Use the current daemon session's existing PR snapshots in `App.tsx` without new polling, model calls or persistent header controls. Do not infer automated verdicts from comment text or send to unrelated sessions.

## Decisions

Use `prAttention` and the watch index to select one actionable open PR (preferring a fresh actionable PR over a stale one). Prefer a combined action for multiple issues. Ordinary new comments only warrant analysis. Active watches (`watching` / `fixing` / `abandonedFix`) own repairs and suppress fallback PR buttons; non-active `idle` watches skip the strip while retaining legacy status fallbacks.

While actionable, render a single compact `PrEventStrip` in the transcript tail (replacing the ranked model follow-up list at every width while keeping the single inline composer completion available):

- **Left factual summary**: `PR #<n>` plus concise signal pills (merge conflict, failing CI count, changes requested, unresolved review count, new comment with sanitized/truncated `@author` stripped of control/bidi/zero-width marks) so the user sees why the strip appeared without leaving the conversation.
- **Right action area**: one primary action button plus a `DropdownMenu` holding remaining applicable actions, a preview-and-edit dialog (restoring focus to the menu trigger on close), and a state-keyed dismiss action. The header PR details sheet retains the full `FollowupSuggestions` list with direct send and preview.
- **Stale lifecycle instead of hard expiry**: once `observedAt + 5 min` elapses, keep the strip visible with a muted `Stale` indicator and an inline `Refresh` button wired to the host's existing PR refresh action (guarded against session switches across `await`, and clamping timer delays to 32-bit `setTimeout` bounds) rather than hiding unresolved PR work. Only submitting an action, explicitly dismissing the state key, an active watch, or resolving the PR clears the strip and restores the ranked model follow-up list.

Only a click submits the corresponding prompt with a validated PR URL, never PR titles or comment text. Preserve drafts and suppress the submitted action for unchanged signals. Push actions must name that effect. The agent must recheck live state because snapshots may lag.

## Acceptance

Exercise late updates, stale comments, conflicts, review requests, CI failures, active vs idle watch suppression, multi-PR freshness precedence and legacy suppression, session switching during refresh, duplicate clicks, draft retention, preview/edit cancellation (with focus restoration) and submission, stale transition at 5 minutes with refresh, far-future `observedAt` timer clamping, and dismiss restoring model follow-ups. With no actionable PR, retain model follow-ups. Check desktop and narrow layouts (`1360px` / `390px`) with or without a built-in header and verify the actual submitted prompt. Keep zh-TW copy free of Simplified-only glyphs.

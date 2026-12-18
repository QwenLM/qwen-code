# Web Shell: status-based next steps

[English](status-actions.md) | [简体中文](status-actions.zh-CN.md)

## Problem and scope

AI follow-ups need not reflect current blockers. Show the full local list below the reply in the main daemon session, alongside a single composer completion. No new requests, model calls, polling, automatic sends or repository changes.

## Decisions

- `App.tsx` passes existing state to `components/status-actions` at the leading tail. Require an idle, writable, connected session outside approvals and loaded settings respecting `ui.enableFollowupSuggestions`. Dismiss locally for this session view. The hook runs above the language provider, so the app passes its selected language directly for labels and drafts. The local dictionary covers all supported languages and keeps transcript-only catalogs unchanged.
- Share the [follow-up row](followup-suggestions.md) styling. Identify PRs, local branches, failed subtasks and completed subtasks with a pull request, branch, crossed list and checked list icon, respectively. Keep the group name accessible without a visible heading. Show the group dismiss control on hover, keyboard focus or touch. Dismissal also hides the PR shortcuts in the header for this session view.
- Cap at three distinct destinations, prioritizing unresolved threads, failing checks, conflicts, failed children and result synthesis. Use the session details sheet once for PR signals, Git diff for local conflicts and the environment panel for failures. Offer an explicitly labeled draft only for successful children and an empty composer. Compare draft text with AI suggestions. Completion does not prove results are unread.
- Require matching session/workspace, open PR with head and current thread observation for reviews, or v2 Git status for the resolved checkout. `useSubSessionTasks.ts` exposes only the current successful request to this group, preserving the panel cache. Reject missing, future or five-minute-old observations and lost contact. Expire locally without fetching. This conservative cutoff can hide valid but old work.

## Acceptance and open questions

Test ordering, deduplication, expiry, session switches and blocked states; check desktop and touch activation without sending. No open protocol questions; exact synthesis tracking would require a new signal and is out of scope.

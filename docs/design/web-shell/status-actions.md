# Web Shell status actions and intent chips

[English](status-actions.md) | [简体中文](status-actions.zh-CN.md)

## Problem and scope

A suggestion that opens a panel looks like one that prepares a message when both appear under a reply. In the main daemon session, keep prompts below the reply and put direct navigation above the composer. The single inline completion and touch suggestion bar remain independent. No new requests, model calls, polling, automatic sends or repository changes.

## Decisions

- `App.tsx` passes existing state to `components/status-actions`. Require an idle, writable, connected session outside approvals and loaded settings respecting `ui.enableFollowupSuggestions`. The hook runs above the language provider, so the app passes its selected language directly for labels and drafts. The local dictionary covers all supported languages and keeps transcript-only catalogs unchanged.
- Route by action kind. PR review, failing checks and merge conflicts open the read-only PR sheet. Local conflicts open Git diff and failed subtasks open the task panel. Show these as outlined intent chips with category icons above the composer, outside the scrolling transcript.
- In `StatusTail.tsx`, let desktop chips wrap. On touch devices, wrapping takes space away from the conversation. Keep the chips in one horizontally scrollable row with native swiping and 44 px minimum touch targets. Scroll a partially visible chip into view when it receives keyboard focus. Place the dismiss button outside the scroll area so it stays within reach.
- Keep PR prompts and completed-subtask summaries in the [follow-up list](followup-suggestions.md). A summary requires successful subtasks and an empty composer. Prompt rows fill a draft. The PR header keeps its own preview and send controls.
- Keep one dismiss button for the session group, alongside the chips when present or beside the summary otherwise. Show it on hover or keyboard focus and always on touch. Dismissal also hides PR shortcuts in the header for this session view. Preserve the accessible group name.
- Cap local status actions at three distinct destinations, prioritizing unresolved threads, failing checks, conflicts, failed children and result synthesis. Completion does not prove results are unread.
- Require matching session/workspace, open PR with head and current thread observation for reviews, or v2 Git status for the resolved checkout. `useSubSessionTasks.ts` exposes only the current successful request to this group, preserving the panel cache. Reject missing, future or five-minute-old observations and lost contact. Expire locally without fetching. This conservative cutoff can hide valid but old work.

## Acceptance and open questions

Test ordering, deduplication, expiry, session switches and blocked states. On desktop and touch, scroll a long transcript and verify chips stay with the composer. On a phone, swipe to the last chip and back. Verify the dismiss button stays in place and each chip opens its panel. Opening a panel leaves the draft intact. Selecting a prompt fills the draft. Neither interaction sends a message. There are no open protocol decisions. Exact synthesis tracking would require a new signal and is out of scope.

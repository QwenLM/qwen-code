# Web Shell unified follow-up suggestion groups

[English](followup-group.md) | [简体中文](followup-group.zh-CN.md)

## Problem

Desktop turns with multiple model follow-ups rendered only a chip list, while single suggestions used the inline ghost. Explicitly dismissing a ghost did not ignore the rest of the group, and a same-tab restore could bring an ignored group back. The two shapes also left no shared rule for which surface shows the first option when the draft no longer matches it.

## Scope

Client-only change in Web Shell. Generation, model calls, settings, the default suggestion count and the visible-remainder acceptance rule from the follow-up interaction design stay unchanged. Status actions suppress only the ranked reply list of model suggestions while leaving the composer's single completion available (panel actions appear as intent chips above the composer, PR prompts appear in the compact composer bar, and subtask draft actions appear below the reply); hiding the list remains UI-only and never clears cached groups.

## Decisions

### Desktop and touch presentation

- Treat the daemon's `suggestions` array as one model suggestion group: its first item drives the desktop inline ghost completion, and the chip list receives only the remaining alternatives.
- A draft that stops matching the first item (not a prefix) hides the ghost but keeps the first item visible by returning to the list, so the first option is always reachable.
- Touch composers never turn a multi-option group into an inline ghost; they keep the complete array for the list. Single tappable suggestions keep their existing touch behavior.
- Presentation filtering is derived from the live draft without clearing caches on mismatch, hiding or status-action suppression.

### Explicit group ignore and Escape priority

- `onDismissFollowup` explicitly ignores the whole model suggestion group (ghost and list) instead of only the ghost.
- Escape closes an open `@` or slash menu before it may dismiss a suggestion group, in the desktop editor keymap, the touch textarea handler and the blurred-composer window path.
- Explicit dismissal removes the cached group and any server-restored suggestion for that turn. Keep up to 128 scoped turn digests for 30 minutes to suppress replay, including single suggestions and restored `/load` payloads. Restore only on same-tab reload; if session storage is unavailable, protection lasts only in memory. New turns remain eligible.
- A selection or a caret inside a prefix returns the primary to the list. Shell mode suspends predictions and task drafts without dismissing them. With several composers, Escape on the document body must not guess which group to dismiss.
- Ignoring never edits the draft or attachments. Hiding the list for status actions does not invoke ignore and keeps the cache for later display.

## Acceptance

- Desktop multi-option turns show the first option as ghost completion and the remaining options in the list; touch keeps the full list without a multi ghost.
- A non-matching draft shows the first option in the list again; a matching prefix restores the ghost remainder.
- Escape closes an open menu first, then explicitly ignores the visible group without touching draft or attachments.
- An ignored group is absent after session switching and same-tab reload; a later turn still shows its own suggestions.
- Visible-hint-only acceptance and status-action priority keep their existing behavior, and no new model call is added.

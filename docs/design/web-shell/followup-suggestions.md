# Compact follow-up suggestions

[English](followup-suggestions.md) | [简体中文](followup-suggestions.zh-CN.md)

## Scope

A short or truncated label below a reply could send a longer prompt with
one click. The reply list in `App` and `ChatPane` now puts the full suggestion
in the composer for review. This applies to model suggestions and PR shortcuts.
The PR header details, inline completion, status buttons and suggestion
generation keep their existing behavior.

## Interaction

`FollowupSuggestions` uses a bubble for model suggestions and a pull request icon for PR shortcuts.
Remove the trailing arrow, edit button and separate send control. Keep the localized group name and
native keyboard activation. A click, tap, Enter or Space expands a collapsed
composer and focuses the draft. Append on a new line after any existing
text so a selection cannot be overwritten. Keep attachments and tags in
place. Leave shell mode and drafts starting with `!` or `/` alone. Selecting
the same suggestion again focuses the draft without duplicating its last entry.

`PrSuggestions` checks freshness and fills the full prompt including the
verified URL. Drafting does not mark a PR action as submitted. Only the
composer sends the user’s edited draft. The separate PR details view
retains its direct send and preview actions.

Inset each vertical list row by 12px. Leave 6px between the 16px icon and the label
and 6px between rows. Use 14px text on a 22px line with no vertical padding.
On hover, darken the icon and text and keep the background transparent.
For PR shortcuts below a reply (`layout="rail"`), render a single-row horizontally
scrollable pill strip aligned with the reply edge, with subtle pill borders,
dynamic LTR/RTL edge fades when overflowing, a compact 32px/36px visual pill inside
a 44px touch target on coarse pointers, and an inline dismiss button.
Keep keyboard focus visible and preserve the 44px minimum touch height.

At the end of the transcript, the list already leaves 8px above the composer.
Apply the approval margin only when the slot contains a card so an empty
slot cannot double that gap.

## Acceptance

Verify the accessible name, two-line truncation, full draft and focus on
desktop and touch. A selection must make zero prompt requests. Edit the
draft and send once to verify the final text. Test disabled rows, restored
lists, selected text, split panes and PR details separately.

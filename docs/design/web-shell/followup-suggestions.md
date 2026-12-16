# Compact follow-up suggestions

[English](followup-suggestions.md) | [简体中文](followup-suggestions.zh-CN.md)

The heading, dividers and two arrows per suggestion take up space below
the latest answer. In `FollowupSuggestions.tsx`, give the group its existing
localized name through `aria-label`. Show one trailing arrow next to each
label so the action stays close to the text.

Use content-width buttons with 12px horizontal and 4px vertical padding,
14px text on a 22px line, a 6px icon gap and 2px between rows. Only the
hovered row gets a rounded background. Keep keyboard focus visible, mirror
the arrow in RTL and preserve the 44px minimum touch height.

At the end of the transcript, the list already leaves 8px above the composer.
Apply the approval margin only when the slot contains a card so an empty
slot cannot double that gap.

Verify light and dark themes, two-line truncation on narrow screens and
the accessible name. The row body fills and expands the composer for editing;
only the Send control submits once and preserves drafts. Inline completion
and suggestion generation are unchanged.

# Web Shell: compact touch follow-up list

[English](followup-mobile-list.md) | [简体中文](followup-mobile-list.zh-CN.md)

## Problem and scope

On touch devices a multi-item model follow-up list stacks every suggestion above the composer and takes vertical space away from the transcript. Collapse that list to its first row by default and let the user expand the remaining items on demand. Keep the first row's fill-on-select behavior, 44px touch targets, and focus/IME behavior. Single suggestions, PR actions and model requests are unchanged. The [group interaction](followup-group.md) also provides the desktop primary completion and a × on the first list row to dismiss the entire group, even when collapsed.

## Decisions

- Extract a presentational `FollowupSuggestionList` component that owns row rendering and the touch collapse state; `FollowupSuggestions` keeps deduplication, group labeling, the selection latch, and the original prompt/editor ownership contract.
- Treat a list as collapsible only when it contains more than one model suggestion (`string[]`) and the primary pointer is coarse, read with `matchMedia('(pointer: coarse)')` and a `false` fallback. Object-shaped PR actions never collapse, and a single suggestion renders unchanged on both form factors. When the desktop ghost split already hides the primary suggestion, the remaining alternatives stay expanded so the two presentations never collapse the same group twice.
- Collapsed shows only the first item with its fill-on-select chip, plus an expand button on the same row carrying the remaining count, a localized label, `aria-expanded`, and `data-web-shell-followup-expand`. Expanding renders the remaining rows and flips the control to collapse; collapsing returns to the first row.
- Keep controls from capturing focus (`mousedown` prevention, as on the existing chips) so tapping expand or collapse leaves composer focus and IME composition untouched. Preserve the first row's React key across toggles so its chip is not remounted.
- Reset expansion to the default collapsed state when the suggestions source changes (a new turn or replacement array), matching the selection ownership rule. The expand control inherits `disabled` and stops click propagation.
- Localized labels live beside the component in the five Web Shell languages, following the existing `FollowupEditor` precedent, because this slice does not edit shared catalogs.

## Acceptance

Unit tests cover touch collapse/expand, the 44px control class, disabled state, source-change reset, first-row selection without losing the draft, non-collapsible PR and single lists, and all five label languages. Mobile Chromium E2E verifies the collapsed first row, expand/collapse without changing the draft or focus, the 44px box, first-row fill-without-send, and zero extra model requests; desktop and existing follow-up suites stay green. No open questions.

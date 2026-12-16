# Web Shell: compact touch follow-up list

[English](followup-mobile-list.md) | [简体中文](followup-mobile-list.zh-CN.md)

## Problem and scope

On touch devices a multi-item model follow-up list stacks every suggestion above the composer and takes vertical space away from the transcript. Collapse that list to its first row by default and let the user expand the remaining items on demand. Keep the first row's one-click send, pencil edit, 44px touch targets, and focus/IME behavior. Desktop lists, single suggestions, PR action lists, and suggestion generation stay unchanged. This slice adds no dismissal control and no model request; desktop preferred-item treatment and a unified close entry remain follow-up work.

## Decisions

- Extract a presentational `FollowupSuggestionList` component that owns row rendering and the touch collapse state; `FollowupSuggestions` keeps deduplication, group labeling, the submission latch, and the original prompt/editor ownership contract.
- Treat a list as collapsible only when it contains more than one model suggestion (`string[]`) and the primary pointer is coarse, read with `matchMedia('(pointer: coarse)')` and a `false` fallback. Object-shaped PR actions never collapse, and a single suggestion renders unchanged on both form factors.
- Collapsed shows only the first item with its existing direct-send chip and pencil editor, plus an expand button on the same row carrying the remaining count, a localized label, `aria-expanded`, and `data-web-shell-followup-expand`. Expanding renders the remaining rows and flips the control to collapse; collapsing returns to the first row.
- Keep controls from capturing focus (`mousedown` prevention, as on the existing chips) so tapping expand or collapse leaves composer focus and IME composition untouched. Preserve the first row's React key across toggles so its editor subtree is not remounted.
- Reset expansion to the default collapsed state when the suggestions source changes (a new turn or replacement array), matching the editor ownership rule. The expand control inherits `disabled` and stops click propagation.
- Localized labels live beside the component in the five Web Shell languages, following the existing `FollowupEditor` precedent, because this slice does not edit shared catalogs.

## Acceptance

Unit tests cover touch collapse/expand, the 44px control class, disabled state, source-change reset, first-row send/edit preservation, non-collapsible PR and single lists, and all five label languages. Mobile Chromium E2E verifies the collapsed first row, expand/collapse without changing the draft or focus, the 44px box, first-row direct send, pencil preview/edit, and zero extra model requests; desktop and existing follow-up suites stay green. No open questions.

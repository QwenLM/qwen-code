# Web Shell result shelf identity and reveal

[English](web-shell-result-shelf.md) | [简体中文](web-shell-result-shelf.zh-CN.md)

## State lifetime

A message and call ID locate an occurrence, not a version of its data. Keep those IDs for navigation and duplicate detection. Scope local preferences and pending jumps to the validated `data-result` (v1 or v2) value as well. Compare bounded data in a fixed field order so replay and object key order do not reset state. `resultValue` keeps the v1 encoding unchanged and appends optional v2 `execution` metadata in a fixed order, so equivalent replays keep pins, names, selections, comparison mappings and pending jumps; changing any field, including metadata, counts as payload replacement and resets that result's local state. Never put the payload in DOM attributes or persistent storage.

Replacing a selected result removes it from the pair and clears the field mappings. Other selections, names and pins survive.

During same-session replay, hide the shelf, cancel pending jumps and disable SQL draft actions. Once replay completes, restore the open view and keep preferences only for unchanged results in the same workspace and session. Toggling analysis history also preserves the comparison.

## Reveal boundary

A list-local fallback cannot receive requests from its sibling shelf. Reuse the enclosing reveal store or create one per daemon viewport for both children. Do not change standalone lists, Composer, Managed or charts.

## Acceptance

Replay equivalent values, change only rows under identical IDs, then reselect and verify blank mappings. In two standalone viewports sharing a call ID, jump to a collapsed card and verify only the target expands. Open its SQL tab and check visibility with desktop keyboard and narrow touch input.

# Web Shell result shelf identity and reveal

[English](web-shell-result-shelf.md) | [简体中文](web-shell-result-shelf.zh-CN.md)

## State lifetime

A message and call ID locate an occurrence, not a version of its data. Keep those IDs for navigation and duplicate detection. Scope local preferences and pending jumps to the validated `data-result/v1` value as well. Compare bounded data in a fixed field order so replay and object key order do not reset state. Never put the payload in DOM attributes or persistent storage.

Replacing a selected result removes it from the pair, unmounting the comparison and its field mappings. Do not remount the entire shelf: other selections, names and pins must survive.

## Reveal boundary

A list-local fallback cannot receive requests from its sibling shelf. Reuse the enclosing reveal store or create one per daemon viewport for both children. Do not change standalone lists, Composer, Managed or charts.

## Acceptance

Replay equivalent values, change only rows under identical IDs, then reselect and verify blank mappings. In two standalone viewports sharing a call ID, jump to a collapsed card and verify only the target expands. Open its SQL tab and check visibility with desktop keyboard and narrow touch input.

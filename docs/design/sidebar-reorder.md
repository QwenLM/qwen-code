# Sidebar session reorder feedback

[English](sidebar-reorder.md) | [简体中文](sidebar-reorder.zh-CN.md)

## Problem and scope

An older session jumps to its new rank without a visual cue. Keep the catalog order, focus and scroll position. Cover primary and secondary workspace lists, their groups, date-grouped lists, Recent and active standalone sessions. Exclude pinned, archived and Activity lists.

## Design

Reuse each list div. Compare keyed DOM rows within that list, not titles or global session IDs. Measure relative to the list so scrolling and workspace moves do not affect the displacement. Animate rank changes for 200 ms and fade an inset accent on promoted rows for 700 ms. Skip long translations. Cancel prior effects before measuring again.

Reset on sort or filter changes. A standalone refresh can retain the old page, so associate the sort with the loaded data. Do not infer a promotion from insertion, removal or tree expansion alone.

## Acceptance

Check rapid reorders, collapse, search and pagination in component tests. Verify order and cleanup in a browser. Reduced motion and missing Web Animations must leave the final layout usable without motion.

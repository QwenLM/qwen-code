# Desktop session tree emphasis

[English](sidebar-tree-emphasis.md) | [简体中文](sidebar-tree-emphasis.zh-CN.md)

## Problem and scope

Many medium-weight running children compete with the current session. The child preview looks like another title. Change only the desktop tree, not touch layouts, root pagination, footer or resource views.

## Decisions

In `WebShellSidebar.module.css`, keep the running indicator and stronger foreground but drop the extra weight on compact children. Emphasize the current title and give permission or question requests the strongest weight, including on the current row. Reuse existing row status rather than deriving it again.

Append a decorative down/up chevron to the muted child preview using `aria-expanded`. Keep the existing localized label, counts, title alignment and native button. Do not change sorting, selection, focus restoration or paging.

## Acceptance

Check title priority (attention > current > running > idle) and disclosure styling in unit tests. Inspect light and dark browser captures, RTL, touch and selection mode. Verify Enter and Space, sticky-header focus, tree lines, hit area and counts. No open questions.

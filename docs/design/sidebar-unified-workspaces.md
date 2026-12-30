# Mixed workspace sidebar

[English](sidebar-unified-workspaces.md) | [简体中文](sidebar-unified-workspaces.zh-CN.md)

## Problem and scope

Managed groups precede local projects and ignore the projects toggle. Unify navigation in the dual-provider sidebar only. Keep search, the selector, provider ownership and standalone modes unchanged.

## Design

WebShellSidebar orders known workspace slots by display name, not partially loaded session timestamps. Explicit local ranks take precedence; only local paths enter daemon ordering. Use separate keys even for identical labels. Pass mounted targets through the sidebar bridge so ManagedWorkspaceNavigation can portal each group with its existing actions, context and source label. Keep status, pagination and groups missing from the catalog in the original host. Collapse hides both sources without unmounting them.

Desktop and touch filters share the sidebar ordering and label each source independently of execution location. A filtered managed row retains its source even outside a mixed-list slot.

## Acceptance

Check interleaving, duplicate labels, saved ordering, filter changes, collapse and reopen, and independent selection. Check narrow and wide layouts. No open API decisions.

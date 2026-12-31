# Mixed workspace sidebar

[English](sidebar-unified-workspaces.md) | [简体中文](sidebar-unified-workspaces.zh-CN.md)

## Problem and scope

Managed groups precede local projects and ignore the projects toggle. Unify navigation in the dual-provider sidebar only. Keep search, the selector, provider ownership and standalone modes unchanged.

## Design

WebShellSidebar orders known workspace slots by display name, not partially loaded session timestamps. A saved order holds local paths only, so it permutes local rows among their label positions instead of moving them ahead of every managed group. Use separate keys even for identical labels. Pass mounted targets through the sidebar bridge so ManagedWorkspaceNavigation can portal each group with its existing actions, context and source label, and keep a group inline when the host still holds a detached slot. Keep status, pagination and groups missing from the catalog in the original host. Collapse hides both sources without unmounting them; selecting a managed group while collapsed expands the list, so the toggle always matches what it shows.

A relative move steps through the local sequence. A managed group between two local rows keeps its label position, so the moved row can visibly skip it; the alternative would strip reordering from touch users, who have no drag fallback. Dragging stays absolute and can cross a managed group the same way. The import action stays outside the workspace disclosure so collapsing the list keeps it reachable.

Desktop and touch filters share the sidebar ordering and label each source independently of execution location. A filtered managed row retains its source even outside a mixed-list slot, and the sidebar decides what counts as a mixed list so the badge and the menu agree.

A managed row is pinned to its label position, not to a local neighbour, so renaming or adding a local workspace can move it. A saved local order overrides label order for local rows. Both are accepted for one merged list rather than a second ordering model.

## Acceptance

Check interleaving, duplicate labels, saved ordering, filter changes, collapse and reopen, and independent selection. Check narrow and wide layouts. No open API decisions.

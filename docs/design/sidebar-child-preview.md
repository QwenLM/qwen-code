# Sidebar child session preview

[English](sidebar-child-preview.md) | [简体中文](sidebar-child-preview.zh-CN.md)

## Problem and scope

Root pagination does not bound child rows. Opening one child can push other roots 54 rows away. Limit navigation space without changing the daemon, archiving sessions, adding settings or changing the fleet panel.

## Design

- `sessionTree.ts` selects five children (three for touch) before rendering and bulk selection. Reserve active, editing, open-menu and keyboard-focused rows, then prefer approval, input, errors, live work and unread results. A focused row or disclosure button stays visible until focus leaves, and its parent root stays in the root preview so an outer slice cannot drop it. Focus checks resolve the composed active element across nested ShadowRoots. Break ties by list order and preserve relative order including PR stacks to minimize movement.
- `useSessionTree.ts` keeps full disclosure per parent in memory only. Closing a parent, including an implicit collapse, resets it. Search bypasses the limit; the existing persisted parent preference remains independent. Editing row pins are scoped to the workspace and surface that hosts the rename editor. Focus transitions within a family reconcile the root budget after focus settles so the next target is not transiently clipped; an open row menu portal, including nested submenus and shadow-DOM portals, keeps its anchor row pinned even when opened without focusing the row; follow-up group menus, details dialogs and touch action sheets keep the same anchor. The Working fold applies the same root-budget rule.
- `SessionTreeControls.tsx`, `WorkspaceSection.tsx` and `WebShellSidebar.tsx` share a separate disclosure button after the last child. For families with more than one child, show the leading status count against the loaded total in the collapsed badge; summarize hidden work at the button. A single child keeps its count badge. Counts are local to the loaded group, not server totals. A focused disclosure button scrolls back into view only when toggling or a layout change pushes it out of view; manual scrolling away is preserved.

## Acceptance

Verify 54 children with two running: 5/3 visible and 49/51 hidden, all reachable, collapse restores preview. With another expanded family below, keyboard collapse keeps the focused button visible and clickable below the sticky workspace header. Check small groups, search, active and editing rows, status priority, keyboard and touch. No open decisions.

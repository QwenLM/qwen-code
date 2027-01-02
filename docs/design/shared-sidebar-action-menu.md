# Shared sidebar action menu

[English](shared-sidebar-action-menu.md) | [简体中文](shared-sidebar-action-menu.zh-CN.md)

## Scope

Local and Managed (including remote Personal Worker) session menus previously diverged on desktop: touch sheets already shared `sidebar-core/SidebarActionSheet`, while desktop menus split into `components/sidebar/SessionActionMenuItems` (coupled to daemon group colors and fixed local item IDs) and a plain text `DropdownMenu` inside `components/managed/ManagedSessionActions`. This slice extracts the desktop action menu into `sidebar-core` so both hosts share one visual container, item layout, separator grouping, destructive styling, and submenu contract without changing backend APIs or widening capability sets.

## Design

- `sidebar-core/SidebarActionMenu` provides `SidebarActionMenuContent` (shared `w-auto min-w-32 max-w-80` width — the 8rem default the managed dropdown used, with the local session menu keeping its historical 12rem minimum — and portal `z-index` style) and `SidebarActionMenuItems`, consuming the backend-agnostic `SidebarSheetAction` model shared with `sidebar-core/SidebarActionSheet`.
- `SidebarSheetAction` gains optional `description`, `hasSubmenu`, `subActionGroups`, `dataAttributes`, and `onSelectAnchor` fields so desktop dropdowns and touch sheets render nested groups (such as PR actions and Managed Export formats) from one action definition without daemon or Managed imports in `sidebar-core`.
- `components/sidebar/SessionMenu` and `components/sidebar/SessionActionMenuItems` become thin adapters over `SidebarActionMenuContent` and `SidebarActionMenuItems`, preserving row anchoring, daemon group color dots, disabled-reason accessibility (`aria-hidden="true"`), and existing action ordering.
- `components/managed/ManagedSessionActions` builds one grouped action model with 16px Lucide icons, destructive styling for `delete` on both desktop and touch, a compact `Export` submenu/subpage for HTML and Markdown options, and a styled status header for in-progress or failed lifecycle operations instead of a plain disabled menu item. Existing keyboard adjacency (`Hooks` followed by `Git`) and Shadow DOM focus handoff stay intact.
- Shadow-host keyboard handling is scoped per menu: the arrow-key helper ignores events whose target sits outside its own menu DOM, so a portalled submenu keeps its keys; the submenu focuses its first item on open when Radix's own autofocus cannot see through the shadow boundary. The managed shell pins the menu stacking variable below the dialog layer so a closing menu cannot cover the dialog it just opened, and the touch sheet keeps its status notice visible inside a subpage and returns focus to the owning action on Back.
- Menu item descriptions stay out of the accessible name (`aria-label` carries the label) and remain in the accessibility tree, linked with `aria-describedby`, so screen readers announce them; a disabled row never advertises a submenu chevron it cannot open.

## Acceptance

- `sidebar-core/boundary.test.ts` verifies zero daemon/Managed imports in `sidebar-core` and verifies that `SessionMenu`, `SessionActionMenuItems`, and `ManagedSessionActions` all import `sidebar-core/SidebarActionMenu.tsx`.
- Unit tests cover `SidebarActionMenu`, `SidebarActionSheet` inline `subActionGroups` subpages, `SessionActionMenuItems`, `ManagedSessionActions`, and `ManagedSessionsPage` export error routing.
- Real-browser verification confirms keyboard/pointer focus in Shadow DOM (`managed-git-menu.spec.ts`), Hooks dialog opening (`managed-hooks.spec.ts`), and desktop/mobile light & dark rendering parity between Local and Managed (including failed remote-node lifecycle state) session menus.
- Repository build, typecheck, and lint pass cleanly.

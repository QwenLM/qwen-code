# Managed gateway sidebar (S7)

[English](managed-standalone-sidebar.md) | [简体中文](managed-standalone-sidebar.zh-CN.md)

## Problem and scope

Only `managedOnly` boot in `ManagedStandaloneApp.tsx` needs its own sidebar. The flat list lacks workspace grouping, resizing and a mobile drawer. Keep host slots, `hostSessionOnly`, ACP, dual mode, conversation controls and provider contracts unchanged. Do not import the daemon shell or offer unsupported sorting or full-text search.

## Design

Mark the gateway subtree privately rather than changing the host API. In `ManagedSessionsPage.tsx`, give `ManagedStandaloneSidebar` the existing navigation content with `ManagedWorkspaceNavigation` and shared rows. Use `SidebarShell`, `SidebarHeader`, the collapse button and resize hook. A compact drawer must dismiss on selection, backdrop or Escape without cancelling a turn or swallowing nested dialogs. Keep the conversation mounted. Escape from the row menu trigger closes the drawer, except during IME composition. Leaving touch mode unmounts the sheet and discards its trigger, so returning to a narrow layout cannot reopen stale actions.

Touch rows display the lifecycle or phase below the title, since hover details are not available on touch screens. Use `SearchDialogShell` for title search. Retain the single paginated provider query and archive switch: the external archive slot lacks `titleQuery`, and the full archive toolbar requires unsupported filters. Reuse shared list feedback. In `ManagedSessionActions.tsx` drive touch actions with `SidebarActionSheet` under the same capability and confirmation rules as desktop.

## Acceptance

Run targeted Vitest tests and Vite with Chromium at desktop and phone widths. Verify gateway-only activation, resizing, collapse, new, refresh, lazy archive, title filtering, touch rename and drawer dismissal. Use fixture responses, not production credentials. Repository builds and dependency gates belong to integration.

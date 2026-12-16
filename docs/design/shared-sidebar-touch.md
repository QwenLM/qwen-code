# Shared sidebar touch actions

[English](shared-sidebar-touch.md) | [简体中文](shared-sidebar-touch.zh-CN.md)

## Scope

A touch row should not need daemon session data to open a sheet or return focus. Reuse `useLongPress` and `useTouchSidebarActions` unchanged: touch gestures on hybrid devices remain independent of the primary pointer. The outer mobile sidebar stays with `App.tsx`, which owns resize, scroll lock and Escape arbitration with other overlays. Managed navigation is not changed here.

## Design

`sidebar-core/SidebarActionSheet` takes a target identity, title, optional details, ordered actions, an optional async subpage and a return element. Keep it mounted across close. Reuse `Drawer` for the scoped portal and keep overlay selectors, touch scrolling and stacking intact. `SessionActionSheet` supplies daemon details and group controls for the sidebar and PR header. The shared component never fetches data or infers permissions.

## Acceptance

Test a sheet without session data. Escape restores a connected trigger even if the parent clears it; dialog handoff executes once without refocusing the trigger. Ignore late subpage loads after a target change. Run touch and overlay regressions, mobile browser flows for long press, grouping and rename, the managed-host boundary test and build, and repository build and typecheck.

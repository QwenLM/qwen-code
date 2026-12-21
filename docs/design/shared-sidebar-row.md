# Shared sidebar session row

[English](shared-sidebar-row.md) | [简体中文](shared-sidebar-row.zh-CN.md)

## Problem and scope

The Daemon sidebar and Managed workspace navigation share CSS but duplicate the focusable row and title. Changing one can silently break alignment or keyboard access in the other. This first slice preserves behavior; it does not replace standalone flat navigation, archives, or multi-select rows.

## Decision

Extract `SessionRow` and its title into `client/sidebar-core`. `WebShellSidebar` and `ManagedSessionNavigationRow` supply selection, running state, status indicators and trailing controls. Keep the existing CSS, tooltip and DOM order. Forward the actual div ref and host events so tooltip triggers and touch gestures still work. Keep Daemon long press, editing, tree controls and extra status semantics outside the shared view. Managed retains its phase mapping and action permissions. No backend imports, new requests or protocol changes.

## Acceptance

Exercise both consumers: verify active and running transitions, long titles, keyboard selection, menu isolation and hover details. Verify Daemon touch actions, inline rename and tree controls, plus the Managed host dependency boundary. The shared row must not add a wrapper or change which element receives focus.

## Desktop action menu increment

The first slice above shared the row and title only. This increment shares the desktop action-menu surface that both consumers already rendered with the same shape: `SessionActionsSlot` (the trailing `sessionActions` wrapper that keeps click, double-click and keydown away from the row) and `SessionMenuTrigger` (the `sessionActionButton` ellipsis button, ref-forwarding so Radix `asChild` keeps owning focus and ARIA). `WebShellSidebar` uses both for its desktop default and recent action groups; `ManagedSessionNavigationRow` uses the slot, and the sidebar form of `ManagedSessionActions` uses the trigger.

Menu contents, item permissions, disabled states, accessible names and the menu container stay with each consumer: Daemon keeps its inline pin/rename/export/delete buttons, portal styling and touch Action Sheet branch; Managed keeps its lifecycle capability gating and session-scoped accessible name. Two deliberate alignments: the Managed slot now also stops double-click (nothing upstream of the Managed row consumes it), and the Daemon trigger icon gains `aria-hidden` like the Managed one (the button already carries the accessible name). The touch Action Sheet, long-press, row frame, workspace sections and search are untouched.

Acceptance for this increment: on both entries, hovering a row reveals the same trigger shape; clicking or keyboard-activating it opens the consumer's own menu without selecting the row; Escape closes it and returns focus; touch activation keeps each consumer's existing path (Daemon Action Sheet, Managed dropdown). Unit coverage pins the slot's gesture isolation and the trigger's ref/ARIA forwarding; the Managed host dependency boundary must still pass.

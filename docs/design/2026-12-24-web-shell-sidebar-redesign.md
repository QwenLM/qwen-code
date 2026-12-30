# Web Shell sidebar navigation and footer

[English](2026-12-24-web-shell-sidebar-redesign.md) | [简体中文](2026-12-24-web-shell-sidebar-redesign.zh-CN.md)

## Problem and scope

The desktop rail splits navigation, settings and the sidebar toggle across two columns. A host can add footer items but has little control over the arrangement. During collapse, hiding the session list immediately leaves a blank strip. Applying the icon-only styles while the list fades can also stack the characters of “新建会话” vertically. Every change in chat width currently updates the entire shell just to decide whether the environment panel fits.

Keep the dual-column desktop layout, existing routes and saved widths. The phone navigation sheet and the single-column sidebar retain their own controls. This change requires no daemon, storage or protocol migration.

## Layout and interaction

- Keep the toggle in the 53px header of the 56px rail. Align the collapsed header with the chat header. Keep Home and the main destinations below it. When the rail runs out of height, a count button opens the remaining destinations in More.
- Span the expanded footer across both columns. Its brand row opens More. The collapsed rail uses one brand button for the same menu. Place enabled settings, views, local files, computer connection, appearance and version information there. Keep update and connection controls mounted outside the popover so closing it preserves their state. Settings placement in More was later superseded by [sidebar-settings-s71](sidebar-settings-s71.md): the rail gear owns Settings and More omits the duplicate entry.
- When resource readings are enabled and available, show load, memory and disk values with bars above the footer. On the collapsed rail, stack warnings and readings above the brand button. Warnings remain available with pinned readings off. Retain accessible names and inspection actions.

## Host integration

Each optional `sidebar.footer.slots` entry accepts a React node or a function of no arguments returning one. Existing item lists and custom actions remain in effect.

| Slot         | Placement                                                                      |
| ------------ | ------------------------------------------------------------------------------ |
| `above`      | Above the expanded brand row. Falls back to `footer.render` when empty.        |
| `primary`    | Content of the expanded More button in place of the brand, status and version. |
| `actions`    | Independent actions at the end of the expanded row.                            |
| `railFooter` | Content of the collapsed More button in place of the brand mark.               |
| `moreExtra`  | Inside More, before the version information.                                   |

Keep `primary` and `railFooter` non-interactive because the shell owns the buttons. Use `actions` or `moreExtra` for separate controls.

## Motion and performance

Animate the outer width for 180ms. Clip the session column at its expanded width and fade it over 160ms. Scope icon-only rules to the single-column layout. Browsers supporting discrete display transitions keep the column rendered through collapse. Other browsers can hide it immediately. Reduced motion skips these transitions.

Observe the chat body only while the environment panel is open. Store whether the panel fits and update that decision only when the available width crosses the docking threshold. A new threshold starts a fresh measurement because the first layout after a toggle may still have the previous width. The browser still lays out the chat as it grows or shrinks.

## Verification and acceptance

1. Toggle with the mouse and Cmd/Ctrl+B. The button stays fixed, the Chinese New session row keeps its size mid-transition, and the draft, focus path and route survive. Check reduced motion and the Home preview.
2. Compare script time across repeated toggles with the same production fixture and viewport. Check that a docked environment panel stays available after collapse and responds to window resizing.
3. Check both themes, a short desktop window and a phone drawer. Verify that settings and overflow items remain reachable, resource readings open details, custom content appears in the requested slots, and closing More preserves connection state.

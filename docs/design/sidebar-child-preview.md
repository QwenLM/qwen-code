# Sidebar child session preview

[English](sidebar-child-preview.md) | [简体中文](sidebar-child-preview.zh-CN.md)

## Problem and scope

Root pagination does not bound child rows. Opening one child can push other roots 54 rows away. Limit navigation space without changing the daemon, archiving sessions, adding settings or changing the fleet panel.

## Design

- `sessionTree.ts` selects five children (three for touch) before rendering and bulk selection. Reserve active and editing rows, then prefer approval, input, errors, live work and unread results. Break ties by list order and preserve relative order including PR stacks to minimize movement.
- `useSessionTree.ts` keeps full disclosure per parent in memory only. Closing a parent resets it. Search bypasses the limit; the existing persisted parent preference remains independent.
- `SessionTreeControls.tsx`, `WorkspaceSection.tsx` and `WebShellSidebar.tsx` share a separate disclosure button after the last child. Show the leading status count against the loaded total in the collapsed badge and summarize hidden work at the button. Counts are local to the loaded group, not server totals.

## Acceptance

Verify 54 children with two running: 5/3 visible and 49/51 hidden, all reachable, collapse restores preview. Check small groups, search, active and editing rows, status priority, keyboard and touch. No open decisions.

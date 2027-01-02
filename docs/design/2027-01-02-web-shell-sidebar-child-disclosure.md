# Web Shell sidebar child-session disclosure

[English](2027-01-02-web-shell-sidebar-child-disclosure.md) | [简体中文](2027-01-02-web-shell-sidebar-child-disclosure.zh-CN.md)

## Problem and scope

A parent session can have dozens or hundreds of child sessions. The sidebar currently previews a bounded set, but clicking the child disclosure changes directly from the preview to every loaded child. A large family therefore consumes the whole navigation surface and makes the disclosure difficult to reach again.

This change keeps the behavior local to the Web Shell sidebar. It does not change the daemon protocol, session catalog requests, server pagination, archiving, or user settings.

## Goals

- Keep the first child preview bounded at five rows on desktop and three rows on touch surfaces.
- Reveal additional loaded children in the existing ten-row increments instead of mounting all remaining children at once.
- Keep children that need attention, the active child, the editing row, the focused row, and an open row-menu anchor reachable within each bounded preview.
- Let users return an expanded family to its bounded preview without first showing every child.
- Keep the current parent-tree expansion preference separate from the temporary child preview count.
- Preserve focus, disclosure scroll handling, search-forced expansion, scheduled-task groups, Working folds, selection, and PR-stack ordering.

## Current state

`sessionTree.ts` selects the initial child preview and emits a disclosure after the last visible child. `useSessionTree.ts` stores `showAllParentIds` in memory, so one click exposes all loaded children for a parent. `SessionTreeControls.tsx` renders the disclosure and owns its focus/scroll reconciliation. `WorkspaceSection.tsx` and `WebShellSidebar.tsx` build the same tree for secondary and primary surfaces respectively.

## Proposed solution

### Incremental child preview

Replace the per-parent boolean full-disclosure state with an in-memory `Map` of requested visible child counts. The initial limit remains five or three. Each disclosure click advances the requested count by `Math.min(SIDEBAR_SESSION_EXPAND_STEP, attention.length || hidden.length)` — at most ten; when hidden attention items exist the batch ends at the end of that attention queue (capped at ten), and otherwise it reveals up to ten ordinary children — so pending work is revealed before ordinary history is mixed in. The current pinned/attention selection still applies inside the requested bound, so a focused or active child remains reachable without making a large family unbounded. When a click reveals the last hidden children, the parent records an unbounded requested count so a fully revealed family stays expanded as later children arrive while the disclosure remains mounted (until the user resets or collapses it, or the family is searched or shrinks back to the base preview).

The disclosure remains rendered while any child is hidden or while the user has increased the requested count beyond the base/pinned bound. Its controls are:

- a primary `Show N more` action (with the highest-priority hidden status summary when present) while children remain hidden, which becomes `Collapse` once all loaded children are visible;
- a secondary `Collapse` action beside `Show N more` whenever the family has already expanded beyond the base preview and still has hidden children.

`Collapse` resets only the child preview count to the default bounded preview and keeps keyboard focus on the primary disclosure button. Clicking the parent tree toggle still collapses the whole family and clears its temporary child preview.

Search continues to bypass child limiting, and the temporary count is reset when the storage surface changes, the family is no longer present, or the family is explicitly collapsed.

### Attention priority

The existing status ranking remains bounded: approval, input, continuation, error, running, unread, then ordinary children. The implementation also recognizes `needsContinuation` in the same way as the sidebar row status. Attention rows are preferred for the bounded selection but do not bypass the preview limit without a navigation/focus pin.

No separate “completed” bucket is introduced because the session summary does not provide a reliable completed-state discriminator for every loaded child. The incremental disclosure is the safe first-layer control for large histories.

### Per-family reset

Keep the reset action next to the child disclosure. When a family has been expanded beyond its bounded preview while more children remain hidden, the second `Collapse` action removes only that parent’s temporary child preview count and returns the family to the desktop five-row or touch three-row preview. When all loaded children are visible, the disclosure’s primary action becomes `Collapse` and performs the same reset. The parent tree toggle remains responsible for collapsing the whole family.

This keeps the reset reachable without adding persistent sidebar chrome, a global batch action, or a new display-menu entry. Other parent families, workspace expansion, Working-fold state, and server pagination are unchanged.

## Files affected

- `packages/web-shell/client/components/sidebar/sessionTree.ts`
- `packages/web-shell/client/components/sidebar/useSessionTree.ts`
- `packages/web-shell/client/components/sidebar/SessionTreeControls.tsx`
- `packages/web-shell/client/components/sidebar/sessionTree.test.ts`
- `packages/web-shell/client/components/sidebar/useSessionTree.child-batch.test.tsx`
- `packages/web-shell/client/components/sidebar/WebShellSidebar.session-tree.test.tsx`
- `packages/web-shell/client/components/sidebar/WebShellSidebar.css.test.ts`
- `packages/web-shell/client/components/sidebar/WebShellSidebar.module.css`
- `packages/web-shell/client/e2e/web-shell.session-tree.spec.ts`
- `docs/design/2027-01-02-web-shell-sidebar-child-disclosure.md`
- `docs/design/2027-01-02-web-shell-sidebar-child-disclosure.zh-CN.md`

## Scope boundaries

- Do not add a new sidebar setting.
- Do not change `ActivityDateSessions`, daemon APIs, SDK types, server pagination, or session catalog storage.
- Do not add virtual scrolling in this slice; the bounded reveal prevents the large one-click mount that motivated the change.
- Do not make all attention rows unbounded; preview limits remain navigation safeguards.
- Do not persist incremental child counts in localStorage.

## Risks and mitigations

- **Focus loss when the disclosure changes state:** retain the existing stable disclosure key and focus/scroll reconciliation; add unit coverage for intermediate expansion and reset.
- **Active child hidden by a bounded batch:** retain the existing pinned-row selection and test an active child near the end of a large family.
- **Search or scheduled groups bypassing the new state:** keep search's unlimited child path and the `withScheduledTaskRoots` wrapper unchanged except for controller forwarding.
- **Selection including hidden children:** keep slicing in `buildSessionTree` before render and selection receives only displayed rows.
- **Touch controls overlap:** keep the disclosure and reset in one flex row across both `.mobileOpen` and `@media (pointer: coarse)`, allow the main action to shrink, and reserve the reset button’s touch target and trailing inset. Validate at 390px and 320px widths and with RTL/CSS tests.

## Validation plan

- Run focused unit tests for `sessionTree`, `useSessionTree.child-batch`, `useSessionTree.child-preview`, `WebShellSidebar.session-tree`, `WorkspaceSection.session-tree`, `WebShellSidebar.css.test.ts`, and `WebShellSidebar.rtl.css.test.ts`.
- Run Web Shell lint, format check, typecheck, build, and the focused browser session-tree E2E in desktop and touch projects.
- Exercise a parent with more than one hundred children, two active/attention children, intermediate reveal, preview reset, keyboard focus, search, selection, and a second family.
- Inspect the final diff and verify that no daemon, SDK, or server files changed.

## Acceptance criteria

- A family with 103 loaded children shows 5 children on desktop and 3 on touch after opening.
- Each disclosure click reveals at most ten additional children; when hidden attention items exist the batch stops at the end of that attention queue (still capped at ten), otherwise it reveals up to ten ordinary children or all remaining children when fewer remain.
- A fully revealed family keeps showing newly loaded children (and remains collapsible) instead of dropping back to a partial batch while it stays expanded beyond the base preview and is not searched or collapsed.
- The disclosure can reset from an intermediate count to the bounded preview, while the parent remains expanded.
- Active, editing, focused, menu-anchor, approval, input, continuation, error, running, and unread children follow the existing bounded priority rules.
- Search still reveals all matching child rows and does not persist parent expansion.
- Existing workspace and parent collapse behavior, selection, scheduled groups, Working folds, and stack ordering remain intact.

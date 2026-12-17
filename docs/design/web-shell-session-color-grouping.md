# Web Shell session color groups and asynchronous group menu

[English](web-shell-session-color-grouping.md) | [简体中文](web-shell-session-color-grouping.zh-CN.md)

## Problem

The primary sidebar creates quick-color sections from `session.color`, but a non-primary `WorkspaceSection` groups sessions only by `groupId`. A successful color assignment also clears `groupId`, so the secondary view leaves the session under Ungrouped even though the color persists.

The group picker has a separate lifecycle race. Its opener awaits the workspace group catalog while using a Radix dropdown item as the anchor. Selection closes and eventually unmounts that item. If the catalog arrives afterward, the `isConnected` guard returns without creating the picker.

## Goals and scope

- Render the same six preset color sections in primary and non-primary workspace lists.
- Open the picker after a delayed catalog response without changing its existing placement, actions, or keyboard behavior.
- Preserve named groups, Ungrouped, pinned sessions, scheduled tasks, search, trust checks, and the daemon organization schema.
- Do not add host-specific behavior, public package APIs, new colors, or another menu implementation.

## Design

### Shared color partitioning

A package-private helper owns the preset palette and partitions searched sessions into non-empty color sections in palette order plus the remaining sessions in their original relative order.

Both sidebar paths call this helper before named-group and scheduled-task partitioning. The primary path keeps its existing section projection. `WorkspaceSection` adds color sessions to its assigned set and renders the resulting sections with the existing `SessionGroupSection`, including its collapse state and preview limit. Ungrouped continues to use the existing pinned-filtered visible list so its membership semantics do not change.

### Stable asynchronous menu opening

Read the dropdown item rectangle and capture the current More trigger before awaiting the group catalog. After the response, use the More trigger for connectivity validation so a detached dropdown item no longer cancels the picker; removing the underlying session row still cancels it. When the More trigger survives, re-measure its live rectangle so scrolling or resizing during the request does not leave the picker at stale coordinates. Retain the captured rectangle and original anchor as fallbacks when no live More trigger is available.

Track the catalog request as an opening state for the collapsed-sidebar close guard. Clear this state on success, failure, and every early return. The existing permission recheck, error handling, focus behavior, and outside dismissal remain unchanged.

A desktop picker open, an ActionSheet open or close, and a touch catalog load all advance the same request generation. Only the latest generation can replace the shared catalog, open a picker, report an error, or clear pending state; older completions are discarded. This covers both touch A-slow/B-fast requests and a delayed desktop response that resolves after a hybrid long-press opens another session's ActionSheet. The opening flag is cleared only for that same generation, so an older completion cannot unprotect a newer pending request. A broader cancellation system is not required.

Every ActionSheet dismissal path invalidates pending group-catalog work. For the collapsed switcher, hover-out still waits for a pending group-menu load, while explicit Escape or outside dismissal closes the switcher and invalidates that load; existing picker and search dismissal guards are unchanged.

## Decisions and rationale

- Reuse the daemon `color` and `groupId` contract instead of translating colors into named groups.
- Share only color partitioning, not the whole sidebar projection, to avoid rewriting unrelated primary behavior.
- Reuse existing group-section UI and translations rather than adding parallel styles.
- Avoid timers and preventing the parent menu from closing; neither addresses the actual lifetime mismatch.
- Do not introduce request caching or a broader request-cancellation system in this focused fix.

## Validation and acceptance

- Unit tests cover palette order, color precedence, disabled organization, invalid colors, and stable remaining-session order.
- Component tests cover secondary color sections, named groups, pinned and searched member preservation, and Ungrouped exclusion. Existing scheduled-task, readOnly, and channel projections remain unchanged by the partitioning code, but their new color combinations are not claimed as directly covered.
- A deferred catalog test detaches the original dropdown item before resolution and verifies that the picker still opens at the saved position. A removed More trigger still suppresses a stale picker. Desktop A-slow/B-fast coverage, touch resolve/reject races, and a hybrid desktop-to-ActionSheet race prove that older catalogs and errors cannot replace the current shared state and that the final mutation still targets the newer session.
- Rejection tests distinguish older and latest failures, and a collapsed-sidebar test keeps the switcher open while the catalog is pending.
- Focused tests, Web Shell package tests, type checking, and production build must pass.
- Browser acceptance assigns a color in a non-primary workspace and confirms its section before and after reload. It also delays the group-catalog request and confirms that the picker appears and remains usable.

## Risks and open questions

The extra color partition must not reorder non-color sessions or drop pinned members from section counts. The More-trigger check must continue to suppress a picker whose session row disappeared, and ActionSheet intents must invalidate pending work from the other input mode so a late response cannot open or populate a stale picker. No open protocol or product questions remain.

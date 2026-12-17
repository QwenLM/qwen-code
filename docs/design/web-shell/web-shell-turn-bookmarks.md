# Web Shell turn bookmarks

[English](web-shell-turn-bookmarks.md) | [简体中文](web-shell-turn-bookmarks.zh-CN.md)

## Goals and scope

Add single-session turn bookmarks on top of Web Shell timeline chapters (`docs/design/web-shell/web-shell-turn-chapters.md`). Bookmarks anchor to stable persisted `turnId` values rather than dynamic chapters, persist in a session sidecar on the daemon so refreshes and multiple clients stay synchronized, and support immediate one-click toggle without custom note dialogs or cross-session bookmark directories.

## Persistence and daemon API

Store bookmarks per session next to the transcript at `<chatsDir>/<sessionId>.bookmarks.json` with schema `{ version: 1, bookmarks: Array<{ turnId: string; createdAt: string }> }`. Bound reads to 256 KiB and cap each session at 500 unique bookmarks; use symlink-safe no-follow reads and atomic `0o600` writes, and remove the sidecar file when the last bookmark is removed. Move, reconcile, and clean up the bookmark sidecar alongside the session transcript during archive, unarchive, move, conflict resolution, and deletion.

When the Web Shell refreshes the turn-index head (`GET /session/:id/turn-index` or `GET /workspaces/:workspace/session/:id/turn-index` with `includeBookmarks=1` and no `start` offset), resolve valid persisted bookmarks against the current snapshot's visible `navigationTurns` in the same transcript pass and return them in ascending `ordinal` order as `bookmarks: DaemonSessionTurnBookmark[]` (`turnId`, `ordinal`, `label`, optional `timestamp`, `createdAt`). Deleted or rewound `turnId` entries are omitted automatically. Returning an explicit `bookmarks` array (including `[]`) also signals bookmark support to the client without adding a separate capability flag.

Add four idempotent mutation routes, each gated by `mutate()` first in the middleware chain and scoped to the resolved workspace runtime with per-session serialization and archive coordination (never falling back to the primary runtime):

- `PUT /session/:id/bookmarks/:turnId` and `PUT /workspaces/:workspace/session/:id/bookmarks/:turnId`: flush the live session transcript when active, validate that `turnId` exists in the session's visible turns (404 `turn_not_found` otherwise), enforce the 500-bookmark cap (409 `session_bookmark_limit_exceeded`), persist idempotently without overwriting an existing `createdAt`, and return `200 { bookmarks }`.
- `DELETE /session/:id/bookmarks/:turnId` and `DELETE /workspaces/:workspace/session/:id/bookmarks/:turnId`: remove `turnId` idempotently and return `200 { bookmarks }`.

Expose `addSessionTurnBookmark` / `removeSessionTurnBookmark` on `DaemonClient` and `WorkspaceDaemonClient`, `addTurnBookmark` / `removeTurnBookmark` on `DaemonSessionClient`, and `includeBookmarks` / `bookmarks` on the turn-index SDK types.

## Rail styling and interaction (Plan A: amber micro-dot)

Preserve the left rail's `8px` edge-to-edge gap, `10px` single-turn row height, `18px` collapsed chapter row height, left alignment, magnetic hover wave, RTL mirroring, and `prefers-reduced-motion` behavior. Define scoped Light (`#d97706`) and Dark (`#f59e0b`) amber tokens (`--timeline-bookmark`, `--timeline-bookmark-soft`, `--timeline-bookmark-pill-bg`) for both the Web Shell root and portal root.

- **Single-turn bookmarked mark**: keep the `8 × 2px` rounded bar flush at inline-start in soft amber, followed by a `2px` gap and a `3 × 3px` amber dot. When current, strengthen to `10 × 2.5px` in full amber. Transition bar `width` (`8px` to `22px`, with `17.6 / 12.8 / 9.6px` neighbor wave widths) rather than `scaleX` so the trailing dot translates without distorting into an oval.
- **Collapsed chapter with bookmarks**: keep the 3-bar staggered stack (`10 / 8 / 6 × 2px`, `2px` inner gap) without auto-expanding the chapter. Tint the first bar amber and append the `3px` amber dot at its trailing edge; bars 2 and 3 remain gray. On hover, focus, or popover open, fan out as usual (`22 / 17 / 12px`, `3px` gap) and brighten bar 1 and the dot to full amber.
- **Toggle entries (optimistic, coalesced per `turnId`, rollback + toast on error)**:
  - Conversation stream (primary): a `14px` `Bookmark` icon button at the trailing edge of user message actions (`MessageTimestamp`). Hollow on hover/focus when unbookmarked; solid amber and persistently visible at rest when bookmarked.
  - Chapter preview popover (secondary): a per-row `Bookmark` icon button (persisting when bookmarked, revealed on hover/focus when unbookmarked) that calls `stopPropagation()` to toggle without jumping. When a chapter contains bookmarks, show a clickable amber filter pill (`[Bookmark] N`) next to the turn-count badge to filter the popover list to bookmarked turns only.
  - Rail keyboard shortcut: pressing `B` while a single-turn rail button has focus toggles its bookmark and announces the change via an `aria-live="polite"` region.
- **Single-turn tooltip and cross-chapter bookmarks overview**:
  - Keep single-turn `TooltipContent` non-interactive (`pointer-events: none`), prepending a `12px` solid amber `Bookmark` icon inline before the title for bookmarked turns.
  - Mount `TurnBookmarksPopover` alongside the search action in the rail bottom action group (and narrow-viewport action slot) only when the session has at least one bookmark. Clicking the amber icon button with its count badge (`tabular-nums`, `99+` cap) opens an aligned popover (`min(320px, calc(100vw - 2rem))`, `14px` radius) listing bookmarks grouped by chapter when multiple chapters exist (flat otherwise), supporting direct `selectOrdinal` navigation and one-click removal.

## Verification

- Core unit tests: sidecar round-trip, deduplication, cap enforcement, symlink/oversize rejection, empty-file cleanup, archive/unarchive/move/delete/conflict lifecycle in `SessionService`, and bookmark resolution/deleted-turn pruning in `SessionTranscriptReader.readTurnIndexPage`.
- Daemon route tests: default and workspace-qualified `PUT`/`DELETE` routes, untrusted secondary rejection, 404 on unknown `turnId`, 409 on cap overflow, idempotent repeated `PUT`/`DELETE`, concurrent writes, and route-table parity.
- SDK and Web Shell tests: public surface exports, store optimistic toggle, per-turn request coalescing, failure rollback, reconnect/deletion sync, rail amber dot and chapter filter rendering, `B` shortcut, `TurnBookmarksPopover` grouping/jump/remove, `MessageTimestamp` persistent bookmarked state, i18n parity across all five locales, and browser E2E verification.

# Web Shell turn chapters

[English](web-shell-turn-chapters.md) | [简体中文](web-shell-turn-chapters.zh-CN.md)

## Chapter directory

Build chapters from the same visible turn order and snapshot as the newest turn-index page. A change in calendar date in the browser's IANA time zone or an elapsed gap of at least 16 hours starts a new segment. Untimed turns retain their position and the next timed turn is compared with the last known time. Divide each segment into the fewest chapters of at most 24 turns, distributing any remainder to the first chapters. For example, 25 turns become 13 and 12. Chapters in the final segment stay open until another segment begins.

The Web Shell requests a directory with `chapterTimeZone` when it refreshes the navigation rail. Each chapter carries its exclusive ordinal range, its first and last turn IDs, its time range when available, and whether it is closed. The transcript reader keeps start times in its navigation metadata. Older cached projections can recover missing timestamps from user turn records. Conversation search and history pagination use plain turn-index pages. An unrecognized zone returns a plain turn-index page. The browser loads previews through the existing bounded turn-index cache.

## Rail and selection

Keep the single-turn horizontal marks at 8 by 2 CSS pixels. When all turns fit, show a mark per turn. When space is limited, show marks for the current chapter and a 3-bar staggered stack (10, 8, and 6 by 2 CSS pixels with rounded corners, tapering opacity, and a 2 pixel inner gap for a 10 pixel total height) for every collapsed chapter, flush with the single-turn marks and without a side vertical line. All adjacent marks have an 8 pixel edge-to-edge gap, including at a transition between chapters and single turns. The chapter stack uses the single-turn mark's colors, fans out (to 22, 17, and 12 pixels with a 3 pixel gap) and brightens on hover, focus, or while its popover is open, and participates in the adjacent hover wave. Preserve the existing scrollable rail, theme, keyboard navigation, narrow layout behavior and single-turn fallback.

Keep individual marks when the stacks would take up as much space as the flat list. Hover a chapter mark, tap it, or use Enter, Space or the arrow pointing toward the preview to open the popover. It aligns with single-turn preview cards and shows the chapter's title or date heading, time range, turn count badge, and turn previews. A mouse click on a chapter mark selects the first turn and activating a preview selects that turn. Preserve keyboard focus on the corresponding rail row when a focused chapter expands. Both selection paths use the existing `selectOrdinal` history loader, transcript anchor and message scroll.

## Titles

On first preview of a closed chapter, request its title from the session's owning runtime. The daemon verifies the range against the current chapter directory and reads bounded visible user and final-reply excerpts from that snapshot. The owning session uses its configured fast model in a single tool-free structured side query. Apply the usual output language preference and sanitize the title. Bound the daemon cache by session and chapter IDs and an input fingerprint, and coalesce simultaneous requests. Use the time-range heading while pending, on failure, or when the runtime cannot generate a title.

## Verification

Cover midnight, exactly 16 elapsed hours, 25 turns, missing times, legacy caches, and closed versus open segments. In a browser, check the compact marks and the 3-bar collapsed chapter stack before and during hover, then select a non-first turn from a chapter card before that turn's transcript is loaded. Confirm the request anchors to that exact turn and the row appears in the history viewport. Test repeat title requests, fast-model failure and stale chapter ranges after a history rewrite.

# Web Shell Quick Recap

[English](web-shell-quick-recap.md) | [简体中文](web-shell-quick-recap.zh-CN.md)

## Problem and scope

Reading a long running chat should not require a model recap or scrolling. Offer an explicit daemon chat header action, independent of automatic hints and `/recap`. No return listener, Managed, overview, backend, history writes, wakeups or network calls.

## Design

`App.tsx` gates `QuickRecap` on the active loaded session and keys its shared popover by session. A workspace runtime stop keeps the entry available with the stopped state instead of hiding it. Only the open body subscribes to the existing projected messages. Quote the latest ordinary user request and latest settled top-level assistant text as bounded plain text in a compact 320px-wide popover with at most three lines per excerpt, not verified claims. Show runtime and approval state independently of the excerpts, and recent tool activity without arguments or results. Never derive PR or CI status.

Reuse `session-reading.ts` and `useRecentSession.ts`: a scoped bottom snapshot with a durable tail record can establish a lower bound; trailing local recap rows are skipped when reading that tail, and trailing streaming or recap rows are skipped before suffix matching. When live messages lack persisted record ids, recover the boundary only from a unique trailing-message match against the same localized, filtered replay projection; compare tool groups by call identity, and treat a contiguous boundary span sharing one record id as a single boundary. Ambiguous matches stay unattributed. Freeze evidence from loaded records on return, before dropping the preview; later streaming must not inflate the interval. Count only recognizable new replies, including voice and peer-echo sources but excluding local commands, agent posts, relays, nested calls and background turns; background-turn tool activity is also excluded from recent progress and never merges into a foreground tool group. A local human `@agent` prompt and an attachment-only prompt are ordinary requests. Missing, evicted, ambiguous or off-bottom evidence means recent progress only. Do not load history for recap.

## Acceptance and open questions

Check synthetic rows, streaming, approval, session isolation, missing and matching boundaries and all five catalogs. Compare desktop and phone browser renders and count requests across open and close. No open decisions; visibility-only returns without a snapshot remain unattributed.

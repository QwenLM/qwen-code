# Refreshing Managed sidebar attention (D2)

[English](managed-background-attention.md) | [简体中文](managed-background-attention.zh-CN.md)

## Problem

[D1](managed-sidebar-attention.md) preserves list-only flags across detail reads. A background turn can gain or lose a request without changing `updatedAt`. The final detail read used to stop polling with the old flag still set.

## Decision

Use the visible sidebar’s existing three-second poll. Keep detail reads for running sessions only. Recheck running or still flagged background rows with at most one 50-row `sessions/query` page per tick, rotating among their last confirmed pages. Only [the list projection](managed-session-attention.md) filters for the root owner and excludes admitted decisions; Action batches and terminal phases are not substitutes.

The selected session owns its detail reads even when another host surface is visible. If the list reports completion first, request a confirming detail only for a running row excluded from regular polling by search.

An insert or restore can push a loaded row past the end of its page. If a watched row is absent and sorts after the new tail by descending `(createdAt, sessionId)`, use the server’s opaque `nextCursor` once on that page’s next turn. Skip blank cursors and pages already in rotation. A matching row establishes its new location. A failed or empty probe leaves the last confirmed location intact; check that page again before retrying. Never follow the probe’s own continuation. This bounds each lookup to one adjacent page without taking another page’s turn. A row displaced farther may need a normal list refresh.

Patch only explicit booleans for the same session, creation key, agent, workspace and archive scope in both catalogs. Ignore failed, missing, older and superseded results. Track each loaded row’s page cursor and last list version (`updatedAt`, then `lastSequence` when available) separately from detail freshness, since either endpoint can lag. A partial background read is not a replacement of the catalog; a normal list load still owns membership, permissions and pagination. Do not reset search, selection or drafts. No changes to Java, Daemon, Fleet or Inbox.

## Acceptance

With either a local or personal workspace in front, verify appearance, coexistence and removal at equal timestamps, recovery after a failed terminal refresh and no further requests once settled. Exercise both sidebar modes, visibility changes, pagination, stale responses and unchanged renders with isolated providers. Compare row 50 staying put with row 50 moving to position 51. The latter must retain its badge on the first miss, clear on explicit `false` from the adjacent page and stop polling. Check that repeated cursors, misses and denials neither start a history scan nor disrupt Load more.

# Sort sessions by creation time

[English](session-created-at-sort.md) | [简体中文](session-created-at-sort.zh-CN.md)

## Problem and scope

All three sidebar orders move older sessions when a turn starts. Offer a stable order without changing API defaults, pinning, storage formats or animations.

## Contract

Serve and the SDK expose `session_created_at_sort`. Web Shell offers `sortBy=createdAt` only with this capability. Otherwise, use `recencyAt` when available and `updatedAt` otherwise. Reset uses the same default. Preserve the saved preference across daemon changes.

Sort the full selection before pagination. Use descending creation time, zero for invalid or absent times, then session identity. Keep pins first in organized lists. Use the same key for cursors and bind cursors and ETag cache keys to the sort. Identical response bodies may share an ETag. Do not use modification-time shortcuts or hydrate prompt history or recency just to sort. When merging a live row with its persisted record, keep the earlier valid creation time. The persisted anchor is the transcript's first record, and a session created but never prompted writes that record on its first turn, later than the bridge registered the session.

Known limitation: no creation anchor is stored at registration. A never-prompted session has no transcript and is absent from a cold catalog; after a daemon restart its row settles on the first-record anchor and stays there. The anchor therefore shifts once across a restart for a session whose first turn ran in an earlier daemon run, and never shifts again.

## Acceptance

Verify tied and missing timestamps, live and persisted rows, and mixed pins across pages. Reject cursors from another order. Advance activity and check that live indicators update without moving rows. Include a session whose first transcript record is later than its registration: its first turn must not move it. Check merged workspaces, date groups, preference persistence and fallback on older servers.

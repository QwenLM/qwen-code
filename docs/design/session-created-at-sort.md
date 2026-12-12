# Sort sessions by creation time

[English](session-created-at-sort.md) | [简体中文](session-created-at-sort.zh-CN.md)

## Problem and scope

All three sidebar orders move older sessions when a turn starts. Offer a stable order without changing API defaults, pinning, storage formats or animations.

## Contract

Serve and the SDK expose `session_created_at_sort`. Web Shell offers `sortBy=createdAt` only with this capability. Otherwise, use `recencyAt` when available and `updatedAt` otherwise. Reset uses the same default. Preserve the saved preference across daemon changes.

Sort the full selection before pagination. Use descending creation time, zero for invalid or absent times, then session identity. Keep pins first in organized lists. Use the same key for cursors and bind cursors and ETag cache keys to the sort. Identical response bodies may share an ETag. Do not use modification-time shortcuts or hydrate prompt history or recency just to sort. Prefer persisted creation time over live registration time when merging.

## Acceptance

Verify tied and missing timestamps, live and persisted rows, and mixed pins across pages. Reject cursors from another order. Advance activity and check that live indicators update without moving rows. Check merged workspaces, date groups, preference persistence and fallback on older servers.

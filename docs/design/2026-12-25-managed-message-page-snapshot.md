# Managed history page snapshots

[English](2026-12-25-managed-message-page-snapshot.md) | [简体中文](2026-12-25-managed-message-page-snapshot.zh-CN.md)

## Failure and scope

H2 `REPEATABLE_READ` opens tables on first access. The public session lookup already reads `ma_event_stream`. A subsequent projection commit can update an existing item without changing its first sequence. One candidate still yields one row, but `last_sequence=11` exceeds the reader's `covered_sequence=10`. The shared exception alone does not distinguish this from a missing row.

## Decision

Only for H2 history pages, open `ma_message`, `ma_resource` and `ma_public_event` in the initial session lookup using false left joins. These preserve the session row even for empty histories and return no payload. Waiting until the progress query leaves a race. Keep the public tenant/session filter, mapper, 404 precedence, cursor, byte budget and consistency checks. No retry, writer change or MySQL isolation change.

## Acceptance and risk

Commit both updates in a second transaction after the session lookup. Require the old item and progress together, then both new values in a fresh transaction. Persisting an item ahead of progress must still fail. Run paging tests on H2 and MySQL 8.4. H2 snapshot behavior depends on its query engine; retain the interleaving test across upgrades.

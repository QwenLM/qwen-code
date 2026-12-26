# Managed history page snapshots

[English](2026-12-25-managed-message-page-snapshot.md) | [简体中文](2026-12-25-managed-message-page-snapshot.zh-CN.md)

## Failure and scope

H2 `REPEATABLE_READ` opens tables on first access. The history page's session lookup already reads `ma_event_stream`. A subsequent projection commit can update an existing item without changing its first sequence. One candidate still yields one row, but `last_sequence=11` exceeds the reader's `covered_sequence=10`. The shared exception alone does not distinguish this from a missing row. The public message page and the ACP handoff page read the same projection after that lookup, so both need the history-page tables in its snapshot.

## Decision

Only for H2 history pages, open `ma_message`, `ma_resource`, `ma_public_event` and `ma_turn` in the initial session lookup using false left joins. These preserve the session row even for empty histories and return no payload. Waiting until the progress query or a later page statement leaves a race. Keep the public tenant/session filter, mapper, 404 precedence, cursor, byte budget and consistency checks. Other session lookups and non-H2 SQL stay unchanged. No retry, writer change or MySQL isolation change.

## Acceptance and risk

Commit the item, its body resource, the public event, the active Turn and progress together in a second transaction after the session lookup. Require the old item, body, event, active Turn and progress as one page, then the new values in a fresh transaction. Persisting an item ahead of progress must still fail. Keep the false-join checkpoint in the SQL shape assertions and verify non-H2 and non-history lookups omit the joins. Cover both first-page and cursor-page interleaving. Run paging and handoff tests on H2 and MySQL 8.4. H2 snapshot behavior depends on its query engine; retain the interleaving tests across upgrades.

# Incremental legacy memory catalogs

[English](memory-catalog-updates.md) | [简体中文](memory-catalog-updates.zh-CN.md)

## Problem and scope

[Stable snapshots](stable-memory-catalog-snapshots.md) avoid repeating an unchanged catalog. #21423 adds incremental updates for legacy chat. Per-index file limits still let several large scopes fill the first request. A fixed limit of eight updates also caused small edits to resend the entire catalog while earlier snapshots stayed in the prompt.

## Design

Limit each generated snapshot to 4,096 estimated tokens across user, project and team indexes, including the reminder and snapshot header. Keep complete rows in their original order. Reserve space for headings and warnings, then select pinned rows first and take turns among scopes in rank order. A partial view points to the indexes and topic files. If the surrounding text alone exceeds the limit, send just the enclosed notice. The same selection applies to one-shot requests and external agents. Disk files, ranking and independent topic retrieval stay unchanged.

For a partial view, store a digest of the source entry paths per scope, ignoring order and description text. Recognize a reorder by that digest plus every recorded row and index warning still appearing verbatim in the source, so a resumed session keeps its selection even when the new ranking would select different rows. An edit to a row the budget hides then cannot stale the digest, while a rewritten visible row, a new path or a changed warning still sends. Compare visible entries by index heading and encoded relative path. The ordered headings identify the roots in the rendered scopes. Reject ambiguous roots or keys. Entry order alone adds nothing.

A generated truncation or scan warning can change when a description shrinks or an unseen file leaves the scan. Replace the entire warning under its index heading, even when no visible entry changed. Replay applies the replacement before the next comparison. A warning appearing, disappearing, moving, becoming ambiguous, or sharing its index with a second warning still requires a full snapshot. Compare all other text exactly.

Append a marked, versioned update linked to the preceding block by its text digest. Each heading groups replacement entries and removals from the visible index. Removal never deletes a file. Keep index data inside the reminder envelope. The model applies updates in order after the latest full snapshot.

Use the same reconstruction for live requests and resumed transcripts. Retain the existing record subtype and suppression marker. Ignore broken chains on projection and reseed from the current authorized catalog. Start another snapshot on changed structure, an empty reset, an update as expensive as a snapshot, or an update that would push the current chain over 8,192 estimated tokens. Temporary recovery uses a bounded request-only catalog.

Keep at most 8,192 estimated tokens across all marked catalog blocks in a request. Preserve the existing prefix while it fits. On overflow, keep the newest complete chains that fit and omit only older marked blocks from the request. A legacy chain too large to fit needs a new snapshot. Removing a prefix block can invalidate cached input at that boundary. The saved conversation and ordinary messages remain intact. On root revocation, omit historical catalog blocks through the last unauthorized block, dropping dependent updates as well. If compaction defers startup context, choose and budget the catalog from the history that will actually be sent.

## Acceptance

Compare successive provider inputs and estimated token counts across more than eight edits, a budget rollover, a reorder, an edit to a row the budget hides followed by a reorder, and a resume from multiple oversized snapshots. Check that each retained update has its predecessor and that an unlisted topic can still be retrieved. Verify cross-root keys, eviction and return, unchanged resume, suppression, rewind, compaction, missing predecessors and retry. Smaller updates do not guarantee cache hits or correct model recall. Check the latter independently with synthetic facts.

# Incremental legacy memory catalogs

[English](memory-catalog-updates.md) | [简体中文](memory-catalog-updates.zh-CN.md)

## Problem and scope

After [stable snapshots](stable-memory-catalog-snapshots.md), changing one visible description still repeats every scope. #21423 limits that cost in legacy chat. Ranking, disk files, structured recall and one-shot requests stay unchanged.

## Design

Keep the first full snapshot. Compare visible entries by index heading and encoded relative path. The ordered headings identify the roots in the rendered scopes. Reject ambiguous roots or keys. Entry order alone adds nothing.

A generated truncation or scan warning can change when a description shrinks or an unseen file leaves the scan. Replace the entire warning under its index heading, even when no visible entry changed. Replay applies the replacement before the next comparison. A warning appearing, disappearing, moving, becoming ambiguous, or sharing its index with a second warning still requires a full snapshot. Compare all other text exactly.

Append a marked, versioned update linked to the preceding block by its text digest. Each heading groups replacement entries and removals from the visible index. Removal never deletes a file. Keep index data inside the reminder envelope. The model applies updates in order after the latest full snapshot.

Use the same reconstruction for live requests and resumed transcripts. Retain the existing record subtype and suppression marker. Ignore broken chains on projection and reseed from the current authorized catalog. Re-anchor on changed structure, an empty reset, an update as expensive as a snapshot, or the next change after eight updates. Never rewrite a valid prefix. Temporary recovery still uses request-only full data when needed. On root revocation, omit historical catalog blocks through the last unauthorized block, dropping dependent updates as well. If compaction defers startup context, choose and budget the catalog from the history that will actually be sent.

## Acceptance

Compare successive provider inputs and estimated token counts for two edited descriptions in a large catalog. Verify cross-root keys, eviction and return, unchanged resume, suppression, rewind, compaction, missing predecessors and retry. Smaller updates do not guarantee cache hits or correct model recall. Check the latter independently with synthetic facts.

# Session artifact turn attribution

[English](artifact-turn-attribution.md) | [简体中文](artifact-turn-attribution.zh-CN.md)

## Scope

Serve clients need to find artifacts associated with a turn even after later
turns edit or reference them. The latest `toolCallId` alone cannot answer that
query. This change extends Serve, its ACP HTTP endpoint and its TypeScript SDK,
not the Web Shell UI or Managed Agent. It does not add versioned file snapshots.

## Attribution and ordering

- Ingress supplies the turn ID. Tools use the daemon turn; hooks prefer the
  emitting background or foreground daemon turn, then the active daemon turn,
  and lastly the child history key. The child history key is never used for SSE
  `promptId`. Client writes use an explicit `turnId` or the active daemon turn
  at entry. A direct store write does not consult ambient prompt context.
- `artifact_changed.promptId` describes the operation, not the latest turn of
  its artifact. A late hook cannot inherit another turn's originator client ID.
- A revision starts at 1. A write that changes the recorded content or
  descriptor advances it; tool provenance alone does not. A new turn that
  re-records the unchanged artifact gets a `referenced` attribution at the
  same revision. The history holds up to 100 entries, with action, timestamp,
  revision, and available producer metadata. Replaying an identical input in
  the same turn produces no extra update.
- Live ordering comes from daemon admission, not artifact arrival. A failed
  write does not roll back admission, and registering a not-yet-admitted client
  turn ID does not allocate an admission order. An older or unranked turn can
  be recorded without replacing the latest admitted turn.

## Persistence and queries

The existing v2 format carries optional attribution fields. Legacy records
remain readable. Restore preserves the persisted latest turn instead of
sorting historical turns by write time; known historical turns do not
displace it, and new live admissions rank ahead of them. Fork rewrites
session-prefixed history IDs in both the latest turn and retained entries,
and leaves opaque IDs unchanged.

List filters match any of the requested IDs against the latest turn and
retained history. REST uses repeated `turnIds` parameters; ACP and the SDK
use an array. With no filters the listing scope is unchanged.

## Acceptance

Verify a new tool call ID alone does not bump the revision; a delayed write
does not move the latest turn backwards before or after restore; an admission
survives a rejected write; forked turn IDs match the forked history; and
background notification correlation and list filters survive the transport.

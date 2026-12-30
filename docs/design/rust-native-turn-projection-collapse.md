# Native turn projection for local transcripts

[English](rust-native-turn-projection-collapse.md) | [简体中文](rust-native-turn-projection-collapse.zh-CN.md)

Merged in #20209 on 2026-12-13. Follows #20020.

### Frame validation after #20209

On cold construction the scanner checks UTF-8 payload bytes against the heap growth budget before slicing and parsing the JSON once; warm incremental extensions deliberately pass no budget, so admission is unbounded there. The check bounds parse admission, not buffering or decoded heap size. An explicit fallback is independent of frame length. Every event UUID enters the duplicate set, user positions must strictly increase and stay below the frame's base replay length, and record spans must not overlap. The stable replay floor is the previous replay length minus the trailing metadata depth: an append may replace that suffix but cannot invalidate an earlier turn. Keep the v1 decoder for rollback while the standalone v1 option is supported.

**Scope of the uniqueness checks.** They bind only frame-emitted events. Pass-through records (a `tool_result`, for example) are counted in `deltaPhysicalCount` but name no event, so neither their UUID nor their span is claimed here; a divergent helper could credit a pass-through record's identity to a forged event and this layer would admit it. Closing that requires the frame to carry every delta record's identity, which the current wire format does not. The shipped Rust reducer is what enforces identity and admission for those records: it inserts every physical UUID into the Bloom and fails closed on `side_task`, non-empty telemetry deletions, managed headers and rewinds before emitting a frame. The scenario list is therefore complete for forged _events_, not for pass-through identities.

## Problem and scope

Batching still sent 38,565 JSON records for 26 turns in a frozen 526.7 MiB transcript. Move chain checks and reduction into the helper without changing the reader API, persisted `.v4.proj.json` format, UUID checks on segment reads, general pruning or the v1 protocol.

## Protocol and invariants

`prune-transcript --compact-turn-projection --collapse-turn-projection --expected-session-id <sid> --emit-hash --chunk-only` selects `compact-turn-v2`. Success requires a matching header, one `#proj` frame and a final `#hash`. Byte-count, prefix and snapshot checks still apply. Explicit fallback has no hash. A failed helper cannot publish partial state.

- Workers parse and hash chunks; the collector applies them in file order. Physical sequence counts every accepted record, including side records. Only conversation nodes advance replay. A child of the pre-anchor base replaces pending metadata; a child of the anchor includes its depth. This preserves sibling and chained `custom_title` and `session_source` writes.
- Check each conversation edge before discarding intermediate nodes. Retain the real leaf, not the last emitted ID. An append from an internal node cannot be reconstructed by redirecting edges alone: fall back to the full index. Rewinds, managed headers, forks, side tasks, nonempty telemetry deletions, malformed lines and duplicate IDs also decline. Oversized lines use the 64 KiB measurement grid. No trailing newline means no append state.
- TypeScript classifies candidate users with existing display rules. Between changes to target indices the last visible assistant wins independently for prompt and realtime. Flush both before a candidate user and at EOF; flush the prompt lane before a valid turn result closes it. Group validated hooks by prompt in insertion order. Pack each lowercase canonical UUID as 16 bytes or another ID as length-prefixed UTF-8, then unsigned varints for offset delta, length and sequence delta.
- Cold construction checks exact UUIDs and builds the same 14-probe Bloom. Verified append sends counters, leaf, anchor, timestamp presence and Bloom via `--initial-state-stdin`. Update the local filter before the next check. A possible hit declines. Return sorted new bit positions as delta varints or the full filter when dense. Saturation disables further extension. An estimated 64 MiB retention budget declines large reductions; it is not an RSS limit.

## Measurements and tradeoffs

On the frozen input, v1 produced 16,619,563 bytes versus 697,581 bytes for v2 (−95.8%). The 89 events occupy 16,130 bytes, but 10,048 hook references occupy 297,520 bytes and the encoded filter 349,579 bytes. **Total stdout exceeds the original 200 KiB target.** Keep exact references and filter parity instead. These sizes describe this encoding, not a theoretical lower bound. For a forced native 500-record append, stdout fell from 151,253 to 13,388 bytes but stdin grew from zero to 349,769 bytes. One large frame delays output until reduction finishes.

## Acceptance and verification

Compare frozen copies with Rust disabled for the dense oracle. Match navigation, hook references, leaf, counters and Bloom bytes; normalize file identity and snapshot tokens across copies. Check chunk digests independently with OpenSSL. Exercise linear append, an internal fork, duplicate IDs, managed and dirty input, oversized lines and missing final newline. Verify native mode and frames so silent fallback cannot count as acceleration. Run Rust tests, Windows cross-check, scanner and reader tests and verify all four shipped binaries against the production digest before merge.

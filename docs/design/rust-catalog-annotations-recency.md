# Rust Catalog Annotation Projection and Recency Metadata

[English](rust-catalog-annotations-recency.md) | [简体中文](rust-catalog-annotations-recency.zh-CN.md)

## Status

Implemented for the S6 performance slice. Validation results are recorded in the pull request; the baseline below is a point-in-time measurement of a live corpus.

## Problem statement

The native `scan-catalog` command rejects an otherwise readable transcript when its first user prompt has `systemPayload.inputAnnotations`. TypeScript then reopens and parses the transcript through the legacy streaming reader solely to derive the same first-prompt label. On the author's live corpus, this affected the largest active sessions and turned a sub-second native scan into a multi-gigabyte TypeScript fallback workload.

The native directory walk also discovers title sidecars but not recency sidecars. Looking for a recency sidecar again from TypeScript repeats filesystem work that the native walk can avoid.

## Current state and measured baseline

- The catalog-specific label policy lives in `firstPromptLabelText`, not in `projectUserTranscriptForDisplay`. It interprets annotation offsets as JavaScript UTF-16 code-unit offsets, filters malformed and built-in composer references, selects reference labels, normalizes whitespace, and is followed by the existing 200-code-point list truncation.
- Before this change, a native entry with annotations returned `status: "fallback"`. The TypeScript native-entry path therefore bypassed `firstPromptLabelText`; only the replayed JavaScript records reached it.
- On 2026-12-11, the user's earlier frozen measurement contained 10,084 directory entries, 2,009 session transcripts totaling 20.6 GiB, and 59 annotated fallbacks totaling 4.20 GiB. A fresh scan during implementation observed 10,164 directory entries, 2,024 scannable sessions, and 70 fallbacks totaling 4.355 GiB because the corpus is live.

## Goals

1. Eliminate the annotation-driven native fallback without reopening the transcript in TypeScript.
2. Produce exactly the same catalog rows as the JavaScript reader, including malformed annotations, Unicode, truncation, titles, filtering, ordering, and existing failure behavior.
3. Read valid recency sidecars during the same native directory operation and expose an additive optional `recencyAt` field.
4. Keep the wire and TypeScript shapes backward compatible and leave recency enrichment policy to the separate S1 slice.

## Non-goals

- No changes to transcript display-part projection or `projectUserTranscriptForDisplay`.
- No changes to `enrichRecencyTimes`, recency writes, recency sorting, or recency invalidation.
- No changes to pruning, hashing, usage scanning, or the S7/S8 slices.
- No replacement of the existing streaming reader for other unsupported transcript shapes.

## Considered approaches

### Reimplement annotation projection in Rust

Rejected. Exact equivalence would require duplicating JavaScript UTF-16 offset arithmetic, malformed-annotation tolerance, built-in-kind filtering, label precedence, whitespace normalization, and code-point truncation. A second implementation would create a permanent parity burden for only a small set of annotated entries.

### Return projection inputs and reuse the TypeScript authority

Selected. Rust continues its bounded native parse, retains the raw first-prompt `displayText`, and returns its raw `inputAnnotations` JSON only when annotations are present. TypeScript parses that already-bounded field and calls `firstPromptLabelText` in memory, then applies the existing list truncation. The transcript is not reopened. Entries without annotations keep the current shape and do not pay additional projection work.

This is additive to the native protocol: older JavaScript consumers still see the established fields, while the new consumer uses the optional annotation field. `status: "ok"` means the established native transcript parse succeeded; annotation interpretation remains authoritative in TypeScript.

## Design by layer

### Native catalog

- Remove the blanket annotation-triggered `Err(())`, while retaining intentional per-entry fallbacks for whitespace-only annotated prompts (which can project to `""` and advance to a later user prompt or title sidecar), raw non-UTF-8 bytes inside `inputAnnotations`, existing oversized single-record windows (> 64 KiB initial window), an annotated head exceeding the 64 KiB serialized-byte budget (`MAX_ANNOTATED_PROMPT_BYTES`), or an entry reaching the 16 MiB serialized directory budget (`MAX_TOTAL_ANNOTATED_BYTES`) in deterministic candidate order.
- Carry valid UTF-8 raw annotations through the catalog entry without implementing their display semantics in Rust.
- During the existing `read_dir` pass, remember recency sidecar candidates by session ID. In the existing native worker, open a discovered sidecar with `open_regular_nofollow`, require a regular file no larger than 4096 bytes, parse numeric `version === 1` with iterative JSON skipping (supporting arbitrary valid nesting within 4096 bytes and lone surrogates in `turnId`/unknown keys like `JSON.parse`), and accept only a canonical 24-character ECMAScript UTC ISO timestamp (`0000`–`9999`, including leap year `0000-02-29`) whose `Date.parse`/`toISOString` round trip is identical. Invalid, oversized, symlink, missing, or unreadable sidecars omit `recencyAt` rather than failing the transcript entry.

### Native TypeScript adapter

- Decode raw annotation JSON as `unknown[]` and expose it only on the native catalog-entry type.
- Offer a pure projection wrapper that invokes `firstPromptLabelText` for annotated entries and returns ordinary prompt text unchanged, keeping this logic out of the size-ratcheted list service.
- Expose optional `recencyAt` alongside existing catalog metadata.

### Session list projection

- Apply the native adapter's prompt projection, then use the existing list truncation. For every unannotated entry, preserve the current prompt path.
- Copy defined `recencyAt` values into `SessionListItem`; omit the property otherwise.
- Preserve title fallback, source filters, pagination, cursor ordering, retry behavior, and transient-I/O handling.

## Compatibility and failure behavior

The new native output fields and `SessionListItem.recencyAt` are optional and additive. In S6, `SessionListItem.recencyAt` is intentionally populated only on the native catalog path (the JavaScript list path remains unchanged until S1 consumes it). Annotated entries increase the native stdout JSON payload proportionally to their `displayText` and `inputAnnotations`, and `SessionListItem.prompt` is truncated back to 200 code points. Each annotated head is bounded to 64 KiB of JSON-escaped `displayText` + verbatim `inputAnnotations` bytes (`MAX_ANNOTATED_PROMPT_BYTES`), and total annotated carriage is bounded to 16 MiB (`MAX_TOTAL_ANNOTATED_BYTES`). Budgets are applied in candidate order as each chunk completes, so the carried-name set is deterministic regardless of worker completion order or thread count. Each full wave has at least as many candidates as active workers and at most 256 candidates, limiting pending annotated payload to another 16 MiB before charging. Exceeding either carriage budget falls back only that entry. The budgets do not cover other fields: if total stdout exceeds the TypeScript scanner's 64 MiB `maxBuffer` (`MAX_SCAN_STDOUT_BYTES`), the whole directory still falls back to JavaScript. Single records that do not complete within the initial 64 KiB head window keep their existing fallback behavior. Missing or malformed recency metadata is equivalent to today's absent sidecar. A malformed annotation element inside a valid UTF-8 array that the existing TypeScript helper would ignore does not force a transcript fallback; non-UTF-8 annotation bytes, whitespace-only annotated prompts, and records exceeding the 64 KiB initial window retain their fallback behavior. Failure to open or parse a recency sidecar never invalidates an otherwise valid catalog row.

## Validation plan

1. Run Rust unit tests for annotated prompt carriage, unchanged ordinary prompts, per-entry and aggregate budget boundaries, JSON-escape-expanded payloads, deterministic carried-name sets across repeated runs and thread counts, valid recency, malformed JSON, wrong versions, non-canonical timestamps, oversized files, and symlink rejection.
2. Run focused TypeScript dual-track tests covering multiple and malformed annotations, built-in references, empty labels, Unicode and surrogate pairs, output longer than 200 code points, and optional recency propagation in both archive states.
3. Rebuild all repository-vendored native binaries required by the existing build pipeline and run its committed-binary freshness checks.
4. Run `cargo test`, the focused Vitest suites, `npm run build`, `npm run typecheck`, formatting, and lint checks.
5. Compare native and JavaScript catalog rows on a frozen snapshot of the live 20 GiB-class corpus. Compare every field by session ID, exclude entries whose file identity changes between arms, report that exclusion count, and separately validate `recencyAt` against the sidecar contents. Record native fallback counts and cold/warm wall times before and after.

## Acceptance criteria

- The blanket `inputAnnotations` fallback is gone and the real-corpus annotation fallback count is zero; unrelated fallback causes retain their behavior. Annotated heads are carried natively unless they exceed the per-entry or directory carriage budget, in which case only that entry falls back.
- All stable real-corpus rows match the JavaScript path field-for-field, including prompts after annotation projection and truncation.
- Valid recency sidecars produce canonical `recencyAt` values without extra TypeScript filesystem lookup; invalid and symlink sidecars are ignored.
- Existing tests and native binary freshness checks pass, and neither S1 nor S7/S8 files are changed.

## Open questions

None. S1 can start consuming `recencyAt` after both slices land without changing this protocol.

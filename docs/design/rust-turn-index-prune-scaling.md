# Rust Turn-Index Pruning and Hash Scaling

[中文版本](rust-turn-index-prune-scaling.zh-CN.md)

## Problem and measured baseline

Turn-index requests scan and hash the raw transcript, transfer pruned JSONL to the daemon, and parse each record on the Node.js main thread. The existing compact projection accelerates warm-prefix reads, but a cold request still builds the dense index when no projection base exists. In addition, the native chunked-hash path always computes a linear SHA-256 even when its caller consumes only the chunk root.

The local Xeon Platinum 8163 has AVX2 but no SHA-NI. On the frozen 417.0 MiB `01fa59e9` transcript, one interleaving-ready baseline sweep (page-cache warm; output redirected to `/dev/null`) measured:

| Mode                           | 1 thread | 4 threads | 8 threads |
| ------------------------------ | -------: | --------: | --------: |
| `prune-transcript`             |   2.00 s |    1.66 s |    1.35 s |
| `prune-transcript --emit-hash` |   4.85 s |    1.50 s |    1.54 s |

These single-run timings are diagnostic, not final PR measurements. A `perf` sample of the 8-thread hashed run attributed 60.7% of CPU to AVX2 SHA-256 (28.9% linear hashing and 31.8% chunk-worker hashing) and 22.4% to JSON string scanning. Final comparisons use alternating arms and per-run medians.

## Goals

1. Preserve raw-byte chunk verification while allowing native callers to stop computing an unconsumed linear SHA-256.
2. Add a compact-turn protocol that transfers only fields consumed by compact turn/hook construction and batches records by native work unit, reducing both bytes and `JSON.parse` calls.
3. Build a compact projection directly on cold linear transcripts. Preserve the dense-index fallback for branching, damaged, managed, side-task, fragmented, or otherwise unsupported input.
4. Keep the legacy prune output, original offsets and lengths, cache envelope, and external snapshot-signature checks compatible.

## Non-goals and boundaries

- Do not change `catalog.rs` (S6) or `usage.rs` (S8).
- Do not change the persisted `.v4` or `.v4.proj` schema, hook aggregate semantics, HTTP response shape, ACP, or daemon lifecycle.
- Do not reimplement navigation labels, hook aggregation, timestamps, or tolerant damaged-line recovery in Rust. Those remain in the existing TypeScript consumer.
- Do not weaken prefix verification, line-size handling, symlink defenses, abort/timeout handling, or cache admission.

## Design by layer

### 1. Explicit chunk-only native hashing

`prune-transcript` gains an explicit chunk-only hash flag. Without it, the existing trailer is byte-for-byte unchanged. With it, the helper computes full-chunk and tail hashes but does not create or feed the linear-hash worker; its trailer declares that linear fields were omitted instead of presenting an empty-state digest as a transcript digest. Parallel chunk workers pull from a shared bounded work queue rather than static round-robin slots so one dense or long-carry chunk cannot stall idle workers.

The TypeScript trailer parser strictly binds each response shape to the requested `chunkOnly` flag and rejects contradictory combinations before spawning. Native index passes select chunk-only and return `prefixSha256: ''` with a validated `chunkState`, a representation already supported by dense and compact persisted indexes. Incremental passes retain the initial-tail midstate and therefore validate hashes across the entire original prefix, including a chunk split by the append boundary. Legacy line-trailer consumers and pure JavaScript fallbacks remain unchanged.

### 2. Batched compact-turn projection mode

A separately selected `compact-turn-v1` prune mode reuses the existing regular-file open, 64 KiB boundary grid, maximum-line measurement, parallel ordered workers, raw-byte hash, and stability checks.

Each non-empty physical line becomes one tuple containing its original `offset`, original unterminated `length`, and either a compact record object or an explicit invalid-record marker. Native work units emit one JSON array rather than one JSON document per physical line. TypeScript parses each array once, validates the `0\t0` batch frame and `[scanStartOffset, snapshotSize]` entry bounds, and passes record objects directly to the existing compact accumulator; malformed tuples, invalid markers, and accumulator rejections fail closed and abort the helper child immediately instead of draining the rest of a large transcript. Empty physical lines retain their current no-record behavior.

The compact object retains identity, chain, timing, prompt, deletion, managed, and subtype information. Payload selection matches on `(type, subtype)` so user records never lose `displayText`/`hookContext`/`attachmentReferences` to system subtype names, non-object `message` values pass through for standard validation, and `turn_result` plus valid hook candidates keep their complete payloads. Original offsets and lengths still point to the untrimmed source record for later label/detail/hook reads.

The snapshot header explicitly names the selected projection mode. A mode mismatch, malformed batch, unexpected trailer, invalid batch framing, or post-trailer data is a protocol failure, never a partial success.

### 3. Shared cold and incremental compact construction

The existing compact accumulator continues to own UUID/Bloom admission, active-leaf advancement, metadata re-anchors, navigation turns, assistant previews, turn-result closure, prompt IDs, and hook grouping. The native batch path replaces JSON text decoding only; it does not introduce a second turn state machine.

Cold construction adds an empty-base variant with these guards:

- the first conversation record (including a root metadata record) must have a null parent; metadata-only transcripts omit `anchorBaseLeafUuid`/`anchorDepth` so persisted projections match the dense-to-compact constructor;
- subsequent conversation records must extend the current leaf or supported metadata anchor;
- managed headers, `forkedFrom`, side-task sources, deleted telemetry, duplicate UUIDs, foreign sessions, malformed records, and non-linear parents fail closed and abort the helper child immediately;
- the cold result must contain a replay leaf, respect `SESSION_TRANSCRIPT_MAX_INDEX_BYTES` and `computeHeapBudgets()` heap/estimate limits, and pass snapshot-signature re-verification after completion hooks plus frozen-leaf checks before cache admission;
- the final UUID Bloom is rebuilt from the exact accepted physical-record set, matching the dense-to-compact constructor without Bloom false-positive rejection during cold ingestion.

Before spawning, a two-probe shape preflight declines provably unsupported cold shapes so they never pay a discarded native scan:

- a bounded 256 KiB tail window, read with a fill loop so legal short reads shorten the window from the front instead of truncating its tail. When the entire snapshot fits in the window (`start === 0`), it replays the exact cold leaf rules from index 0; when `start > 0`, it seeds at the first non-reanchor conversation record (skipping leading re-anchors whose pre-window base leaf is unknown) and replays every remaining conversation record in the window. It also declines any `system` record carrying non-empty `deletedTelemetryPromptIds` or `deletedTelemetryAgentLaunchIds` tombstones in the tail window. This catches mid-window non-rewind branches, final-record branches, tail telemetry tombstones, and unsupported tail re-anchor shapes without misreading sibling re-anchors that share a pre-window base leaf.
- a raw-byte scan of the whole snapshot for `"subtype":"rewind"` and `"forkedFrom":`, in 1 MiB chunks with an overlap carry, early exit on the first hit, and abort-signal checks. Because quotes inside JSON string values are backslash-escaped, neither literal matches escaped text in message or tool content. The scan never JSON.parses. Remaining fail-closed shapes (`side_task`, pre-window `deletedTelemetry*`, and marker-less deep divergences such as duplicate UUIDs or corruption) continue to fail closed mid-scan and fall back to dense.

The preflight only declines; admission still requires the full native scan to succeed, and dense remains the correctness oracle for every declined shape.

Helper availability gates only the native attempt. The #19341 large-delta rule (`base < delta × 16` → dense rebuild) keeps its pre-helper condition so released builds without a scanner binary (darwin-x64, win32-x64) still steer a dominating delta away from the memory-holding JS extension path.

Cold native construction runs under the existing build semaphore only when the native helper is available and enabled, and only at or above `max(native-min, persisted-index-min)`. Cache publication continues to use the existing trusted-workspace eligibility and persistence path. Small files, unsupported transcript shapes, helper failure, and disabled-Rust / no-helper environments use the current dense-index path.

## Compatibility and failure semantics

| Case                                                         | Required behavior                                        |
| ------------------------------------------------------------ | -------------------------------------------------------- |
| Existing prune invocation without new flags                  | Existing record frames and hash trailer                  |
| Managed header                                               | No compact cache admission; managed reader fallback      |
| Fork, rewind/non-linear chain, duplicate UUID or fragment    | Dense rebuild; no linearized approximation               |
| Valid record without trailing newline                        | Current page may be read; no extendable append state     |
| Malformed, glued, foreign-session or deleted-telemetry delta | Fail closed with the existing large-delta fallback rule  |
| Line at limit / one byte over                                | Same measured-byte accounting and existing error mapping |
| Prefix rewrite, truncation, inode swap, unstable mtime       | No digest or cache publication for a torn snapshot       |
| Helper crash after some batches                              | Discard the mutable delta accumulator before fallback    |
| Untrusted workspace                                          | No persisted cache directory or file creation            |

## Files affected

- `packages/core/vendor/session-scan/src/main.rs`: new prune flags and validation.
- `packages/core/vendor/session-scan/src/prune.rs`: optional linear hashing and compact batch emission, with Rust tests.
- `packages/core/src/services/session-scanner.ts`: explicit hash/trailer and batch framing.
- `packages/core/src/services/session-transcript-prefix-hash.ts`: chunk-only result handling and direct-record callback.
- `packages/core/src/services/session-transcript-turn-projection.ts`: shared direct-record and cold-linear construction, plus the bounded cold-shape preflight (fill-loop tail replay and whole-snapshot rewind/fork marker scan) that declines unsupported shapes before spawning, and the helper-independent large-delta fallback condition.
- `packages/core/src/services/session-transcript-reader.ts`: cold/incremental projection-build wiring and max-bytes plumbing.
- `scripts/bench-transcript-index.mjs` (+ `scripts/tests/bench-transcript-index.test.js`): the A/B measurement harness behind the tables below.
- Focused collocated TypeScript tests, vendored native binaries, and these bilingual design documents.

`sha256.rs` is deliberately not rewritten: profiling showed an existing AVX2 implementation already in use. The load-bearing fix is to stop requiring its inherently serial linear path when chunk-only verification is sufficient, rather than adding an unmeasured second hash implementation.

## Verification plan

1. `cargo test` plus release-build warning denial and binary source-digest checks.
2. Rust parity across scalar/AVX2 paths, sequential/parallel scans, chunk sizes, LF/CRLF, exact/over-limit lines, malformed records, and compact tuples.
3. TypeScript dual-track tests proving actual helper engagement and semantic equality for cold builds, multi-step extension, managed/fork/rewind fixtures, hooks, damaged input, oversized lines, and mid-stream failure.
4. Real-file A/B against isolated copies of the 417.0 MiB and 980.7 MiB transcripts: cold `readTurnIndexPage`, prefix extension, all-page parity, pipe bytes, batch/`JSON.parse` counts, and interleaved 1/4/8-thread timings.
5. Full build, typecheck, focused Vitest, formatting, lint, file-size ratchets, and two open-ended self-audits.

## Measured real-input results

Measurements used isolated copies and runtime directories, never the resident daemon. The 437,277,542-byte transcript prefix has SHA-256 `5e5eb77064aea6e48563aa335b8cb9209bc4ef14c84538095f0e6cf39e7f8958`; the 1,028,292,618-byte prefix has SHA-256 `f7ad0e4ce97ef88234e6ab1532e75f5591bade512b30ca092b433e2061a4afcf`. Both end in a complete LF record and remain below `SESSION_TRANSCRIPT_MAX_INDEX_BYTES`. A newer 1,156,715,796-byte version of the second session exceeds that limit, so both the legacy and new cold paths intentionally reject dense construction; its timings are not treated as an A/B result.

Three alternating `readTurnIndexPage` cold probes used fresh runtimes and the same frozen input per arm. The following are per-arm medians, not different-measurement Rust/JS labels:

| Input               | Legacy cold | New compact cold | Legacy dense cache | New dense cache |
| ------------------- | ----------: | ---------------: | -----------------: | --------------: |
| 437,277,542 bytes   |    2,106 ms |   909 ms (2.32×) |   40,108,840 bytes |         0 bytes |
| 1,028,292,618 bytes |    6,799 ms | 2,372 ms (2.87×) |   94,488,354 bytes |         0 bytes |

The small and large probes returned the same 26-turn tail page and all 19 turns respectively. After excluding only `snapshot` and the copy-dependent `lastUpdated`, the large public pages have identical JSON SHA-256 `691fa1e2f5732543c9108b0c4ac4331b55c951a291bea6d43d5a74f246c3a757`. The complete reader rigs also sampled 50 expanded pages and compared tail/cursor physics, restore projection and hooks, all with parity and no failed page exceptions.

The native stream was drained through Rust and the real TypeScript framing consumer. `JSON.parse` counts below cover one JSON document per legacy record versus one per compact batch, plus the header and hash trailer; they do not claim to include later lazy label projections.

| Input               | Legacy bytes |       Compact bytes | Legacy record parses | Compact batch/header/trailer parses |
| ------------------- | -----------: | ------------------: | -------------------: | ----------------------------------: |
| 437,277,542 bytes   |   19,568,899 | 14,476,938 (-26.0%) |               31,980 |                                 420 |
| 1,028,292,618 bytes |   40,163,228 | 32,196,163 (-19.8%) |               76,123 |                                 983 |

Both streams have identical chunk roots, the same SHA-256 over the full-chunk-hash list, and the same tail midstates. Legacy plaintext pruning is still used by the full dense-index reader; the table shows the optional compact-turn mode's complete wire bytes, not a claim that every dense read can use its narrower field set.

Three-round median timings for `prune-transcript --emit-hash` versus the new `--chunk-only` mode rotated arm order and fully drained stdout:

| Input               | Legacy linear, 1/4/8 threads | New chunk-only, 1/4/8 threads | 8-thread time ratio | 1→8 scaling within chunk-only |
| ------------------- | ---------------------------- | ----------------------------- | ------------------: | ----------------------------: |
| 437,277,542 bytes   | 4,337 / 1,540 / 2,060 ms     | 3,824 / 966 / 748 ms          |               2.76× |                         5.12× |
| 1,028,292,618 bytes | 13,760 / 4,788 / 4,845 ms    | 11,096 / 3,178 / 2,112 ms     |               2.29× |                         5.25× |

A warm five-sample incremental append-and-tail rig measured 629.9 ms before and 172.9 ms after on the smaller file. The larger rig measured 636.9 ms before and 703.1 ms after; this does not establish an incremental improvement for that input and is reported without relabeling it as a win. Maximum sampled event-loop lag in the larger full rig fell from 295 ms to 60 ms. Absolute timings vary with concurrent host load and cached filesystem state, and the cold probes do not include every lazy label re-read that the full reader performs. The 1 GiB dense memory ceiling remains explicit; requiring more than that continues down the old `SessionTranscriptTooLargeError` path.

## Open questions

None at implementation start. If cold compact construction encounters a transcript shape whose dense semantics cannot be proved from the existing accumulator, that shape remains a fallback rather than becoming a new native special case.

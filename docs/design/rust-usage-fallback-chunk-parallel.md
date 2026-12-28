# Rust Usage Replay: Fail-safe Fallback Elimination and Chunked Single-file Scans

[English](rust-usage-fallback-chunk-parallel.md) | [简体中文](rust-usage-fallback-chunk-parallel.zh-CN.md)

- **Date:** 2026-12-11
- **Status:** [#20006](https://github.com/QwenLM/qwen-code/pull/20006) merged on 2026-12-12. The measurements below refer to that change.
- **Follow-up (2026-12-12):** If the OS refuses an outer worker, the caller drains the same queue and stops launching outer workers for that phase. This applies to directory discovery, discovered files and explicit file lists. Already running workers retain their claims. Under complete or partial thread refusal, verify one result per input and a final `done` identical to the unrestricted run after ordering by index. Reduced parallelism may increase latency.
- **Follow-up coverage (2026-12-12, [#20131](https://github.com/QwenLM/qwen-code/pull/20131)):** The committed refusal test now includes a `> 16 MiB` session so the per-file partition pool is refused as well, and a Rust unit test pins that a partition slot which never ran can only yield `fallback`, never a partial `ok`. The partial-refusal witness (`partially_refused_partition_pool_requests_sequential_rescan`) is added by [#20224](https://github.com/QwenLM/qwen-code/pull/20224), not by #20131; both are described in §8.10.
- **Issue:** [#19402](https://github.com/QwenLM/qwen-code/issues/19402)
- **Scope:** Rust performance slice S8 only (`usage.rs`, its CLI flag, and the usage-scanner parity surface)

## 1. Problem and measured evidence

The 0.29.9 usage dashboard could block the daemon's main thread while replaying large transcripts in JavaScript. The supplied production observation was `GET /usage/dashboard?range=today` at **25,766 ms** with only a `5,069 B` response. The first native scan in this change's isolated worktree read a 35-day window of the real `~/.qwen/projects` corpus and confirmed **62 fallback files / 3,672,250,449 B** among **6,231 scanned files**.

The investigation did not infer causes from the issue title or from substring prevalence. It ran the original binary against each rejecting file, recorded the first rejecting physical line with a read-only diagnostic instrument in a `/tmp` copy of the crate, and then parsed those exact lines using the JavaScript authority. Follow-up scans after each fix exposed later rejecting lines in the same files. The initial distribution was:

| First rejecting shape at the fixed baseline                 | Files | Baseline bytes |
| ----------------------------------------------------------- | ----: | -------------: |
| Unrecoverable truncated or malformed rows                   |    24 |  1,200,892,614 |
| Raw U+2028 / U+2029 in otherwise legal records              |    12 |  1,771,609,480 |
| Nested `forkedFrom` rejected as ambiguous                   |     1 |    405,277,843 |
| Physical lines above the former 64 MiB cap                  |     4 |    293,606,620 |
| Smaller duplicate/escaped-key and deliberate semantic edges |    21 |        863,892 |

The four long-line files included 70.00 MiB parity fixtures. The largest real session (`abfb5860`) was larger than 1 GiB. File-level parallelism could therefore let another file finish while the largest file remained a single-core straggler.

## 2. Goals and non-goals

### Goals

1. Remove common legal replay fallbacks without changing the summary produced by the JavaScript authority.
2. Keep explicitly different JavaScript semantics fail-closed, rather than returning an approximately equal answer.
3. Scan files of at least 16 MiB in newline-aligned partitions on Unix, then merge those partitions in file order.
4. Prove equivalence on malformed records, Unicode boundaries, chunk transitions, execution-ID limits, ordered model/tool names, and the real frozen corpus.
5. Rebuild every vendored helper required by the binary freshness contract before publishing.

### Non-goals

- No changes to `catalog.rs` (S6), `prune.rs`, `sha256.rs` (S7), or their behavior.
- No new daemon, resident native worker, or public usage-dashboard schema.
- No acceptance of all malformed JSON, prototype-sensitive records, non-string execution IDs, JavaScript date-normalization variants, or records without a usable native header. These remain JavaScript recovery cases.
- No claim that helper-only timings are a benchmark of an unrelated live daemon or of another machine's cache/load conditions.

## 3. Fallback behavior

### 3.1 Fast path first

The existing byte scanner remains the hot path. Slow structural checks happen only for a fork marker, a duplicate/escaped discriminant, a malformed record, or another rejection that needs closer examination.

JSON duplicate discriminants use last-wins behavior. However, a telemetry event is applied only if the raw line contains the exact `"ui_telemetry"` substring. JavaScript's line gate does not count a purely escaped alias such as `"ui\u005ftelemetry"` merely because `JSON.parse` would decode that value. This distinction was discovered by a real dual-track mismatch and is covered by the new parity fixtures.

### 3.2 Host-equivalent physical line boundaries

Node 22.23.4 retains raw U+2028/U+2029 inside a record, while both Node 24.22.1 and 26.12.1 split on them. The bridge probes the host's actual readline behavior once with an in-memory stream and supplies `--readline-unicode-separators` to both entry points only when it observes the split.

- With the flag, the byte dispatcher splits complete physical records on the UTF-8 sequences `E2 80 A8` and `E2 80 A9`, matching Node 26 readline.
- Without it, those sequences remain inside a JSON string and follow the regular JSON parser, as in Node 22.
- Response frames always escape U+2028/U+2029. Otherwise a decoded model name can split an NDJSON frame and force the entire batch back to JS.
- Both routes share the same timestamp and event accumulators. This is a caller compatibility flag, not a cache or a best-effort version heuristic.

### 3.3 Malformed rows without recovered telemetry

After a fast parse failure, the native scanner mirrors the balanced-object recovery framing used by JavaScript:

- If a raw fork marker and recoverable objects coexist, retain the JS fallback path. Choosing which recovered object belongs to a fork matters to event inclusion.
- If a recoverable object coexists with the exact telemetry marker, retain the JS fallback path. It would be unsafe to ignore a recovered telemetry event.
- If no object can be recovered, preserve only the raw-row timestamp effects. For a small trailing row, `lastTsFallback` supplies the end timestamp; for a row above JavaScript's UTF-16 64-KiB parse threshold, mirror `extractLastTopLevelTimestamp`.
- If a non-telemetry object is recoverable, only its timestamp is needed after a header already exists; no model or tool event is synthesized.

This boundary recovers common torn writes and corrupted lines without treating every malformed line as no telemetry.

The per-line buffer ceiling is now **128 MiB**, sufficient for the measured 70.00 MiB records while retaining a memory bound. An unreadable file, a recovering-but-ambiguous row, a non-finite accumulator, and the documented special cases still return `status:"fallback"` to JavaScript.

### 3.4 Deliberate remaining JavaScript recovery

Only **8 tiny audit fixtures / 10,275 B** remain in the final real-directory native run. They are not ordinary large user transcripts:

| Conservative boundary                                                                               | Files | Reason                                                                                                                                 |
| --------------------------------------------------------------------------------------------------- | ----: | -------------------------------------------------------------------------------------------------------------------------------------- |
| Non-string `execution_id`                                                                           |     1 | JavaScript can retain a truthy number in its Set, including at deduplication; silently discarding or stringifying it changes behavior. |
| `toString` as a model or function name                                                              |     3 | Prototype-sensitive object behavior is retained for JavaScript rather than emulated partially.                                         |
| Invalid-but-JavaScript-normalized dates, such as a leap day variant, 4-digit fractions, and hour 24 |     3 | The native strict ISO parser is intentionally narrower than `Date.parse`.                                                              |
| Missing native `cwd` header metadata                                                                |     1 | The native result requires a confident project/header projection rather than inventing one.                                            |

Other fail-closed fixtures, including glued telemetry that needs retained-object filtering, invalid timestamp escapes, and lone UTF-16 surrogates, intentionally remain in the existing test suite.

## 4. Chunked scanning of a single huge transcript

### 4.1 Eligibility and partition layout

On Unix, a file is eligible when `threads > 1` and its opened, regular-file length is at least **16 MiB**. The batch shares a pool of `threads` partition slots in addition to the file workers. A file reserves up to eight slots without waiting, or scans sequentially if fewer than two are available or another file wins the reservation. Slots are returned before any sequential retry. This bounds scan workers by `2 × threads` rather than multiplying the two levels of parallelism. Every non-first boundary advances to the next `\n`, probing at most **1 MiB**. If no complete line boundary is found, the file uses the original sequential native scanner.

The same open file is used with positional reads (`pread`), so workers never share or seek a single file cursor. Each part has its own read and line scratch buffers, including the 128 MiB line bound. A short read before a planned range ends is an error, not a successful partial result.

If the first partition produces no usable native header, planning falls back to the sequential scan because a later header may be the first valid header recognized by JavaScript. Non-Unix builds retain the sequential implementation.

### 4.2 Ordered merge, not commutative reduction

Partition results are stored by partition index and reduced in that order even when workers finish out of order:

- The true header comes only from partition zero; non-first partitions use a placeholder only to skip redundant header parsing.
- `has_rows` distinguishes “no retained record in this partition” from “a last record with no timestamp.” A trailing empty partition cannot erase an earlier last timestamp.
- `lastTsFallback`, first/last event times, and maximum observed time preserve the JavaScript definitions.
- Counters, token usage, and tool durations are summed and then checked for finite values.
- f64 addition is not associative, so a partitioned sum is only bit-identical to the sequential/JavaScript left-to-right order while every accumulated input is an integer and the total magnitude stays below 2^53. Each accumulator tracks its raw numeric inputs; if any input is fractional (or the magnitude bound is exceeded), the file is rescanned sequentially instead of merging partial sums. This keeps the exact-parity contract for fractional `duration_ms`/token values that older or hand-written transcripts may carry, and mirrors the ledger path's existing "re-sum sequentially outside the safe-integer range" rule.
- Model and tool first-seen order is driven by each partition's `model_order` and `tool_order`, **not** by iteration over a `BTreeMap`. The real A/B test caught and fixed this exact distinction.
- Post-run events retain partition order and the 20,000-event cap.
- Execution-ID sets merge precisely at 10,000 IDs; 10,001 marks overflow and uses the existing omission behavior. When IDs are not collected, the sequential event-count limit still applies.

The NDJSON result shape and TS adaptation layer remain unchanged except for the host-readline flag. Cross-file completion order is an existing worker-stream property, not the order used to merge inside one file.

## 5. Verification design

### 5.1 Unit and protocol tests

- `cargo test` includes a real >16 MiB transcript comparing `threads=1` versus `threads=4`, reverse-completed partition results, ordered model/tool names, exact 10,000/10,001 execution-ID behavior, a raw-Unicode and malformed-tail combination, and the bounded boundary-probe negative case.
- The existing `usage-scanner.test.ts` keeps JavaScript parity while its native expectations distinguish newly supported forms from the intentional fallback forms above.
- `usage-scanner-fallback-chunks.test.ts`, kept separate from the oversized legacy test file, exercises an >16 MiB chunk-crossing file and a 70 MiB physical line. The >16 MiB and 70 MiB main fixtures require direct `status:"ok"` results, the nested Unicode/fork fixture must return `fallback` only when the host splits the row (`ok` otherwise), and both tests require full JS summary parity with nonempty request/token evidence.

### 5.2 Real-corpus dual-track report

All 62 original fallback files were copied into **read-only frozen fixtures**, `3,675,260,277 B` in total. Both arms ran in independent Node processes with empty replay caches, zero scan-eligibility thresholds, and the same snapshot. The native arm used the actual helper through a transparent `exec` tracing wrapper; the other arm forced JavaScript replay. **0 files** changed size or mtime while being copied, so there were no live-file exemptions in this round.

The final report is an exact deep match of **47 records**, including all fields, model/tool order, supplements, and execution IDs:

- Requests: **53,667**
- Total tokens: **17,189,247,482**
- Canonical record-array SHA-256 on both arms: `4ac45e09dd74b95e52d26932ef81ff27dc7ddd0bf579ee307b6a13e6f1911048`
- Snapshot live-file exemptions: **0**

The same hash was produced before and after enabling chunk-level parallelism. This does not infer parity merely from empty summaries or from lack of a spawn.

### 5.3 Measured A/B results

The isolated snapshot of `abfb5860`, approximately **1.01 GiB**, used the fixed fallback-fix implementation as its sequential arm and the chunk-parallel implementation as its new arm. Commands alternated `A B B A` and then repeated to expose cache-position bias. Every output's SHA-256 and byte length matched.

| Arm           | Four elapsed measurements (s) | Range (s)    |
| ------------- | ----------------------------- | ------------ |
| Sequential R4 | 7.902, 8.674, 7.845, 10.218   | 7.845–10.218 |
| Chunked MT    | 2.660, 2.297, 2.425, 3.383    | 2.297–3.383  |

For the full real 35-day corpus, the order was `base, sequential R4, chunked MT, chunked MT, sequential R4, base`. These are the complete measurements, not selected medians:

| Arm             | First position (s) | Reverse position (s) | Fallback files | Fallback bytes                |
| --------------- | -----------------: | -------------------: | -------------: | ----------------------------- |
| 0.29.9 baseline |            239.166 |               43.335 |             62 | 3,713,635,733 / 3,717,147,210 |
| Sequential R4   |            152.130 |               58.681 |              8 | 10,275                        |
| Chunked MT      |         **41.608** |           **27.298** |          **8** | **10,275**                    |

The directory was live and appended between these sample times, explaining the different baseline fallback byte counts and some output-byte differences. The first baseline carried a substantial cache/load penalty. The reverse R4 arm also faces work that the baseline avoided by rejecting files early, so its helper-only duration must not be mistaken for the cost of the original JavaScript fallback replay. The intended user-level win is that those 54 large files now remain native; the frozen-corpus parity report proves they retain the same records.

## 6. Acceptance and limits

This change is acceptable when:

- Current real-corpus fallback is the explicitly classified tiny residual rather than hidden zero or empty parity.
- Rust tests and the three related TypeScript suites actually executed (no skips) on both Node majors, build, typecheck, line-size/test-size gates, formatting, and lint pass.
- All four vendored helper binaries embed the current production-source digest required by CI; unavailable local cross-linker artifacts are rebuilt by the official artifact workflow, checked before committing, and not substituted with `--ours`.
- The final parity report still matches after the final source change and binary rebuild.

This document does not claim a fresh end-to-end latency from a new public 4170 daemon request: the resident daemon was deliberately left untouched. Observable usage-dashboard Windows/ARM behavior remains subject to CI and the built helper target; non-Unix production retains the sequential path.

## 7. Review round 2 (2026-12-11)

Sandboxed verification and triage on head `8098ff81726` raised three actionable items. All three are fixed in this round; the round-1 measurements above are unchanged history.

### 7.1 The new chunk test was red on CI's Node major

The chunk/fallback test hard-coded the Node-26 answer (`fallback`) for a row carrying both a nested `forkedFrom` and a raw U+2028. On Node 22 that row is one legal JSON record, so `ok` is correct and the test failed deterministically — it was the single root cause of both red CI jobs (`Linux unit tests (shard 2/2)`: 1 failed / 25,227 passed; `Test (ubuntu-latest, Node 22.x)` is only the aggregating gate). Expectations that depend on the split now derive from the running host.

Measured after the fix on both Node 26.12.1 and Node 22.23.4 (the CI major): the two usage suites **39/39**, and **95/95** once the session-scanner/helper suite is included.

### 7.2 Chunked merging could drift on fractional inputs

`f64` addition is not associative. With `duration_ms: 0.1` repeated 200 times, the sequential arm and the JavaScript authority both produce `20.000000000000014`, while 2/4/8-partition merges produced `19.99999999999996` / `19.999999999999993` / `20.000000000000004`. Real corpora matched only because the current producer emits integer `Date.now()` differences; the schema does not require integers.

The accumulator now tracks its raw numeric inputs and the merge is used only while every input is integral and the total magnitude stays below 2^53; otherwise the file is rescanned sequentially (still native, still exact). Mutation witness: deleting that guard makes the new fractional fixture fail with exactly the sequential-vs-chunked values above; the source was restored byte-for-byte.

### 7.3 The Node-26 flag path had no CI coverage

Disabling both flag pass-through sites previously survived the suites, because CI runs Node 22 where the flag is off. `setUsageReadlineUnicodeSeparatorsForTesting` now forces either mode on one host, and a committed test asserts both directions through the real helper: split → `fallback` (the fork guard fails closed on the torn row), unsplit → `ok`. Mutation witness: with the pass-through disabled the new test fails (`expected 'ok' to be 'fallback'`) on Node 22, so the previously surviving mutation is now killed.

### 7.4 Review concern about blank trailing pieces — measured, not a divergence

Triage asked whether an empty remainder after a trailing raw U+2028 (or a blank line) advances the JavaScript end timestamp while the native scanner skips it. The JavaScript authority skips blank rows at `usageHistoryService.ts:598` (`if (line.trim().length === 0) continue;`), so it does not advance either. A committed test now pins this on both majors with three fixtures — a closed record ending in a raw separator, a torn record ending in a raw separator, and a trailing blank line — asserting full JS parity plus the exact `endTimestamp` / `lastTsFallback` values.

The duplicated depth-1 fork pre-check was also collapsed into one `fork_row_is_dropped` helper, so the small-row and large-row paths cannot drift apart.

Load-bearing control: running the new test file against the base helper fails **4/4**, so none of these assertions are vacuous.

### 7.5 Self-audit finding: the previous round's colon rule was wrong

An undirected re-read of the JavaScript authority found that `extractLastTopLevelTimestamp` skips spaces and tabs on **both** sides of the depth-1 colon, while round 1 had changed the native raw extractor to demand an immediate colon (and pinned that wrong rule in a unit test). A >64 KiB torn tail written as `"timestamp" : "…"` therefore lost its end timestamp on the native arm only. The JavaScript spacing rule is restored, the unit test now asserts every spacing variant plus the no-colon and depth-2 negatives, and a cross-language fixture pins `endTimestamp` (depth-1 value) against `lastTsFallback` (first raw match). Mutation witness: restoring the immediate-colon rule fails that test with `separator " " → None`.

### 7.6 Real end-to-end dashboard verification

An isolated `qwen serve` instance (own port, own `HOME`/`QWEN_HOME`/`QWEN_RUNTIME_DIR`, resident daemon untouched) served the **real transcripts** — a hardlinked copy of the frozen real corpus, so no live file is written — and answered `GET /usage/dashboard?range=month`. Each arm ran in a fresh process, so every measurement is a cold in-process cache.

| Arm                | Order 1 (new first) | Order 2 (new last) |
| ------------------ | ------------------: | -----------------: |
| This PR's helper   |       **11,162 ms** |       **5,674 ms** |
| 0.29.9 base helper |           38,186 ms |          22,692 ms |
| JavaScript only    |           28,274 ms |          24,054 ms |

All three arms returned byte-identical response sizes and **deep-equal `summary` objects** (17,162,535,438 tokens; 53,505 requests; 32 sessions; 75,445 tool calls), so the speedup does not change the answer. The new arm wins in both orders, including when it runs first with the least favourable page cache. Every rig process was reaped: zero leftover daemons, and the live `~/.qwen` corpus was not modified.

## 8. Round 3 adversarial audit (2026-12-11)

An open-ended line-by-line audit plus targeted adversarial probes against the JavaScript authority and the 0.29.9 base helper reproduced **six distinct silent-divergence classes** introduced in earlier rounds (all `head != JS`, `base == JS`). Every class is fixed, covered by permanent Rust and TypeScript regression tests, and backed by mutation witnesses (**6/6 killed**, source restored byte-for-byte).

### 8.1 Cross-partition float sum past 2^53

`scan_usage_file_mt_unix` previously checked `merge_is_exact()` on each partition independently, missing the case where every partition stays below 2^53 (`5e15 + 1`) while their combined sum exceeds 2^53 (`10_000_000_000_000_002` merged vs `10_000_000_000_000_000` in sequential/JS). The guard now sums `float_input_abs` across all partitions and rescans sequentially whenever `!(total_float_input_abs < 2^53)`.

### 8.2 Renamed `>= 16 MiB` session matching `keep_exec_id_sessions`

In `--projects-dir --omit-execution-ids --manifest-stdin`, `force_keep_exec_ids` is computed from the filename UUID, while Partition 0 flips `collect_exec_ids = true` dynamically if the header `sessionId` is in `keep_exec_id_sessions`. Partitions 1..N never parse the header and `merge_usage_partitions` overwrote `omit_exec_ids`, dropping every execution ID on renamed `>= 16 MiB` transcripts. `scan_usage_file_mt_unix` now checks Partition 0's `omit_exec_ids` against `omit_exec_ids_default && !force_keep_exec_ids` and rescans sequentially on mismatch.

### 8.3 Valid JSON nested deeper than `JsonParser`'s 256-level cap

`last_recoverable_json_object` previously ignored `parser.hit_depth_limit`, treating a valid deeply-nested `ui_telemetry` line (270 levels, accepted by V8 `JSON.parse`) as an unrecoverable syntax error and silently dropping the telemetry event. `last_recoverable_json_object` now returns `Result<Option<&[u8]>, ()>` and fails closed (`Err(())`) on `hit_depth_limit`.

### 8.4 `<= 64 KiB` nested `forkedFrom` re-stringification invariance

For `<= 64 KiB` UTF-16 lines carrying `"forkedFrom"`, JS `retainTranscriptRows` runs `JSON.parse` + `Object.hasOwn(record, 'forkedFrom')` + `JSON.stringify(record)`. This can unescape `\uXXXX` into `ui_telemetry`, `forkedFrom`, or `timestamp`, hoist integer-index keys (`"0"`) ahead of top-level `"timestamp"`, or drop nested timestamps under shadowed duplicate keys. `nested_fork_restringify_safe` now fails closed on `<= 64 KiB` UTF-16 nested-`forkedFrom` lines whenever `\u` is present, two or more raw `"timestamp"` substrings appear, or the sole `"timestamp"` is nested. Safe single-timestamp records (including the real 405 MiB `befb64c3` transcript) and `> 64 KiB` UTF-16 records stay native `ok`.

### 8.5 Raw control characters and invalid escapes in `> 64 KiB` torn-tail timestamps

`raw_last_top_level_timestamp` previously used `JsonParser::skip_string()`, which rejected raw control characters (`\t`) and invalid escapes (`\x`) in a later depth-1 `"timestamp"` value, leaving the earlier timestamp intact while JS `extractLastTopLevelTimestamp` + `unescapeJsonString` overwrites `last` with the raw unparseable string (falling back to `lastTsFallback`). It now scans with `scan_string_token` and mirrors `unescapeJsonString`.

### 8.6 Line-1 escaped `"ui\u005ftelemetry"`

The `is_first` header branch did not clear `parsed.ui_event` when `scan_usage_line_fast` escalated an escaped subtype on a line lacking the exact raw `"ui_telemetry"` substring. It now clears `parsed.ui_event = None`, matching both non-first rows and JavaScript's raw `line.includes('"ui_telemetry"')` gate.

### 8.7 Post-fix verification and upstream S6 merge

- Re-running the 12-case Round-3A adversarial suite flipped **7/12 bugs → 12/12 pass**; the 13-case Round-3B suite passed **13/13 on Node 26.12.1 and 13/13 on Node 22.23.4**, plus cross-partition `postRunApiEvents`, fork-only trailing partition, and 12,000-event execution-ID omission checks.
- Frozen 62-file fallback status stays **54 ok / 8 explicit JS recovery** (zero regression from the tightened guards).
- After merging `origin/main` (including S6 `#19981` `catalog.rs` and `#20029` restoring the main build and ratchet gates), all four vendored helpers are rebuilt from the merged crate so both S6 and S8 remain present.

### 8.8 Expert-review hardening

Addressing the three non-blocking inline suggestions from expert review:

- **Zero-allocation UTF-16 length check**: `utf16_len_lossy_exceeds(bytes, 64 * 1024)` replaces `String::from_utf8_lossy(trimmed).encode_utf16().count() > 64 * 1024` in both `parse_malformed_usage_line` and `nested_fork_restringify_safe`, using `slice::utf8_chunks()` with early exit so crafted 128 MiB invalid-UTF-8 lines allocate 0 extra bytes instead of ~384 MiB per worker.
- **Partition lifecycle**: `scan_usage_file_mt_unix` uses `spawn_scoped` and joins every started worker in partition order before returning slots, including on partial spawn failure. This replaces the shared results mutex. A spawn or join error requests a sequential rescan. The bound is on active scan workers, not transient kernel tasks during teardown.
- **Per-file early cancellation**: a per-file `cancel_file` atomic stops sibling partition workers on their next read once any partition hits a genuine fallback or triggers a sequential rescan (while letting partition 0 still parse line 1 so headerless files remain deterministically `Empty`), and returns `Fallback` directly on genuine mid-file fallback without re-reading the prefix sequentially.
- Rust unit suite expanded to **85/85** (`utf16_len_lossy_exceeds_matches_from_utf8_lossy` + `mt_partition_early_cancel_handles_midfile_fallback_and_headerless_empty`).

### 8.9 Follow-up adversarial audit

A follow-up 39-case adversarial sweep (`head` vs `base` vs JS on both Node 26 and Node 22) reproduced two additional silent-divergence classes (`head != JS`, `base == JS`) and fixed both with permanent Rust/TS regressions and mutation witnesses (**5/5 killed** across §8.8–§8.9):

- **Untrimmed 64 KiB threshold on malformed tails**: JS checks `lastLine.length <= MAX_TRAILING_PARSE_CHARS` on the untrimmed readline segment. `parse_malformed_usage_line` now measures `utf16_len_lossy_exceeds(raw_line, 64 * 1024)` before trimming, fixing leading/trailing-whitespace lines whose untrimmed length exceeds 64 KiB while trimmed length stays `<= 64 KiB`.
- **Valid non-object JSON arrays under RFC 8259 whitespace**: JS `parseLineTolerantWithIntegrity` tries `JSON.parse` first and drops valid non-object arrays (`[…]`) without running `_recoverObjectsFromLine`, while arrays surrounded by non-JSON JS whitespace (such as BOM `\uFEFF`, NBSP `\u00A0`, or `\x0c`) throw in `JSON.parse` and recover inner objects. `last_recoverable_json_object` now checks `trim_json_ws(line)` (spaces/tabs/CR/LF only) and returns `Ok(None)` for valid JSON arrays (and `Err(())` on `hit_depth_limit`), matching JS across both forms.

### 8.10 Nested partition refusal coverage (#20131 review R1-1 and follow-up)

The outer-pool refusal test originally used 425–1275 B sessions, which never reach `scan_usage_file_mt_unix`, so no committed test drove the nested refusal level. It now adds a fourth session padded past `USAGE_SINGLE_FILE_MT_MIN_BYTES` (16 MiB) and keeps the full normalized deep equality against an unrestricted `--threads 4` control for both `--files-stdin` and `--projects-dir`, plus per-session request/token counts and an index-permutation check. Frames are aligned to manifest order because discovery emits directory order. The fixture reuses `transcript(sessionId, lines, projectId)` instead of hand-rolling the on-disk shape, with one project per session so discovery still sees four directories.

Measured mutation witnesses (source and binary restored byte-exactly afterwards):

| Mutation                                                                                       | Committed witness                                                      | Result                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lose the sequential rescan after the partition pool returns `None`                             | TS `prlimit --nproc=1` test with the >16 MiB session                   | **KILLED** — the previous tiny-only fixture stays green under the same mutant                                                                                 |
| `merge_usage_partitions` skips a missing slot instead of returning `Fallback`                  | `missing_partition_slot_falls_back_rather_than_merging_partial_counts` | **KILLED** — a partial `ok` can never be emitted                                                                                                              |
| Drop `cancel_file` + `spawn_failed` in the nested `Err(_)` arm (the review's acceptance check) | `partially_refused_partition_pool_requests_sequential_rescan`          | **KILLED** — the TS `prlimit` test alone cannot see it, because total refusal leaves every slot empty and the `results.first()` guard already forces a rescan |

`prlimit` cannot produce partial nested refusal deterministically: `RLIMIT_NPROC` is per-UID, so it refuses every creation. Following the review's preferred option, the injectable-spawn seam now extends to the partition loop. `scan_usage_file_mt_unix` is a thin wrapper over `scan_usage_file_mt_unix_with`, which takes the same kind of spawn closure as `run_usage_worker_pool_with`; the per-partition closure is boxed because its type is built inside the function and cannot be named by a caller. The happy path is unchanged apart from that one small allocation per partition. The new test builds a >16 MiB session, refuses the third spawn so partitions 0 and 1 really run, and asserts `None` (sequential rescan) with exactly three attempts, against an unrefused control that merges into one `ok` carrying all 40 requests. The `LD_PRELOAD` `EAGAIN` matrix is retained as binary-level corroboration: at `FAIL_AT=2/3/4` the mutation emits `status:"fallback"` where the fixed helper emits `status:"ok"`, while `FAIL_AT=0/1/5/6` are identical.

**Single-line acceptance (#20224 review R1-1).** Deleting only `spawn_failed = true;` from the nested `Err(_)` arm used to leave the witness green: the arm still sets `cancel_file`, the two live partitions observe it and return `Fallback`, and the `results.first()` let-else already yields `None`. In production the surviving partitions can finish their ranges before the cancel lands, giving `[Ok, Ok, None, None]` with `need_rescan` false, so `merge_usage_partitions` returns `Fallback` and `scan_one_usage_file_with_base` propagates it as `status:"fallback"` instead of rescanning. The witness now removes that race: the injectable spawn waits for each surviving partition's `ScopedJoinHandle::is_finished()` (bounded by a 30 s deadline) before returning, so the refusal deterministically lands after they completed. Measured: deleting only `spawn_failed = true;` — with `let mut` relaxed to `let` so the mutant still compiles under `-D warnings` — now turns the test red, and the documented pair mutation stays red. No production change was needed for this; the fix is entirely in the test's spawn seam.

The fixture is removed by a drop guard rather than a trailing `fs::remove_file`, so a panicking assertion — including a reviewer repeating the acceptance mutation — leaves nothing behind. Measured three arms: fixed cleanup under the single-line mutant fails with **0** leftover files, the previous trailing-removal form under the same mutant fails with **1** leftover (16.8 MB), and the clean fixed arm passes with **0**. The guard and the oversized fixture are now module-level (`TestUsageFile` plus `padded_usage_session(label, session, requests)`), mirroring the crate's `TestDir` precedent so the neighbouring oversized tests can adopt them; the extraction was re-measured and the single-line mutant is still killed with **0** leftovers. The hoisted items carry `#[cfg(unix)]`: the oversized threshold they reference is Unix-only, and without the gate the fixture itself adds an E0425 to the Windows test profile. The gate removes that error only — the profile's remaining Windows test-profile errors are main's own and outside this PR. Request timestamps advance one second per row so they stay monotonic for the 10k-row neighbouring fixtures that may adopt the helper. A committed witness (`padded_usage_session_guard_removes_fixture_even_on_panic`) panics inside a worker thread and asserts the guard removed the fixture.

Rust release suite after this round: **103/103** with `-D warnings` — a historical snapshot of the round that wrote this section, not a claim about the merged tree: after merging main's W-series work and adding the panic-path drop-guard witness, the suite at the conflict-resolution head runs **151/151**, with this PR's witness re-measured green there. The counts in §8.8–§8.9 belong to the earlier change.

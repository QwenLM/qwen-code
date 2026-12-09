# Deduplicating the depth-1 key walk in the native session scanner

[English](2026-12-08-rust-depth1-keywalk-dedup.md) | [简体中文](2026-12-08-rust-depth1-keywalk-dedup.zh-CN.md)

- **Status:** Implemented (PR #19571, item 1 of #19515)
- **Related issues:** Part of #19402; item 1 of #19515. Follows the Rust usage scanner in [2026-12-07-rust-usage-scanner.md](2026-12-07-rust-usage-scanner.md).

## Problem

Three functions in `packages/core/vendor/session-scan/src/qwen-session-scan.rs` walk a single top-level JSON object to reach its depth-1 keys:

- `verify_disqualified_tail` — rejects a disqualified search line whose tail is glued or carries an escaped/duplicate top-level `"type"`.
- `line_fork_check` — detects a raw top-level `forkedFrom` key.
- `scan_non_telemetry_usage_line` — reads the structural top-level `timestamp` and decides whether the JS first-raw-match row time can differ.

Each carried its own copy of the same two mechanisms: the string-token scan (opening quote, escape tracking, closing quote, index advance) and the depth bookkeeping (`{`/`}`/`[`/`]`/`,` transitions, the depth-1 key-position predicate, and the clean-close test). The copies were byte-equivalent in mechanics but had to be kept in sync by hand. A future change to the escape rule or the glued-line rule applied to one copy would silently leave the other two behind, and the three functions feed different subsystems (search, usage fallback, usage row time), so the drift would not surface as a single failing area.

## Design

Extract the **mechanism**, leave the **policy** with each caller.

- `StringToken` + `scan_string_token(b, i)` locate one string token without allocating and report `token_start`, `str_end`, `next` and `has_escape`. `None` means the closing quote is missing, which every caller already treated as a malformed line.
- `Depth1` holds `brace`, `bracket` and `expect_key`. `step(c)` returns `Continue`, `Closed` or `Malformed`; `at_key()`, `at_depth1()` and `clean_close(next, len)` expose the predicates the callers branch on.

Each function keeps its own loop, its own key policy, and its own result for a malformed or glued line. `verify_disqualified_tail` still returns a boolean at close rather than bailing; `line_fork_check` still returns `ForkCheck`; `scan_non_telemetry_usage_line` still returns `Result` and still advances `i` through `JsonParser` inside its key branch.

### Why not one shared skeleton

A single walker driving all three would need a visitor with at least six hooks: initial key expectation, key handler, non-key handler (only the usage walk has one), close result, malformed result, and fall-through result — plus the ability for a handler to advance the cursor. That is more machinery than the three loops it replaces, and it would put indirect dispatch in the scanner's hottest path. Sharing only the mechanism removes the duplication that can drift while keeping each policy readable and each loop monomorphic.

### Scope

The three depth-1 key walks only. `has_trailing_after_first_object` also scans strings and tracks brace depth, but it has no bracket tracking, no key position and no key policy — a different, simpler shape. It is deliberately left alone.

## Verification

Behaviour must stay identical, so the evidence is differential rather than assertion-based.

- Rust unit tests: 17 passed, 0 failed (`rustc --edition=2021 -O -D warnings --test`). Coverage was settled by a mutation sweep enumerated **per conjunct** over two surfaces, and **per decision outcome**: for every bail, both the value it returns and the walk that skips it. The helper surface (24 cells): string start offset, escape skip length, escape flag, key slice bounds, cursor advance; each of `at_key`'s three conjuncts and the pair together; each of `at_depth1`'s two; each of `clean_close`'s two; each of the comma arm's two depth conjuncts, the whole guard, and its assignment polarity; the stray-`]` guard under both underflow and skip; the close guard's skip; and the brace/bracket increments and decrements. The wiring surface (24 cells): each caller's `clean_close` result under three variants, its initial `expect_key`, its `Malformed` mapping under both a changed return value and a skipped bail, and its cursor advance on the `Continue` and `Closed` arms. **All 48 are killed; none survives.**
- The enumeration was corrected three times, and every correction came from review rather than from the sweep itself. First it covered only the shared predicates, leaving each call site's wiring unguarded — a reviewer showed that `verify_disqualified_tail`'s two negative-only fixtures let both `clean_close(i, len)` → `bracket == 0` and → `false` survive, the first accepting a glued tail and dropping the second record, the second killing the ~95% fast path. Then it still mutated `at_key` only by its `expect_key` conjunct: a second reviewer showed both of its **depth** conjuncts were unmutated, and dropping either lets a key-shaped token inside a nested open be read as a top-level key — `{{"timestamp":"t"}}` would report a structural timestamp it does not have. Sweeping the remaining conjuncts also surfaced the comma arm's bracket conjunct. Third, a sandboxed verifier re-ran the sweep with the stray-`]` bail **skipped** rather than its return value changed, and four cells survived: every stray-`]` fixture re-opens a bracket afterwards, so `clean_close` rejects the line even when the bail never fires. The earlier sweep had only underflowed the depth or changed the returned value, never kept the walk well-formed past the stray `]`. A sibling test with no re-opened bracket kills all four, and the same dimension was then swept at the remaining decision points (close guard, comma polarity) and at each caller's cursor advance. Three tests cover the cells these gaps exposed.
- Several mutants are rejected at compile time by `-D warnings` before any test runs (dead code, unused assignment, useless self-assignment, unused variable, unused parameter). A compile error is not test coverage: each was re-measured with the offending lint silenced, the parameter underscored, or the mutation rewritten as a deletion rather than a self-assignment. All are killed by tests as well. A skip that leaves the cursor unadvanced is a non-terminating mutant rather than a behaviour candidate, so the skip cells advance one byte. Each new assertion was also isolated against its own guard's mutant and is load-bearing. The two stray-`]` tests are deliberately complementary: the re-opened-bracket fixture kills the wrapping-decrement mutant, which would otherwise land back at zero and pass `clean_close`, while the no-reopen fixture kills the skip mutant, which the re-opened bracket would let `clean_close` reject.
- Core suites that consume the scanner, re-run on the tree merged with `origin/main`: `444 / 444` across `session-scanner`, `usage-scanner`, `usageHistoryService`, `tokenUsageService`, `usage-dashboard-service` and `session-search-scanner`. `session-scanner.test.ts` includes the source-digest drift guard, so it also proves the rebuilt helper matches the edited source.
- Full-repository typecheck clean.
- **Byte-identical A/B on a frozen real corpus.** 9,997 transcripts across 269 project directories (16 GiB) were copied to a snapshot so live session writes cannot move the input between arms. The pre-change and post-change x64-linux helpers were run against the same snapshot:
  - `summarize-usage --files-stdin --threads 1`: identical, 52,481,552 bytes, same sha256.
  - `search-sessions` over every project's chats directory with three queries (`timestamp`, `forkedFrom`, `assistant`): identical for all three.
  - `summarize-usage --files-stdin` at default thread count: same byte count and same line multiset, different byte order. **Control:** the pre-change helper run twice against itself also differs byte-for-byte with the same line multiset, so the ordering is inherent to multi-threaded completion order, not introduced here.
- Performance, three interleaved rounds on the same snapshot at `--threads 1`, re-measured on the merged tree: median 101.3 s before, 91.3 s after. The per-round ranges overlap (90.3–106.2 s before, 82.1–93.6 s after), so this is read as no regression rather than a measured speedup. Absolute times are higher than an earlier round measured on an idle host; both arms of a round share the same load, which is what the comparison relies on.

## Platform binaries

Every target's committed helper must carry the new source digest or the `Verify Session Scan helper` workflow reports it stale. The `session-scanner.test.ts` stamp check resolves and execs only the host platform's binary, so a green core suite on x64 says nothing about the other three — riscv64 is never covered by that test at all, since no riscv64 runner runs vitest. `x64-linux` and `riscv64-linux` are built locally by `scripts/build_session_scan.mjs`. `arm64-linux` and `arm64-darwin` cannot be cross-linked on this host — the former needs an AArch64-capable linker (`rust-lld` rejects `--fix-cortex-a53-843419` when driven by the x86_64 `cc`), the latter needs the macOS SDK. The `Verify Session Scan helper` lane builds each target on a native runner (`ubuntu-24.04-arm`, `macos-15`) and uploads `qwen-session-scan-<target>` artifacts; those two binaries were synced from that lane and are committed here, each verified to carry the new source digest and to differ from the previously committed build. Because the digest covers the whole `.rs`, any later edit to it — including a comment or a unit test — invalidates all four helpers again, so rebuilding and syncing them must be the last step before a push.

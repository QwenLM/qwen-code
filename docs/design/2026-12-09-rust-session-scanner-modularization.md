# Modularizing the Native Session Scanner Cargo Crate (Phase 1 of #19608)

[English](2026-12-09-rust-session-scanner-modularization.md) | [简体中文](2026-12-09-rust-session-scanner-modularization.zh-CN.md)

- **Status:** Implemented (Phase 1 of #19608; Phase 2 persistent daemon worker deferred to a follow-up PR)
- **Date:** 2026-12-09
- **Tracking Issue:** #19608
- **Related Prior Art:** [Rust Dual-Track Session Directory Scanner](2026-12-03-rust-session-scanner.md), [Rust Transcript Indexing](2026-12-04-rust-transcript-index.md), [Rust Session Search](2026-12-04-rust-session-search.md), [Rust Usage Scanner](2026-12-07-rust-usage-scanner.md), [Rust Artifact Scanner](2026-12-07-rust-artifact-scanner.md), [Rust PR Command Scanner](2026-12-07-rust-pr-command-scanner.md)

## Problem Statement

`packages/core/vendor/session-scan/src/qwen-session-scan.rs` grew to **15,095 lines** at the merge base this split lands on (12,223 at the branch point; base-branch scanner work grew it before the merge) in a single zero-dependency Rust source file compiled directly with `rustc`. It now hosts nine CLI subcommands (`scan-catalog`, `scan-project-ids`, `prune-transcript`, `verify-prefix`, `search-sessions`, `summarize-usage`, `aggregate-token-ledger`, `scan-artifacts`, `scan-pr-commands`) plus shared OS file-opening, strict JSON parsing, and SIMD SHA-256 primitives.

Keeping all capabilities inside one file creates constant merge contention across parallel native scanner work (#19401, #19402, #19515, #19595, #19604, #19605, #19606, #19607) and makes adding a persistent daemon worker (Phase 2 of #19608) unnecessarily invasive to review.

## Goals

- Split `packages/core/vendor/session-scan/src/qwen-session-scan.rs` into a standard, zero-dependency Rust 2021 Cargo binary crate (`packages/core/vendor/session-scan/Cargo.toml`, `Cargo.lock`, `src/*.rs`) with a clean acyclic module graph.
- Preserve **100% behavioral, security, and CLI wire-protocol parity** across all nine subcommands — zero logic edits and zero CLI flag or JSON/TSV output changes.
- Keep offline, deterministic compilation (`cargo build --release --frozen`) and zero third-party crate dependencies while preventing any Cargo metadata or `target/` artifacts from leaking into `dist/vendor/` or CLI/`@qwen-code/native-*` release tarballs (`@qwen-code/qwen-code-core` intentionally ships `vendor/` crate sources alongside the binaries, matching `vendor/landlock-run/src/`, while `.gitignore` excludes `target/`).
- Replace the single-file SHA-256 source stamp with a deterministic, path-and-length-framed Cargo source-tree SHA-256 covering `Cargo.toml`, `Cargo.lock`, and every `src/**/*.rs` file.
- Verify all five Rust targets (`x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, `riscv64gc-unknown-linux-musl`, `aarch64-apple-darwin`, `x86_64-pc-windows-msvc`) compile warning-free under `-D warnings` and keep all four vendored binaries synchronized.

## Non-Goals

- Implementing Phase 2 of #19608 (persistent daemon-managed native worker process, framed stdio/UDS IPC, and native-memory cache/index residency) — deferred to a dedicated follow-up PR once Phase 1 lands.
- Introducing external Cargo dependencies or changing any subcommand's algorithm, heuristics, or TypeScript caller logic.
- Changing release binary packaging paths (`packages/core/vendor/session-scan/<target>/qwen-session-scan`) or `@qwen-code/native-*` optional package layouts.

## Proposed Architecture

### 1. Cargo Crate Layout & Acyclic Module Graph

`packages/core/vendor/session-scan/` becomes a standard binary crate (`publish = false`, empty `[dependencies]`, `[profile.release]` matching prior `rustc -O -C debuginfo=0 -C strip=symbols`, committed `Cargo.lock`, and local `.gitignore` ignoring `/target`):

| Module                 | Responsibility                                                                                                                                                                                                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main.rs`          | Module declarations, `SOURCE_SHA256`, CLI argument parsing, subcommand dispatch, shared test `RecordingWriter`                                                                                                                                                                                  |
| `src/platform.rs`      | `OPEN_SAFE_FLAGS` (`O_NOFOLLOW \| O_NONBLOCK`), `OPEN_NONBLOCK_FLAGS`, `FileStamp`, `open_regular_nofollow`, `open_nonblock_following_symlinks`, `read_exact_at`, `pread_at_unix`, `find_next_newline_at`, `read_chunk_exact_or_eof`, `file_dev_ino`, `is_session_file_name`, `default_threads` |
| `src/json.rs`          | Strict RFC 8259 `JsonParser`, SWAR byte-level object member scanner (`p_*`), whitespace/line-break helpers, JSON string/number writers, `has_trailing_after_first_object`, `has_duplicate_or_valid_tail`                                                                                        |
| `src/sha256.rs`        | Scalar + x86_64 SHA-NI/AVX2 + aarch64 SHA2 compression, `Sha256`, `ChunkHashAccumulator`, `compute_chunk_root`, hex/constant-time utilities                                                                                                                                                     |
| `src/catalog.rs`       | `scan-catalog`, `scan-project-ids`, catalog record parsing, tail title/source extraction, `.title.json` sidecar reader                                                                                                                                                                          |
| `src/prune.rs`         | `prune-transcript` sequential and single-pass multi-threaded pruning + hash trailer emission                                                                                                                                                                                                    |
| `src/verify_prefix.rs` | `verify-prefix` chunk-root and linear SHA-256 verification (including x86_64 AVX2 8-way path)                                                                                                                                                                                                   |
| `src/search.rs`        | `search-sessions`                                                                                                                                                                                                                                                                               |
| `src/usage.rs`         | `summarize-usage` + collocated Rust unit tests                                                                                                                                                                                                                                                  |
| `src/ledger.rs`        | `aggregate-token-ledger`, `LEDGER_SCHEMA_VERSION` + collocated Rust unit tests                                                                                                                                                                                                                  |
| `src/artifacts.rs`     | `scan-artifacts` + collocated Rust unit tests                                                                                                                                                                                                                                                   |
| `src/export.rs`        | `project-export` streaming projection + collocated Rust unit tests                                                                                                                                                                                                                              |
| `src/pr_commands.rs`   | `scan-pr-commands` + collocated Rust unit tests                                                                                                                                                                                                                                                 |

Dependency direction is strictly layered:

- `main.rs` -> subcommand modules (`catalog`, `prune`, `verify_prefix`, `search`, `usage`, `ledger`, `artifacts`, `pr_commands`) + shared helpers (`platform::default_threads`, `sha256::*`).
- Subcommand modules -> shared foundation modules (`platform`, `json`, `sha256`) only; no subcommand module imports another subcommand module. Helpers that a second subcommand needs (`p_emit_kv`, `parse_strict_iso8601_ms` and its digit/calendar helpers) are sunk into `json.rs` verbatim rather than imported across subcommands.
- `json` and `sha256` have no dependencies on `platform` or subcommands.

### 2. Deterministic Source-Tree SHA-256 & Build Script

`scripts/build_session_scan.mjs` exports `listSessionScanSourceFiles(crateDir)` and `computeSessionScanSourceSha256(crateDir)`:

- Collects `Cargo.toml`, `Cargo.lock`, and every regular `*.rs` file recursively under `src/`, failing closed if any symlink is encountered or `src/main.rs` is missing.
- Sorts POSIX relative paths in strict ASCII code-point order (`a < b ? -1 : a > b ? 1 : 0`).
- Hashes each entry with unambiguous framing: `relPath + '\0' + byteLength + '\0' + bytes + '\0'`.
- Invokes `cargo build --manifest-path packages/core/vendor/session-scan/Cargo.toml --release --frozen --target-dir <tmp>` with `CARGO_ENCODED_RUSTFLAGS` carrying `-D warnings`, `--remap-path-prefix` for `${homedir()}=/home` and `${root}=/src`, and target-specific flags (e.g. static `rust-lld` musl flags for `riscv64-linux`), stamping `QWEN_SESSION_SCAN_SOURCE_SHA256`.
- Uses a fresh temporary `--target-dir` removed in `finally`, verifies the ELF/Mach-O/PE header on the built binary, and atomically replaces the target output via temp file + `chmod` + `rename` to avoid `ETXTBSY` on Linux.

### 3. Asset Packaging & CI Verification

- `scripts/copy_bundle_assets.js` excludes `src`, `target`, `Cargo.toml`, `Cargo.lock`, and `.gitignore` directly under `packages/core/vendor/<helper>/` so only runtime assets (prebuilt binaries and companion files such as `ripgrep/COPYING`) are copied to `dist/vendor/`.
- `.github/workflows/verify-session-scan-helper.yml` switches Windows `not(unix)` typechecking to `cargo check --release --frozen --target x86_64-pc-windows-msvc`, Rust unit tests to `cargo test --release --frozen`, independent digest verification to the canonical Cargo source-tree SHA-256, and `LEDGER_SCHEMA_VERSION` parity check to `src/ledger.rs`.
- `packages/core/src/services/session-scanner.test.ts` and `usage-scanner.test.ts` update their source anchors (`src/platform.rs`, `src/ledger.rs`, and independent Cargo source-tree SHA-256 verification).

## Design Decisions & Rationale

| Decision                 | Chosen Approach                                                                                        | Rationale                                                                                                                                                                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Crate root location      | `packages/core/vendor/session-scan/Cargo.toml` + `src/*.rs`                                            | Idiomatic Cargo layout recognized out of the box by `cargo`, `rust-analyzer`, and IDEs while preserving existing `packages/core/vendor/session-scan/<target>/` binary paths.                                                            |
| Release profile          | `opt-level = 2`, `debug = 0`, `strip = "symbols"`                                                      | Matches prior `rustc -O -C debuginfo=0 -C strip=symbols` flags and keeps four-platform binary sizes near baseline (`x64-linux` `+920` B, `riscv64-linux` `-5,504` B, `arm64-linux` `0` B, `arm64-darwin` `+16,752` B; net `+12,168` B). |
| Lockfile handling        | Commit 7-line zero-dep `Cargo.lock` and pass `--frozen`                                                | Guarantees offline deterministic builds and prevents `build_session_scan.mjs` or CI from dirtying the worktree with generated lockfiles.                                                                                                |
| Source digest framing    | Path + byte-length + content separated by NUL bytes                                                    | Prevents concatenation collisions across files and ensures any edit to `Cargo.toml`, `Cargo.lock`, or any `.rs` module invalidates stale vendored binaries.                                                                             |
| Independent verification | Workflow and core test recompute the tree hash directly rather than importing `build_session_scan.mjs` | Ensures digest bugs in the build script are caught by independent verifiers while `scripts/tests/session-scan-build.test.js` directly pins the helper's edge cases.                                                                     |

## Constraints & Risks

- **Multi-platform binary sync:** Local Linux builds refresh `x64-linux` and `riscv64-linux`; `arm64-linux` and `arm64-darwin` prebuilt binaries must be synchronized from `.github/workflows/verify-session-scan-helper.yml` CI artifacts before merge so all four targets match the new Cargo source-tree digest.
- **Per-target `#[cfg]` warnings:** Splitting into modules exposes target-conditional unused imports (`#[cfg(unix)]`, `#[cfg(not(unix))]`, `#[cfg(target_arch = "x86_64")]`) under `-D warnings`; mitigated by running `cargo check` across all five rustup targets locally and in CI.
- **Concurrent PR #19571:** PR #19571 modifies the monolithic `qwen-session-scan.rs`; whichever merges second will rebase its smaller diff onto the modular files.

## Validation Plan & Acceptance Criteria

1. **Lossless split & cross-target Rust compilation:**
   - Every original line of `qwen-session-scan.rs` **as it stands at the merge base** is accounted for in the 13 extracted modules with zero logic edits.
   - `cargo check --release --frozen` and `cargo check --release --frozen --tests` pass with `-D warnings` on all five targets (`x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, `riscv64gc-unknown-linux-musl`, `aarch64-apple-darwin`, `x86_64-pc-windows-msvc`).
   - `cargo test --release --frozen` passes all 20 collocated Rust unit tests.
2. **A/B behavioral parity against monolithic baseline:**
   - Run the complete fixture suite from `verify-session-scan-helper.yml` comparing the pre-split monolithic `x64-linux` binary against the newly built modular Cargo `x64-linux` binary across all nine subcommands (`scan-catalog`, `scan-project-ids`, `prune-transcript`, `verify-prefix`, `search-sessions`, `scan-artifacts`, `summarize-usage`, `aggregate-token-ledger`, `scan-pr-commands`) and verify byte-for-byte identical output.
3. **Node/TS build, packaging, and test gates:**
   - `scripts/tests/session-scan-build.test.js`, `scripts/tests/package-assets.test.js`, `scripts/tests/session-scan-prebuilt-targets.test.js`, and `scripts/tests/workflow-size.test.js` pass.
   - `packages/core` scanner unit test suites (`session-scanner.test.ts`, `usage-scanner.test.ts`, `session-search-scanner.test.ts`, `session-artifact-scanner.test.ts`, `pr-command-scanner.test.ts`, `session-transcript-prefix-hash.test.ts`) pass.
   - `npm run build`, `npm run typecheck`, and `npm run lint` pass cleanly.
4. **CI multi-platform verification:**
   - All four targets (`x64-linux`, `arm64-linux`, `riscv64-linux`, `arm64-darwin`) are synced to the Cargo source-tree SHA-256 and pass `.github/workflows/verify-session-scan-helper.yml`.

## Follow-up Work

- **Phase 2 of #19608 (Persistent Daemon Worker):** Layer an optional long-lived daemon-managed worker module (`src/worker.rs`) with framed stdio/UDS IPC and native-memory cache/index residency on top of these modular capabilities while keeping one-shot CLI invocation intact as fallback.

# Rust Session Scan S3: x64-darwin / x64-win32 Prebuilt Coverage and Deferred Review Items

[English](2026-12-19-rust-session-scan-s3-targets-review.md) | [简体中文](2026-12-19-rust-session-scan-s3-targets-review.zh-CN.md)

- **Status:** Implemented locally; four prebuilt binaries pending CI backfill (see §6)
- **Date:** 2026-12-19
- **Baseline commit:** `f35841226fd2d6877de95daf32ed306289c032f8`
- **Builds on:** [#21164 persistent worker](rust-session-scan-persistent-worker.md), [#21165 walk-contained](2026-12-17-rust-walk-contained-managed-glob.md)

---

## 1. Problem Statement & Current State

Two performance PRs landed the Rust session-scan helper's persistent `worker` lifecycle (#21164) and the `walk-contained` operator for the contained native glob path (#21165). The vendored zero-dependency crate at `packages/core/vendor/session-scan` ships prebuilt binaries for four targets (`x64-linux`, `arm64-linux`, `riscv64-linux`, `arm64-darwin`); `x64-darwin` and `x64-win32` were ripgrep-only, so those installs silently fell back to the JavaScript scanner.

A maintainer review left four Rust items deferred. They were deferred precisely because **any** Rust source edit moves the embedded source digest (`--source-sha256`) and forces a rebuild of **every** committed binary — work that only makes sense alongside a target-coverage change that already triggers a full rebuild. This slice (S3) does both together.

## 2. Goals & Scope Boundaries

### Goals

1. Extend prebuilt target coverage to `x64-darwin` and `x64-win32` so those platforms get a real binary and the same digest/parity verification as the existing four, and ship `session-scan` for them in the release matrix.
2. Fold in the four deferred Rust review items (a–d in §3.2).

### Non-Goals & Strict Boundaries

- The TypeScript-side review follow-ups owned by #21376 (`session-scanner-worker-lifecycle.ts`, `glob-contained-native.ts`, `run-qwen-serve.ts`, their tests, and the persistent-worker design docs) are untouched.
- No `walk-contained` parity battery is added here; that remains a separate follow-up (the existing battery applies to the new targets).
- The crate stays zero-dependency. No cross toolchain is installed on the host; binaries that cannot be cross-compiled locally are backfilled from CI, never fabricated.

## 3. Proposed Solution & Design Decisions

### 3.1 Prebuilt target coverage (Part 1)

- **CI matrix** (`.github/workflows/verify-session-scan-helper.yml`): add `x64-darwin` (`macos-15-intel`, native) and `x64-win32` (`windows-2022`, native MSVC). `x64-darwin` runs the Rust unit tests natively; `x64-win32` builds natively and is gated by the digest + parity battery (its native `cargo test` is skipped — see the pre-existing Windows test dead-code constraint in §4, the same way `riscv64-linux` skips native tests). A job-level `defaults.run.shell: bash` makes the existing bash run blocks work on the Windows runner (git-bash). A per-entry `binary_suffix` (`''` / `'.exe'`) threads the Windows `.exe` name through the rebuild path, the artifact upload path, and the committed-binary path; the `file` diagnostic is guarded by `command -v` so its absence on Windows is harmless.
- **Parity battery** (`.github/scripts/verify-session-scan-helper-parity.cjs`): a single `isUnix = process.platform !== 'win32'` guard skips the Unix-only fixtures (FIFO via `mkfifo`, nofollow symlink refusal) that Windows cannot express. The digest check and all cross-platform behavioral parity still run on every target. The Unix path is byte-for-byte unchanged (`isUnix` is true there).
- **Release shipping**: `scripts/release-packages.mjs` adds `session-scan` to `requiredTools` for `darwin-x64` and `win32-x64`; `.github/scripts/sdk-release-package.mjs` adds the two matching `REQUIRED_SDK_NATIVE_BINARIES` entries. `packages/core/src/services/session-scanner.ts` adds both targets to `PREBUILT_SESSION_SCAN_TARGETS`, so `inspectSessionScannerHealth` reports them as shipped (`missing_package` when the helper is absent) instead of ripgrep-only.
- **Guards**: `session-scan-prebuilt-targets.test.js` now pins that every native platform ships `session-scan` and that `PREBUILT_SESSION_SCAN_TARGETS` equals the release-shipped set; `verify-session-scan-helper-workflow.test.js` pins one matrix job per shipped target and the Windows `.exe` suffix; `package-scripts.test.js` updates the historical 5-package Unix executable count (9 → 10, darwin-x64 gains session-scan). The release-packaging fixtures iterate `requiredTools` dynamically and adapt automatically.

### 3.2 Deferred Rust review items (Part 2, `src/walk_contained.rs`)

- **(a) Drop the redundant per-child `canonicalize`.** For a genuine directory entry (`ft.is_dir() && !ft.is_symlink()`), `item.abs_dir` is already canonical by induction: the root is canonicalized once, and each descended child is a real directory joined onto a canonical parent. The extra `fs::canonicalize(&entry_path)` re-resolved every path component, costing O(depth) extra syscalls per directory on the hot path. The child now uses `entry_path` directly with the existing `is_within_canonical_root` (`starts_with`) prefix check, preserving the same containment guarantee. The symlink branch is unchanged.
- **(b) Pin the `OpaqueFallback` fail-open branch.** A symlinked / oversized / non-UTF-8 / unreadable ignore file maps to `NegateAll`; over-pruning here is unrecoverable by the TypeScript post-filter. New Unix-only Rust fixture: root `.gitignore` ignores `build/`, a **symlinked** `packages/a/.gitignore` whose target contains `!build/`, and `packages/a/build/keep.ts` must survive while root `build/root.o` stays pruned.
- **(c) Consolidate and extend the soundness fixture.** The standalone `a[*]b/` fixture hit the same `line.contains('[')` fail-open guard as `[!a]dir/`; it is folded into `conservative_soundness_fails_open_on_bracket_escape_tab_and_non_ascii_rules`, extended with a tab rule (`tab\tdir/`) and a negated non-ASCII rule (`!数据/` in a nested `.gitignore`, exercising the `NegateAll` path). Each kept directory would be pruned if its rule were interpreted literally, so survival pins the guard.
- **(d) Parser-level flag test.** `parse_args_sets_fallback_on_dir_symlink_flag` asserts `--fallback-on-dir-symlink` sets `fallback_on_dir_symlink` on the parsed args (and that the default is false), so a parser regression is caught without an end-to-end TypeScript parity test.

## 4. Constraints, Risks & Mitigations

| Risk / Constraint                                                                                             | Mitigation                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host can only cross-compile `x64-linux` and `riscv64-linux` (no arm64/darwin/win32 cross linker or macOS SDK) | Rebuild those two locally; backfill `arm64-linux`, `arm64-darwin`, `x64-darwin`, `x64-win32` from the `Verify Session Scan helper` CI artifacts (§6). Never fabricate a binary.                                                                                                                                                    |
| Moving the digest leaves the two committed `arm64-*` binaries stale until backfill                            | The digest guard (`session-scan-build.test.js`) passes for the rebuilt `x64-linux`/`riscv64-linux` and reds only on the stale `arm64-*` pending backfill — an explicit, reported pending state, not a fabricated green.                                                                                                            |
| Windows cannot express FIFO / nofollow-symlink fixtures                                                       | `isUnix` guards skip exactly those fixtures on Windows; digest + cross-platform parity still gate the Windows binary. The Unix path is unchanged and re-verified locally.                                                                                                                                                          |
| Shared-path Rust edit could break a non-host target                                                           | `cargo check --release -D warnings` (production, non-test) passes on all 6 targets, including the new `x86_64-apple-darwin` and `x86_64-pc-windows-msvc`.                                                                                                                                                                          |
| Pre-existing Windows test dead code blocks native `cargo test`                                                | `cfg(unix)` test helpers in `search_text.rs` / `dir_fingerprint.rs` / `usage.rs` are dead code under `not(unix)` and trip `-D warnings` (outside this slice's `walk_contained.rs` scope). The Windows job skips native `cargo test` and is gated by digest + parity, like `riscv64-linux`; fixing those test gates is a follow-up. |
| A literal tab (0x09) is forbidden in Windows filenames                                                        | The tab-named directory pinning the tab fail-open branch is `#[cfg(unix)]`; the tab rule itself still fails open on every platform.                                                                                                                                                                                                |

## 5. Verification

- **Rust unit tests:** `QWEN_SESSION_SCAN_SOURCE_SHA256=000000000000 CARGO_ENCODED_RUSTFLAGS="-D\x1fwarnings" cargo test --offline` → **179 passed, 0 failed** (was 178; +2 new fixtures, −1 folded).
- **6-target production cross-check:** `cargo check --release --offline --target <t>` with `-D warnings` passes for `x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, `aarch64-apple-darwin`, `riscv64gc-unknown-linux-musl`, `x86_64-pc-windows-msvc`, `x86_64-apple-darwin`. (The Windows _test_ module has pre-existing dead code — see §4 — so `--all-targets` is not clean there; the production check is what the workflow's Windows cross-typecheck step runs.)
- **Mutation witnesses (each KILLED, then restored):**
  - (b) `OpaqueFallback => parent` (treat as Missing) → `symlinked_nested_gitignore_fails_open_and_keeps_root_ignored_build` FAILED (keep.ts pruned).
  - (c) disable the `unsafe_syntax` guard → `conservative_soundness_fails_open_on_bracket_escape_tab_and_non_ascii_rules` FAILED (`a[x]b/f.ts` pruned).
  - (d) `--fallback-on-dir-symlink` arm sets `false` → `parse_args_sets_fallback_on_dir_symlink_flag` FAILED.
  - (a) is behavior-preserving: the containment escape / sibling-prefix / symlink-loop tests pass unchanged (12/12 `walk_contained` tests).
- **Script guards:** `session-scan-prebuilt-targets.test.js` (1/1), `session-scan-split-audit.test.js` (17/17), `verify-session-scan-helper-workflow.test.js` (10/10), `sdk-release-package.test.js` (12/12), `package-scripts.test.js` (75 passed, 1 skipped), `package-assets.test.js` (all passed). `session-scan-build.test.js`: 13/14 — the single failure is the stale `arm64-linux`/`arm64-darwin` digest pending backfill.
- **Unix parity battery:** `node .github/scripts/verify-session-scan-helper-parity.cjs <committed x64-linux> <rebuilt x64-linux>` passes after the platform guards (Unix path unchanged).
- **Core/CLI unit tests:** `session-scanner-health.test.ts` (4/4), `session-scanner.test.ts` + `session-scanner.compact-turn.test.ts` (81/81), `daemon-status.native-scanner.test.ts` (9/9).
- **Build & typecheck:** `npm run build` and `npm run typecheck` clean.

## 6. Acceptance Criteria & Backfill Follow-Up

- [x] CI matrix builds and verifies `x64-darwin` and `x64-win32` with the same digest/parity battery; release matrix and `PREBUILT_SESSION_SCAN_TARGETS` ship both.
- [x] Rust review items (a)–(d) landed with mutation/fixture evidence; 6-target `-D warnings` cross-check clean.
- [x] `x64-linux` and `riscv64-linux` rebuilt locally to source digest `59150ae60f7a9ae4216452d6e5eb735a144b63775530e2c87fc74f5fd3fcbd71`.
- [ ] **Backfill (requires a pushed CI run; not done in this local slice):** obtain the four pending binaries from the `Verify Session Scan helper` run and commit them, then extend the digest guard to all 6 targets.
- [ ] **Follow-up:** gate the pre-existing `cfg(unix)` test helpers in `search_text.rs` / `dir_fingerprint.rs` / `usage.rs` so the Windows test module compiles under `-D warnings`, then re-enable native `cargo test` for `x64-win32`; add `walk-contained` parity checks to the helper battery.

### Backfill procedure

The workflow uploads each rebuilt binary as artifact `qwen-session-scan-<target>` (the upload step runs `if: always()`, so artifacts exist even when the committed-vs-rebuilt step reds on a stale/missing binary). For each pending target:

```bash
gh run download <run-id> -p 'qwen-session-scan-arm64-*' -p 'qwen-session-scan-x64-darwin' -p 'qwen-session-scan-x64-win32' -D <dir>
# Each artifact downloads as a directory named qwen-session-scan-<target>.
# Before installing, verify the embedded digest equals the CURRENT source digest:
SRC=$(node scripts/build_session_scan.mjs --print-source-sha256)
grep -aF "$SRC" <dir>/qwen-session-scan-<target>/qwen-session-scan[.exe]
# Then install (win32 keeps the .exe leaf):
install -m 0755 <dir>/qwen-session-scan-arm64-linux/qwen-session-scan-arm64-linux packages/core/vendor/session-scan/arm64-linux/qwen-session-scan
install -m 0755 <dir>/qwen-session-scan-arm64-darwin/qwen-session-scan-arm64-darwin packages/core/vendor/session-scan/arm64-darwin/qwen-session-scan
install -m 0755 <dir>/qwen-session-scan-x64-darwin/qwen-session-scan-x64-darwin packages/core/vendor/session-scan/x64-darwin/qwen-session-scan
install -m 0644 <dir>/qwen-session-scan-x64-win32/qwen-session-scan-x64-win32.exe packages/core/vendor/session-scan/x64-win32/qwen-session-scan.exe
```

After backfill, extend the target list in `session-scan-build.test.js` ("embed the current source digest in every shipped target") from the current four to all six, and re-run the three session-scan script guards plus the helper workflow.

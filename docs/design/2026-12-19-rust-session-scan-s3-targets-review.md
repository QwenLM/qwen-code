# Rust Session Scan S3: x64-darwin / x64-win32 Prebuilt Coverage and Deferred Review Items

[English](2026-12-19-rust-session-scan-s3-targets-review.md) | [简体中文](2026-12-19-rust-session-scan-s3-targets-review.zh-CN.md)

- **Status:** Implemented; all six prebuilt binaries committed at source digest `ff0869ab37ea` (see §6)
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
- **Release shipping**: `scripts/release-packages.mjs` adds `session-scan` to `requiredTools` for `darwin-x64` and `win32-x64`; `.github/scripts/sdk-release-package.mjs` adds the two matching `REQUIRED_SDK_NATIVE_BINARIES` entries. `packages/core/src/services/session-scanner.ts` adds both targets to `PREBUILT_SESSION_SCAN_TARGETS`, so `inspectSessionScannerHealth` reports them as shipped (`missing_package` when the helper is absent) instead of ripgrep-only. `packages/desktop/scripts/prepare-runtime.js` keeps a self-contained copy of that matrix so it stays runnable inside isolated desktop fixtures; its `darwin-x64`/`win32-x64` entries gain `session-scan` too — otherwise a split-layout desktop runtime missing the helper exits 0 and silently ships without it, unlike `darwin-arm64`/Linux. That table is only the fallback: when `QWEN_CODE_ROOT` points at a checkout carrying `scripts/release-packages.mjs`, its own per-target `requiredTools` decide, so a 0.30.8 source tree (ripgrep only for those two targets) still bundles rather than demanding a helper it never shipped; an explicit declaration is enforced directly even when no `session-scan` directory exists, while a missing or broken module keeps the strict table. Early releases whose module loads but predates `NATIVE_PLATFORM_SPECS` (e.g. v0.29.4, which shipped only the arm64 macOS helper) are treated as the pre-S3 table rather than a broken matrix. The same mixed-version rule covers release tooling whose scripts ride `github.workflow_sha` while artifacts come from the selected release commit: `macos-native-helpers.mjs` (list, write-sums, apply, verify-standalone, required-tools) and `check-release-tarball-exec-bits.mjs` take the selected checkout's tool declaration through `--release-root` / `QWEN_RELEASE_ROOT` or a validated `--required-tools-json` / `QWEN_RELEASE_REQUIRED_TOOLS` payload. The signing workflow never runs code from the release commit beside Apple credentials: a credential-free `required-tools` job checks out only the release declaration, runs the workflow-pinned extractor and passes the plain JSON map as a job output; the signing step receives only that data and the pinned script validates targets and tool names.
- **Guards**: `session-scan-prebuilt-targets.test.js` now pins that every native platform ships `session-scan`, that `PREBUILT_SESSION_SCAN_TARGETS` equals the release-shipped set, and that the desktop table mirrors the release matrix for every desktop target — the only PR-time gate on that copy, since `test-release.js` runs in `desktop-release.yml` alone; `verify-session-scan-helper-workflow.test.js` pins one matrix job per shipped target and the Windows `.exe` suffix; `package-scripts.test.js` updates the historical 5-package Unix executable count (9 → 10, darwin-x64 gains session-scan). The release-packaging fixtures (native package staging and the SDK tarball gate) iterate `requiredTools` dynamically and adapt automatically; the desktop `prepare-runtime.js` fixture seeds its binaries explicitly, so it does not, and was updated alongside the table.

### 3.2 Deferred Rust review items (Part 2, `src/walk_contained.rs`)

- **(a) Drop the redundant per-child `canonicalize`.** For a genuine directory entry (`ft.is_dir() && !ft.is_symlink()`), `item.abs_dir` is already canonical by induction: the root is canonicalized once, and each descended child is a real directory joined onto a canonical parent. The extra `fs::canonicalize(&entry_path)` re-resolved every path component, costing O(depth) extra syscalls per directory on the hot path. The child now uses `entry_path` directly with the existing `is_within_canonical_root` (`starts_with`) prefix check, preserving the same containment guarantee. The symlink branch is unchanged.
- **(b) Pin the `OpaqueFallback` fail-open branch.** A symlinked / oversized / non-UTF-8 / unreadable ignore file maps to `NegateAll`; over-pruning here is unrecoverable by the TypeScript post-filter. New Unix-only Rust fixture: root `.gitignore` ignores `build/`, a **symlinked** `packages/a/.gitignore` whose target contains `!build/`, and `packages/a/build/keep.ts` must survive while root `build/root.o` stays pruned.
- **(c) Consolidate and extend the soundness fixture.** The standalone `a[*]b/` fixture hit the same `line.contains('[')` fail-open guard as `[!a]dir/`; it is folded into `conservative_soundness_fails_open_on_bracket_escape_tab_and_non_ascii_rules`, extended with a tab rule (`tab\tdir/`) and a negated non-ASCII rule (`!数据/` in a nested `.gitignore`, exercising the `NegateAll` path). Each kept directory would be pruned if its rule were interpreted literally, so survival pins the guard.
- **(d) Parser-level flag test.** `parse_args_sets_fallback_on_dir_symlink_flag` asserts `--fallback-on-dir-symlink` sets `fallback_on_dir_symlink` on the parsed args (and that the default is false), so a parser regression is caught without an end-to-end TypeScript parity test.

## 4. Constraints, Risks & Mitigations

| Risk / Constraint                                                                                             | Mitigation                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host can only cross-compile `x64-linux` and `riscv64-linux` (no arm64/darwin/win32 cross linker or macOS SDK) | Rebuild those two locally; backfill `arm64-linux`, `arm64-darwin`, `x64-darwin`, `x64-win32` from the `Verify Session Scan helper` CI artifacts (§6). Never fabricate a binary.                                                                                                                                                    |
| Moving the digest leaves committed binaries stale until backfill                                              | Backfill is complete: all six binaries embed `ff0869ab37ea`, and the digest guard (`session-scan-build.test.js`) now derives its target list from the release matrix instead of a hardcoded four, so a future target cannot slip past it.                                                                                          |
| Requiring `session-scan` on the two new platforms breaks bundling of already-published CLI packages           | `release-sdk.yml` defaults to `npm_latest`, which bundles the published stable CLI (0.30.6, 0.30.8, and 0.30.9 ship ripgrep only there). `nativeToolShipsAtVersion` gates the two late targets at 0.30.10 for every consumer that reads a published package; builds from the working tree stay unconditionally strict.             |
| Windows cannot express FIFO / nofollow-symlink fixtures                                                       | `isUnix` guards skip exactly those fixtures on Windows; digest + cross-platform parity still gate the Windows binary. The Unix path is unchanged and re-verified locally.                                                                                                                                                          |
| Shared-path Rust edit could break a non-host target                                                           | `cargo check --release -D warnings` (production, non-test) passes on all 6 targets, including the new `x86_64-apple-darwin` and `x86_64-pc-windows-msvc`.                                                                                                                                                                          |
| Pre-existing Windows test dead code blocks native `cargo test`                                                | `cfg(unix)` test helpers in `search_text.rs` / `dir_fingerprint.rs` / `usage.rs` are dead code under `not(unix)` and trip `-D warnings` (outside this slice's `walk_contained.rs` scope). The Windows job skips native `cargo test` and is gated by digest + parity, like `riscv64-linux`; fixing those test gates is a follow-up. |
| A literal tab (0x09) is forbidden in Windows filenames                                                        | The tab-named directory pinning the tab fail-open branch is `#[cfg(unix)]`; the tab rule itself still fails open on every platform.                                                                                                                                                                                                |

## 5. Verification

- **Rust unit tests:** `QWEN_SESSION_SCAN_SOURCE_SHA256=000000000000 CARGO_ENCODED_RUSTFLAGS="-D\x1fwarnings" cargo test --offline` → **180 passed, 0 failed** (was 178; +2 new fixtures, −1 folded).
- **6-target production cross-check:** `cargo check --release --offline --target <t>` with `-D warnings` passes for `x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, `aarch64-apple-darwin`, `riscv64gc-unknown-linux-musl`, `x86_64-pc-windows-msvc`, `x86_64-apple-darwin`. (The Windows _test_ module has pre-existing dead code — see §4 — so `--all-targets` is not clean there; the production check is what the workflow's Windows cross-typecheck step runs.)
- **Mutation witnesses (each KILLED, then restored):**
  - (b) `OpaqueFallback => parent` (treat as Missing) → `symlinked_nested_gitignore_fails_open_and_keeps_root_ignored_build` FAILED (keep.ts pruned).
  - (c) disable the `unsafe_syntax` guard → `conservative_soundness_fails_open_on_bracket_escape_tab_and_non_ascii_rules` FAILED (`a[x]b/f.ts` pruned).
  - (d) `--fallback-on-dir-symlink` arm sets `false` → `parse_args_sets_fallback_on_dir_symlink_flag` FAILED.
  - (a) is behavior-preserving: the containment escape / sibling-prefix / symlink-loop tests pass unchanged (12/12 `walk_contained` tests).
- **Script guards:** `session-scan-build.test.js` (14/14, now covering all six shipped targets), `session-scan-prebuilt-targets.test.js` (2/2, the prebuilt-target mirror and the desktop packaging table mirror), `verify-session-scan-helper-workflow.test.js` (11/11), `sdk-release-package.test.js` (12/12), `sdk-release-package.published-compat.test.js` (2/2, the pre-S3 published-package regression and the cutoff-mirror alignment), `macos-native-helpers.test.js` (8/8, adding the release-checkout matrix compatibility for signing, standalone archives and split native packages, early-release vs broken-matrix handling, payload validation and the signing isolation wiring), `package-scripts.test.js` (75 passed, 1 skipped).
- **Release-compatibility regression:** adding `session-scan` to `requiredTools` for the two new platforms initially red `macos-native-helpers.test.js` (3 of 4) and made `bundle-cli-from-npm` / version-only `validateSdkTarball` reject pre-S3 published packages. Both are fixed: the signing/exec-bit fixtures carry the new members, and the two published-package consumers gate the late targets by CLI version. The regression test pins 0.30.6, 0.30.8 and 0.30.9 as accepted and 0.30.10 as fail-closed.
- **Desktop packaging:** `node packages/desktop/scripts/test-release.js` exits 0 with the mirror fixed. Its `darwin-x64` split fixture seeds `session-scan` alongside ripgrep and stages both with checksums; a new arm deleting only the helper fails closed naming `vendor/session-scan/x64-darwin/qwen-session-scan`, where the drifted table exited 0 with the helper absent. The `win32-x64` entry is covered by the PR-time table mirror, since a Windows desktop fixture cannot run on the Linux host. Legacy `QWEN_CODE_ROOT` compatibility is pinned in both normal and split layouts: a source tree that declares ripgrep only for `darwin-x64` exits 0 with ripgrep staged, while a source matrix that fails to load falls back to the strict table and still fails closed. An early release whose module loads without `NATIVE_PLATFORM_SPECS` (v0.29.4-shaped, verified against the real v0.29.4 tree) exits 0 on both x64 targets, while a checkout that explicitly declares `session-scan` still fails closed when the whole `session-scan` directory is absent.
- **Unix parity battery:** `node .github/scripts/verify-session-scan-helper-parity.cjs <committed x64-linux> <freshly rebuilt x64-linux>` exits 0 against a genuine local rebuild (not the same file twice); the rebuild is byte-identical to the committed binary. Negative control: passing `/bin/false` as the rebuilt side exits 1, so the battery is not vacuous.
- **Guard mutation witnesses (each KILLED, then restored byte-exactly):** clearing the embedded digest in `x64-win32/qwen-session-scan.exe` alone reds the digest guard naming `x64-win32`; lowering the cutoff to 0.30.6 in `scripts/release-packages.mjs` reds the pre-S3 regression; drifting only the inline mirror reds the alignment test.
- **Source-tree strictness probe:** with a real `packages/core/vendor` tree and a 0.30.6 (and 0.30.6-nightly) dist manifest, `detectRequiredSdkNativeBinaries` still requires both late helpers (13/13); deleting one from the tree drops exactly that one (12/13), proving the requirement is presence-driven rather than a constant.
- **Core/CLI unit tests:** `session-scanner-health.test.ts` (4/4), `session-scanner.test.ts` + `session-scanner.compact-turn.test.ts` (81/81), `daemon-status.native-scanner.test.ts` (9/9).
- **Build & typecheck:** `npm run build` and `npm run typecheck` clean.

## 6. Acceptance Criteria & Backfill Follow-Up

- [x] CI matrix builds and verifies `x64-darwin` and `x64-win32` with the same digest/parity battery; release matrix and `PREBUILT_SESSION_SCAN_TARGETS` ship both.
- [x] Rust review items (a)–(d) landed with mutation/fixture evidence; 6-target `-D warnings` cross-check clean.
- [x] All six binaries embed source digest `ff0869ab37eab8680f72c8368092f7f872a9f50866cd13f6395bda17fc998b1e`: `x64-linux` and `riscv64-linux` rebuilt locally, the other four backfilled from `Verify Session Scan helper` run `50471494666` after verifying format and embedded digest.
- [x] Digest guard covers every shipped target by deriving the list from `NATIVE_PLATFORM_SPECS` (with the `.exe` leaf from `NATIVE_VENDOR_TOOLS`), not a hardcoded four.
- [x] Published-package compatibility preserved: `macos-native-helpers` fixtures carry the new members, and `nativeToolShipsAtVersion` gates the two late targets at 0.30.10 in `bundle-cli-from-npm` and the SDK tarball validator.
- [x] `x64-win32/qwen-session-scan.exe` committed mode `100644`, matching `ripgrep/x64-win32/rg.exe` and the procedure below. The helper workflow's committed-binary assertion is platform-aware for the same reason (`test -f` on win32, `test -x` elsewhere), mirroring `check-release-tarball-exec-bits.mjs`, which already excludes `-win32` from exec-bit enforcement; a workflow test pins that branch.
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

The digest guard in `session-scan-build.test.js` ("embed the current source digest in every shipped target") reads its target list from the release matrix, so a future target is covered without editing the test. Re-run the session-scan script guards plus the helper workflow after any backfill.

### Published-package version cutoff

`requiredTools` describes the tree being built, but two consumers read an **already published** CLI package instead: `bundle-cli-from-npm.js` (used by `release-sdk.yml`'s default `npm_latest` mode) and `detectRequiredSdkNativeBinaries` (manifest-derived and version-only inference). Both would demand a helper that releases cut before this landed never shipped on Intel Mac / Windows. `nativeToolShipsAtVersion(tool, vendorDir, cliVersion)` returns false only for `session-scan` on `x64-darwin`/`x64-win32` below 0.30.10, and is mirrored inline in `.github/scripts/sdk-release-package.mjs` because `release-sdk.yml` fetches that file standalone; an alignment test pins the mirror against the exported original across a version grid.

The cutoff names the _first stable release that could carry this change_. It moved from 0.30.7 to 0.30.9 and then to 0.30.10: 0.30.8 and 0.30.9 were both cut from `main` before this landed — measured against the published tarballs, `native-darwin-x64` and `native-win32-x64` at each of those versions still carry ripgrep only, so the 0.30.7 and 0.30.9 floors had become false rejections. Keep moving it up if another stable release ships first.

The cutoff compares the numeric core, so `0.30.6-nightly.*` builds published after this lands are not _required_ to carry the two helpers. That is deliberate: it only relaxes an assertion, never fabricates one, and builds from a working tree stay strict because `collectLegacySourceBinaries` requires every helper present in `packages/core/vendor`.

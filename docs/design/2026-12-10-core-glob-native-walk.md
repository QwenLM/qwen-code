# Native Ripgrep File-Walking Fast Path for Core `GlobTool`

[English](2026-12-10-core-glob-native-walk.md) | [简体中文](2026-12-10-core-glob-native-walk.zh-CN.md)

- **Status:** Implemented
- **Date:** 2026-12-10
- **Issue:** [#19829](https://github.com/QwenLM/qwen-code/issues/19829)
- **Related Modules:** `packages/core/src/tools/glob.ts`, `packages/core/src/tools/glob-native.ts`, `packages/core/src/tools/glob-search.ts`, `packages/core/src/services/fileDiscoveryService.ts`, `packages/core/src/utils/ripgrepUtils.ts`

## Problem Statement

While `RipGrepTool` (`grep_search`) already offloads file traversal to the bundled Rust `ripgrep` binary, the core `GlobTool` still walks repositories in JavaScript via `globStream` and evaluates `.gitignore` / `.qwenignore` rules synchronously inside `FileDiscoveryService`:

- **High latency on medium-to-large repositories:** On `qwen-code` (~21,743 non-ignored files, warm page cache, Linux x64), `GlobTool` takes **1,197–1,304 ms** median for repository-wide patterns (`**/*.ts`, `**/*session*`, `**/*.nonexistent`).
- **Severe main-thread event-loop stalls in shared ACP daemon processes:** Standard CLI and ACP daemon `GlobTool` instances omit `executionTimeoutMs`, running `globStream` and `GitIgnoreParser` directly on the main thread. Each repository-wide call stalls the event loop for **185–532 ms** median, degrading sibling sessions and control-plane endpoints (`context`, `tasks`, `stats`, `sources`).
- **Per-directory matcher heap growth:** During traversal pruning, `GitIgnoreParser` builds and caches a compiled `ignore` instance per visited directory chain, contributing to unbounded heap growth on large untracked trees (related to `#12151`).
- **Async stream teardown hazard on early limit stop:** Calling `stream.destroy()` on `globStream` (`minipass`) after hitting `MAX_GLOB_COLLECTED_ENTRIES` without an `error` listener can emit an unhandled `ERR_STREAM_DESTROYED` error from in-flight walker callbacks.

## Goals

1. Accelerate default core `GlobTool` directory traversal by offloading directory walking and `.gitignore` pruning to the already-shipped Rust `ripgrep` binary (`rg --files`), cutting repository-wide query latency by **~15x–30x** and reducing main-thread event-loop stalls from hundreds of milliseconds to single-digit milliseconds.
2. Preserve behavioral parity with `glob@14` (`globStream`) and `FileDiscoveryService` for the enumerated shapes: pattern syntax (`nocase`, `dot`, brace expansion, literal special-character escaping, `#`/`!` leading characters), `.gitignore` (root-anchored rules, nested `.gitignore`, negation re-inclusion, `.git/info/exclude`, non-git directories, external search paths), `.qwenignore` / custom ignore files, `mtimeMs` sorting, `AbortSignal` cancellation, and the `MAX_GLOB_COLLECTED_ENTRIES` boundary and `hitLimit` flag. Parity is scoped to those shapes, not claimed as bit-for-bit equivalence for every input; the declared divergences are listed under Constraints and Risks.
3. Fall back transparently to the existing JavaScript `globStream` (or worker-isolated) implementation whenever `tools.useRipgrep` is disabled, `rg` is unavailable or fails unexpectedly, or an edge-case query requires semantics `rg --files` cannot provide.

## Non-Goals

- Adding new platform binaries or adding a glob subcommand to `qwen-session-scan` (which is zero-dependency std-only Rust and does not currently ship `win32` or `x64-darwin` prebuilts).
- Accelerating `containmentRoot`-bounded / `executionTimeoutMs`-isolated Managed Session searches in this slice (see Constraints and Risks below).
- Changing the `GlobTool` parameter schema, output format, `sortFileEntries` recency ordering, or `WorkspaceFileSystem.glob` (daemon HTTP endpoint).

## Proposed Solution

### 1. Reuse Existing Ripgrep Resolution Infrastructure

Export the existing internal helpers `RipgrepSelection`, `resolveHealthyRipgrep`, `isRipgrepThreadEagain`, and `withSingleRipgrepThread` from `packages/core/src/utils/ripgrepUtils.ts`. `GlobTool` respects both `config.getUseRipgrep()` (falling back to JS when `false`) and `config.getUseBuiltinRipgrep()`, inheriting PATH-vs-bundled selection, cached health probing, executable-bit healing, and single-thread EAGAIN retry rewriting without duplicating binary management.

### 2. Native `rg --files` Walk + Streaming `Minimatch` Filtering (`packages/core/src/tools/glob-native.ts`)

Rather than passing `--iglob` to `rg` (which in `ripgrep` acts as an override that supersedes file-level `.gitignore` rules and diverges from `glob@14` syntax on extglobs, numeric brace ranges, and escaping), the native fast path splits responsibility cleanly:

1. **Pattern Eligibility & Compilation (`prepareNativeGlobPattern`)**:
   - Applies the same literal-path escaping as `glob-search.ts` (`fs.lstatSync` check + `escape()`), falling back to JS if the literal target or any ancestor of it is a symlink.
   - Rejects raw patterns with literal `.` or `..` segments before `Minimatch` `optimizationLevel: 2` can collapse `foo/../bar` or `./sub`.
   - Compiles a single `Minimatch` instance using `glob@14`'s exact options (`braceExpandMax: 10_000`, `dot: true`, `nocase: true`, `nocomment: true`, `nonegate: true`, `optimizationLevel: 2`, `platform`).
   - Rejects any expanded pattern in `matcher.globSet` or `matcher.set` that starts with an absolute root (`/`, Windows drive letter, or a `win32` UNC / drive-relative backslash root while still allowing backslash-escaped leading glob literals such as `\#note\[1\].txt` from `glob 14.0.9+`) or contains any `.`/`..` segment (including `[.][.]`, `\.\.`, `{.,..}`).
   - Derives an exact case-insensitive-safe `--max-depth` whenever no row in `matcher.set` contains `GLOBSTAR` (`**`), bounding root-only (`*.json` -> `--max-depth 1`) and fixed-depth (`sub/*.md` -> `--max-depth 2`) walks.
   - Checks leading literal directory segments (`peek/*.ts`) for symlinks and falls back to JS when found, preserving `glob@14`'s literal-prefix symlink entry semantics.

2. **Exact `.gitignore` & `.qwenignore` Alignment (`buildNativeWalkPlan`)**:
   - **External `searchDir`** (outside `projectRoot`): passes `--no-ignore` so neither `projectRoot`'s nor `searchDir`'s `.gitignore` applies.
   - **Subdirectory `searchDir` inside `projectRoot`**: walks the short ancestor chain from `projectRoot` to `searchDir` checking for symlinks (fallback) and `fileService.shouldIgnoreFile(rel + '/', fileFilteringOptions)` (short-circuits to empty when an ancestor or `searchDir` itself is ignored, avoiding `rg`'s CLI-target exemption). Runs `rg` with `cwd = projectRoot` and `targetArg = relSearchDir`.
   - **`respectGitIgnore` inside `projectRoot`**:
     - Disabled or `findGitRoot(projectRoot) === null`: passes `--no-ignore` (matching `FileDiscoveryService`, which does not enable `GitIgnoreParser` outside git repos).
     - `gitRoot === projectRoot`: passes `--no-ignore-global --no-ignore-dot --glob=!.git --glob=!.git/**` without `--no-ignore-parent`; `rg` natively stops parent traversal at `projectRoot/.git`, honoring `projectRoot/.gitignore`, `.git/info/exclude`, and nested `.gitignore` files while isolating outer directories.
     - `projectRoot` is a subdirectory of an outer git repo (`gitRoot !== projectRoot`): when `searchDir === projectRoot`, passes `--no-ignore-parent --no-ignore-global --no-ignore-dot --no-require-git --glob=!.git --glob=!.git/**`; when `searchDir` is a deeper subdirectory, falls back to JS.
   - **`respectQwenIgnore` inside `projectRoot`**: verifies that `fileService.getProjectRoot()` matches `projectRoot` (falling back to JS if an injected service is bound to a different root), then checks `fileService.getQwenIgnorePatterns()`. When non-empty, passes existing root ignore files reported by `fileService.getQwenIgnoreFilePaths()` (so injected services with custom ignore files such as `.cursorignore` never leak default `.agentignore` rules when `fileFilteringOptions` omits `customIgnoreFiles`) via `--ignore-file` for native subtree pruning, and verifies matched entries with `fileService.shouldQwenIgnoreFile(relFromProjectRoot)` to preserve exact per-file OR semantics even when `.gitignore` or a sibling custom ignore file contains a `!` negation.

3. **Streaming Collection, Early Termination, Resilience, and Bounded `lstat`**:
   - Spawns `rg --files --hidden --null --no-messages --path-separator / --threads 4 ... -- <targetArg>` off the main thread with a sanitized environment that strips any case variant of `RIPGREP_CONFIG_PATH` and sets `RIPGREP_CONFIG_PATH=""`, preventing user-level `ripgrep` config files (`--follow`, `--no-ignore`, etc.) from overriding the walk plan.
   - Streams NUL-delimited (`\0`) paths chunk-by-chunk, matching against the compiled `Minimatch` instance and checking `entryLimit` before pushing each match (preserving exact `N` vs `N + 1` `hitLimit` semantics). Once `entryLimit` is exceeded, destroys stdio streams and sends `SIGKILL` immediately.
   - Treats exit codes `0`, `1` (empty/no matches), and `2` with empty stderr (unreadable subdirectories suppressed by `--no-messages`) as valid completions. Retries once with `--threads 1` on thread-creation `EAGAIN` (`os error 11`), and falls back to JS on any remaining non-abort error.
   - Propagates `AbortSignal` cancellations immediately by killing `rg` with `SIGKILL` and rejecting with `signal.reason` without falling back to JS.
   - Stats only the collected matches (at most `MAX_GLOB_COLLECTED_ENTRIES = 1000`) via bounded concurrent `fs.promises.lstat` (concurrency `32`) to supply `mtimeMs` for `sortFileEntries`.

### 3. Dispatch in `GlobTool` and Fallback Hardening

- In `packages/core/src/tools/glob.ts`, `GlobToolInvocation.globInDirectory` tries `searchGlobDirectoryNative` before `searchGlobDirectory` when `executionTimeoutMs === undefined` and `config.getUseRipgrep?.() ?? true`.
- Keeping `glob-native.ts` out of `glob-search.ts` ensures `glob-search-worker.js` stays small and never spawns child processes inside a `worker_threads` worker that could be orphaned by `worker.terminate()`.
- In `packages/core/src/tools/glob-search.ts`, attaches a no-op `'error'` listener before `stream.destroy?.()` on `hitLimit` so the JS fallback path cannot throw an unhandled `ERR_STREAM_DESTROYED` error from `minipass`.

## Design Decisions and Rationale

| Decision                                 | Choice                                                                  | Rationale                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native engine                            | Bundled/system Rust `ripgrep` (`rg --files`)                            | Ships on all 5 supported platforms (`x64/arm64` Linux/macOS + `x64` Windows) with existing health-check and fallback code; avoids adding cross-compiled binary maintenance.                                                                                                                                                                                                                                    |
| Pattern matching layer                   | `rg --files` (no `--iglob`) + streaming `Minimatch`                     | In `rg`, positive `--iglob` overrides file-level `.gitignore` rules (leaking ignored files unless JS `GitIgnoreParser` re-filters every match, which re-introduces 136–1000 ms main-thread stalls and `#12151` cache growth) and differs from `minimatch` on extglobs/ranges/escaping. Keeping `.gitignore` in Rust and glob matching in compiled `Minimatch` gives exact parity with ~2–12 ms event-loop lag. |
| Walk-bound optimization                  | `--max-depth` from `matcher.set`, no literal-prefix directory narrowing | `--max-depth` is 100% case-insensitive sound across POSIX/APFS/NTFS; case-insensitive literal-prefix narrowing risks Unicode/case-folding mismatches on case-sensitive filesystems for marginal gain (~40 ms is already fast).                                                                                                                                                                                 |
| `containmentRoot` & `executionTimeoutMs` | Fall back to JS `globStream` / `glob-search-worker`                     | `containmentRoot` requires listing outward symlinks under their in-root name (`session/peek`, venv `bin/python`), climbing inward links with canonical-to-logical re-anchoring, and hard worker-thread termination guarantees pinned by `glob-search-worker.test.ts` and `managed-context-worker.test.ts`.                                                                                                     |

## Constraints and Risks

- **Symlink entries in non-`containmentRoot` walks:** Consistent with `RipGrepTool` (`grep_search`) and `packages/harness` `glob`, `rg --files` without `--follow` does not descend into symlinked directories and omits symlink entries during wildcard walks. Literal symlink targets (`pattern = 'link.ts'`), symlinked search roots, and literal symlinked directory prefixes (`pattern = 'peek/*.ts'`) are detected and fall back to JS `globStream`.
- **Managed Sessions (`containmentRoot` + `executionTimeoutMs`):** Continue to run through `glob-search-worker` + JS `globStream` to preserve outward symlink visibility and worker-isolation guarantees. A future persistent native helper (`#19608` Phase 2) that emits symlink dirents without following them could extend native acceleration to `containmentRoot` paths as well.
- **Root-only depth-1 queries (`*.json`):** Incur ~7 ms fixed child-process spawn overhead compared to in-process JS (~11.6 ms vs ~4.7 ms), while keeping event-loop lag lower (1.4 ms vs 2.5 ms).
- **Negated character classes in ignore files (declared divergence):** For `.gitignore` rules such as `[!a]x.ts` or `[^a]x.ts`, `rg` and `git` read a negated class, while `ignore@7` (used by `GitIgnoreParser`) reads `[!a]` as a class containing `!` and `a`, inverting the rule. The native walk follows git — with `[!a]x.ts` it keeps `ax.ts` and drops `bx.ts`/`cx.ts`, whereas the JS reference does the opposite. Aligning `GitIgnoreParser` would change existing repo-wide behavior and is out of scope; a test pins the native arm to the git semantics and records the JS difference. No tracked ignore file in this repository uses a negated class.
- **Subset identity at the collection cap:** When matches exceed `MAX_GLOB_COLLECTED_ENTRIES`, both arms return a nondeterministic subset (parallel `rg` workers; the JS walk was already unstable). The parity contract covers the collected count, the `hitLimit` flag, and the truncation message — not an identical subset across arms or across runs.
- **Per-entry skip on non-UTF-8 paths:** Any filename whose bytes are not valid UTF-8 fails strict `TextDecoder('utf-8', { fatal: true })` decoding and is skipped per entry rather than aborting the whole ripgrep walk. Undecodable entries are skipped, while a legitimate same-named `U+FFFD` path (if present) is kept and counted once; this prevents a single stray non-UTF-8 file in a large tree from forcing the entire search back onto single-threaded JS traversal. **Declared divergence from JS `globStream`:** when one directory holds both a literal `U+FFFD.ts` and an undecodable filename whose bytes (`FF 2E 74 73`) lossy-decode to the same string, JS maps both onto the legitimate on-disk path and can emit a duplicate (and set `hitLimit=true` at `entryLimit=1`), whereas the native walk skips the undecodable entry and keeps the legitimate match once; a regression test pins this pair at `entryLimit=1`.

## Validation Plan and Acceptance Criteria

1. **Unit tests (`packages/core/src/tools/glob-native.test.ts`, `glob.test.ts`, `glob-search-worker.test.ts`, `glob-dependency-security.test.ts`, `ripgrepUtils.test.ts`)**:
   - Pattern eligibility unit tests covering `maxDepth`, `#`/`!` literals, and rejection of every escaping, dot-relative, absolute, Windows drive/UNC, and over-expanded pattern.
   - Exact `entryLimit` boundary (`N` vs `N + 1`), case-insensitive dir/file matching, `mtimeMs` ordering, NUL-delimited special filenames (spaces, newlines, `[]`, `()`), empty dirs, unreadable subdirs (`0o000`), ignored subdirectory short-circuit, `.git/info/exclude`, nested `.gitignore` negation, outer-repo isolation, `.ignore`/`.rgignore` exclusion, non-git directories, `.qwenignore` negation OR semantics, symlink/containment fallbacks, ripgrep-unavailable fallback, EAGAIN single-thread retry, deterministic mid-walk `AbortSignal` cancellation, and multi-rule A/B parity against `searchGlobDirectory`.
   - All existing `GlobTool` and worker isolation tests pass without weakening.
2. **Full-repository parity check on `qwen-code`**:
   - Assert exact sorted path-set equality between `searchGlobDirectoryNative` and JS `searchGlobDirectory` across 6 patterns (`**/*.ts`, `**/*.tsx`, `**/*session*`, `packages/core/src/**/*.ts`, `*.json`, `**/*.nonexistent`).
3. **Process-isolated alternating A/B benchmark on `qwen-code`**:
   - Measure wall-clock latency and `monitorEventLoopDelay` max lag across 5 warm trials per arm in isolated processes with alternating arm order.
4. **Build, bundle, lint, typecheck, and CLI managed-worker regression verification**:
   - Run `npm run build`, `npm run typecheck`, `npm run bundle`, lint/format checks, `packages/cli` `managed-context-worker.test.ts`, and `scripts/tests/ts-file-size-ratchet.test.js`.

## Verified Results (Linux x64 Local Benchmark on `qwen-code`)

Measured on Linux x64 (Node.js v26.12.1) against the `qwen-code` worktree (~21,743 non-ignored files, warm page cache, bundled `ripgrep 15.0.0`, 5 warm trials per arm in isolated processes with alternating arm order, `entryLimit = 1000` for `GlobTool` timing and `entryLimit = 50_000` for full-repo set parity):

| Pattern                     | Arm Order    | JS `globStream` Median | JS Max Event-Loop Lag | Native `rg` Median | Native Max Event-Loop Lag | Speedup | Event-Loop Lag Reduction | Full-Repo Set Parity  |
| --------------------------- | ------------ | ---------------------: | --------------------: | -----------------: | ------------------------: | ------: | -----------------------: | :-------------------: |
| `**/*.ts`                   | `js->native` |             1,304.3 ms |              532.2 ms |            40.1 ms |                    1.7 ms |   32.5x |                   313.1x | 11,822 / 11,822 EXACT |
| `**/*session*`              | `native->js` |             1,252.0 ms |              372.5 ms |            62.8 ms |                   12.6 ms |   19.9x |                    29.6x |  1,571 / 1,571 EXACT  |
| `**/*.nonexistent`          | `js->native` |             1,196.7 ms |              185.5 ms |            68.3 ms |                    5.2 ms |   17.5x |                    35.7x |      0 / 0 EXACT      |
| `packages/core/src/**/*.ts` | `native->js` |               240.4 ms |              130.4 ms |            54.8 ms |                    7.3 ms |    4.4x |                    17.9x |  2,264 / 2,264 EXACT  |
| `*.json`                    | `js->native` |                 4.7 ms |                2.5 ms |            11.6 ms |                    1.4 ms |    0.4x |                     1.8x |      4 / 4 EXACT      |
| `**/*.tsx`                  | —            |                      — |                     — |                  — |                         — |       — |                        — |  1,869 / 1,869 EXACT  |

## Real-Environment Verification (2026-12-10, after merging `main`)

Two independent real-environment harnesses were run on Linux x64 against the merged tree. Neither uses a mock filesystem, a mock ripgrep, or a stubbed tool registry.

### 1. Shipped CLI end-to-end (`dist/cli.js`)

A real `git init` fixture repository (87 matching `.ts` files plus ignored ones, root `.gitignore` with `build/**` + `!build/keep.ts`, a `.qwenignore`, and a nested `sub/.gitignore`) was searched by the **bundled CLI binary** in headless mode (`--approval-mode yolo -o json`). Only the model was scripted, through the repository's own `integration-tests/fake-openai-server.ts`, to emit one `glob` tool call; the tool result was read back from the follow-up model request body, so the assertion observes the real tool output rather than a harness-side reconstruction. A `rg` shim on `PATH` recorded every invocation and delegated to the vendored binary, with `tools.useBuiltinRipgrep: false` selecting it.

| Assertion                                          | Result               |
| -------------------------------------------------- | -------------------- |
| Native arm CLI exit code 0                         | PASS                 |
| JS arm (`tools.useRipgrep: false`) CLI exit code 0 | PASS                 |
| Native arm really spawned `rg --files`             | PASS (1 invocation)  |
| JS arm never spawned `rg --files`                  | PASS (0 invocations) |
| Native file set equals the expected 87-file set    | PASS                 |
| JS file set equals the expected 87-file set        | PASS                 |
| Native and JS file sets identical                  | PASS                 |

Recorded native argv: `--files --hidden --null --no-messages --path-separator / --threads 4 --no-ignore-global --no-ignore-dot --glob=!.git --glob=!.git/** --ignore-file <root>/.qwenignore -- .`

### 2. Shared-process control-plane latency (the issue's central claim)

A real HTTP server on a real `127.0.0.1` socket stood in for the daemon control plane while four repository-wide `**/*.ts` `GlobTool` calls ran in the same process against `qwen-code`. A real HTTP client polled the endpoint every 10 ms. Each arm ran in its own process so a destroyed JS `globStream` could not perturb the other arm. This run was measured under concurrent machine load, so absolute numbers are higher than the quiet benchmark above; both arms saw the same host.

| Metric                  | JS `globStream` | Native `rg` | Improvement |
| ----------------------- | --------------: | ----------: | ----------: |
| Control-plane p50       |        640.2 ms |      2.5 ms |        256x |
| Control-plane p95 / max |      2,013.7 ms |     42.3 ms |       47.6x |
| Event-loop max stall    |      1,629.5 ms |     38.7 ms |       42.1x |
| Event-loop p99          |      1,629.5 ms |     19.9 ms |       81.9x |
| Collected matches       |           1,000 |       1,000 |   identical |

### 3. Guard pinning after this round

Five previously unpinned guards now have isolated fixtures, each killed by exactly its own named test (1 failed / 117 passed per row), with a deliberately invalid `rg` flag as the positive control (20 failed):

| Guard                                         | Witness                                                                           |
| --------------------------------------------- | --------------------------------------------------------------------------------- |
| `--glob=!.git` / `!.git/**` (git-root branch) | `never lists .git internals on the git-root branch`                               |
| `--no-ignore-global`                          | `ignores the host global git excludes file`                                       |
| `--no-ignore` on the non-git branch           | `does not apply .ignore in a non-git directory`                                   |
| `--no-ignore` for external search dirs        | `does not apply an external search directory own gitignore`                       |
| `--max-depth` (walk-bound optimization)       | `bounds the ripgrep walk for fixed-depth patterns and leaves globstars unbounded` |

The teardown `error` listener remains unpinned: it guards a race that 170 early-destroy and stress runs could not reproduce, so no deterministic fixture exists for it.

### 4. Adversarial ignore-precedence sweep

Ten adversarial cells crossed `.gitignore` negation with directory-only `.qwenignore` / `.agentignore` rules, deeper `.gitignore` re-inclusion inside a qwen-ignored directory, a search root that is itself qwen-ignored, trailing-slash patterns, bare `**`, and `entryLimit = 0`. All ten returned identical native and JS sets (0 divergences).

## Round 4 — Non-UTF-8 Path Handling (2026-12-10)

A second adversarial sweep (17 new cells) found one real divergence: for a filename whose bytes are not valid UTF-8, the native arm reported a U+FFFD-mangled path that does not exist on disk, while the JS walk omitted the entry.

**Fix.** The walk now consumes raw bytes, splits on the NUL separator, and decodes each path with `new TextDecoder('utf-8', { fatal: true })`. A decode failure marks the walk unusable and returns `null`, so the caller falls back to the JS implementation for the whole query. `fatal` keeps a filename that legitimately contains U+FFFD distinguishable from invalid byte sequences; both shapes have a regression test. An earlier draft carried two `invalidUtf8` checks in the close handler; the first was redundant (the second alone covers both the streaming and the final-flush path), so it was removed — a mutation disabling the single remaining guard is now killed. (Follow-up: the whole-query fallback was later narrowed to a per-entry skip — see Constraints and Risks above.)

**Verification after the fix.** Core suites 199/199 across 7 files; the five earlier guard mutations plus the invalid-flag control still killed (baseline 121/121); both new UTF-8 mutations killed by their named test; all 17 adversarial cells agree (a `null` plan counts as agreement because the caller then delivers the JS result, and at the collection cap only count and `hitLimit` are contractual).

Real-environment harnesses re-run on the rebuilt bundle:

| Harness                      | Result                                                                                                                       |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Shipped CLI end-to-end       | 9/9 assertions PASS                                                                                                          |
| Shared-process control plane | 5/5 assertions PASS — p50 365.1 → 3.1 ms, p95/max 1,120.4 → 49.6 ms, event-loop max 964.7 → 19.8 ms, both arms 1,000 matches |

## Round 6 — Maintainer Review Fixes & Hardening (2026-12-10)

Addressed all six inline findings from maintainer review on `c90258d4` plus verify report `I1`, after merging `origin/main` (`a213bbfbdd1`, zero conflicts):

1. **macOS APFS fixture portability (P1):** Gated the on-disk non-UTF-8 filename fixture on `darwin` as well as `win32` (APFS rejects invalid UTF-8 filenames with `EILSEQ` at write time), and added an APFS-safe POSIX subprocess fixture emitting raw `0xff 0xfe` bytes so macOS still exercises the production `TextDecoder({ fatal: true })` fallback.
2. **Ambient `RIPGREP_CONFIG_PATH` isolation (P2):** Sanitized the spawned `rg` environment by removing any case variant of `RIPGREP_CONFIG_PATH` and pinning `RIPGREP_CONFIG_PATH=""`, preventing user-level `ripgrep` config files (`--follow`, `--no-ignore`, etc.) from overriding the walk plan. Added a unit regression test and an end-to-end bundled-CLI check with a hostile config file.
3. **Reuse `withSingleRipgrepThread` (P3):** Exported and parameterized `withSingleRipgrepThread(args, expectedThreads = '4')` from `ripgrepUtils.ts` and removed the duplicate helper from `glob-native.ts`.
4. **Remove unreachable optional-call guards (P3):** Called `fileService.getProjectRoot()` and `fileService.getQwenIgnoreFilePaths()` directly, removing the unreachable `?.()` / `??` fallback and unused `getQwenIgnoreFileNames` import.
5. **Forward compatibility with `glob 14.0.9+` leading escapes (P3):** Narrowed leading-backslash rejection in `prepareNativeGlobPattern` to `win32` non-escape roots (`/^\\(?:$|[^#*?!()[\]{}@+])/`), accepting backslash-escaped leading `#`/`!`/`[`/`(` literals across all platforms while still rejecting UNC and drive-relative roots (`\\server\share\*.ts`, `\Windows\*.ini`, `\`) on `win32`.
6. **Pin `glob-search.ts` early-destroy `error` listener (P3, closes verify F2-R):** Added an `EventEmitter`-backed mock-stream regression test in `glob.test.ts` emitting `ERR_STREAM_DESTROYED` on `destroy()`.
7. **Whole-query non-UTF-8 fallback scope (verify I1):** Documented explicitly in Constraints and Risks and in the PR body that encountering any non-UTF-8 path in the walked tree triggers a whole-query JS fallback even if that path does not match the active pattern. (Follow-up: the whole-query fallback was later narrowed to a per-entry skip — see Constraints and Risks above.)

**Verification on the merged tree:** 8 core suites **298/298** (`glob.test.ts` 79, `glob-native.test.ts` 46, `glob-search-worker.test.ts` 7, `glob-dependency-security.test.ts` 3, `ripGrep.test.ts` 95, `fileDiscoveryService.test.ts` 15, `ripgrepUtils.test.ts` 49, `ripgrepUtils.real.test.ts` 4); 6/6 new mutation witnesses killed (including `RIPGREP_CONFIG_PATH=""`, `WINDOWS_ROOT_BACKSLASH_RE` both directions, `withSingleRipgrepThread`, `glob-search.ts` teardown `error` listener, and lossy decode killed by both the Linux on-disk and APFS-safe subprocess tests); 32/32 Round-6 adversarial checks passed; `packages/cli` `managed-context-worker.test.ts` **816 passed / 1 skipped**; full `npm run build`, `npm run bundle`, `npm run typecheck`, `oxlint`, `eslint`, and `prettier` clean.

Real-environment harnesses on the merged rebuilt bundle:

| Harness                                                     | Result                                                                                                                    |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Shipped CLI end-to-end (with hostile `RIPGREP_CONFIG_PATH`) | 11/11 assertions PASS (87/87 exact match, 0 leaks from `--no-ignore` / `--follow`)                                        |
| Shared-process control plane                                | 5/5 assertions PASS — p50 687.3 → 2.6 ms, p95/max 1,807.5 → 91.8 ms, event-loop max 1,284.5 → 90.8 ms, both 1,000 matches |

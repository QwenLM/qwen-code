# Walk-Time Ignore Pruning and Batched Resolution for `WorkspaceFileSystem.glob`

[English](2026-12-05-serve-glob-pruning.md) | [简体中文](2026-12-05-serve-glob-pruning.zh-CN.md)

- **Status:** Implemented
- **Date:** 2026-12-05
- **Related Routes / Modules:** `GET /workspaces/:workspace/glob`, `packages/cli/src/serve/fs/workspace-file-system.ts`

## Problem Statement

Profiling `qwen serve` on the live `qwen-code` repository showed `WorkspaceFileSystem.glob()` taking **10–12 seconds** even on an idle host (and timing out above 20 seconds under daemon load):

- `globAsync(pattern, { dot: true, ignore: ['**/node_modules/**', '**/.git/**'] })` only pruned `node_modules` and `.git` during directory traversal. Every other `.gitignore`-excluded subtree (such as `.qwen/worktrees/`, `dist/`, `coverage/`, `target/`) was still walked in full.
- On `qwen-code`, `globAsync('**/*.ts')` enumerated **727,665 raw paths** (714,045 under `.qwen/worktrees/` and ~6,100 under `packages/*/dist/`), even though only ~7,090 paths belonged to non-ignored workspace files.
- After `globAsync` returned, the post-filter ran `await fsp.realpath(absolute)` and `await fsp.lstat(canonical)` **serially** one hit at a time before `this.ignoreVerdict()` discarded the ignored entries.

## Goals

1. Cut `WorkspaceFileSystem.glob()` latency on large repositories with ignored worktree/build subtrees from **~10–12 s to ~100–400 ms** while reducing wasted filesystem I/O and event-loop contention.
2. Preserve **100% behavioral, security, and audit parity**:
   - Exact result-set parity on negated `.gitignore` rules (`*\n!src/\n!src/keep.ts`, `*\n!*/\n!*.ts`, `dist/*\n!dist/keep.ts`).
   - Full preservation of symlink boundary checks, multi-root canonical-workspace ignore checks, and `symlink_escape` / `permission_denied` audit events.
   - Exact preservation of `includeIgnored: true`, `opts.cwd` subdirectory rooting, `maxResults` truncation, `seenCanonicals` deduplication, and `generationGuard?.assertOpen()` checkpoints.

## Non-Goals

- Changing the REST route contract or introducing external native binaries.
- Changing ignore rules for `WorkspaceFileSystem.list()` or `readText()`.

## Proposed Solution

### 1. Sound Walk-Time `IgnoreLike` Pruning (`buildGlobWalkIgnore`)

Replace the static `['**/node_modules/**', '**/.git/**']` string ignore list with a `glob@14` `IgnoreLike` adapter (`ignored` + `childrenIgnored`) scoped to each `searchRoot`:

- **Always pruned (matching prior behavior even when `includeIgnored: true`)**: entries strictly under `searchRoot.cwd` named `node_modules` or `.git`. `searchRoot.cwd` itself is never pruned.
- **When `includeIgnored` is `false`**:
  - **Symlink & `DT_UNKNOWN` safety**: Both callbacks immediately return `false` when `p.isSymbolicLink()` is true (or on unknown dirent kinds such as XFS/NFS `DT_UNKNOWN`, where `p.isFile()` and `p.isDirectory()` are both false); because `glob` runs with `follow: false`, traversal never crosses a symlinked parent directory. As a result, symlinks whose literal name matches an ignore rule still reach the authoritative post-walk `fsp.realpath` + boundary check + canonical-workspace ignore check + `symlink_escape` audit.
  - **Directory descent pruning (`childrenIgnored`)**: for physical non-symlink directories, computes the POSIX workspace-relative path with trailing slash (`<rel>/`) and returns `dirFilter(withSlash) || fileFilter(withSlash)`. Probing **both** filters with a trailing slash is critical for soundness under negated rules like `*\n!src/\n!src/foo.ts` and `*\n!*/\n!*.ts` (where `fileFilter('src')` without a trailing slash returns `true` even though `src/foo.ts` is un-ignored, whereas `fileFilter('src/')` returns `false`).
  - **Entry pruning (`ignored`)**: for physical non-symlink files/directories, skips entries where `shouldIgnore(full, searchRoot.workspace.path, searchRoot.workspace.ignore, kind).ignored` is `true`, avoiding redundant `realpath`/`lstat` syscalls on ignored files at the root.
- The post-walk `fsp.realpath` + `isWithinRoot` + `fsp.lstat` + `this.ignoreVerdict` loop remains authoritative against TOCTOU symlink swaps.

### 2. Ordered Bounded-Concurrency Post-Walk Resolution

Replace the serial `for (const hit of matches)` loop with ordered batches of size `Math.min(GLOB_RESOLVE_CONCURRENCY, max - out.length, matches.length - matchIdx)` (`GLOB_RESOLVE_CONCURRENCY = 32`):

- Resolves each batch concurrently via `Promise.all`, then commits verdicts in exact `matches` order, checking `generationGuard?.assertOpen()` before and after each batch.
- Bounding `batchSize` by `max - out.length` ensures we never speculatively resolve or audit hits past `maxResults`, keeping result order, `seenCanonicals` deduplication, and `escapedCount` / `permissionErrorCount` / `transientErrorCount` audit counts observationally identical to the serial loop.

## Design Decisions and Rationale

| Decision                    | Choice                                                 | Rationale                                                                                                                                                                                                           |
| --------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Walk-time pruning mechanism | `glob@14` `IgnoreLike` (`childrenIgnored` + `ignored`) | Native to the existing `glob@14` dependency; zero new dependencies or native binaries.                                                                                                                              |
| Directory-descent predicate | `dirFilter(withSlash) \|\| fileFilter(withSlash)`      | Mathematically sound across negated rules (`*\n!src/\n!src/foo.ts`, `*\n!*/\n!*.ts`, `dist/*\n!dist/keep.ts`) while pruning `.qwen/worktrees/`, `dist/`, `coverage/`, and dotted ignored directories (`my.assets`). |
| Symlinks & `DT_UNKNOWN`     | Never pruned at walk time                              | Preserves cross-workspace symlinks, `symlink_escape` audit events, and filesystems that return `DT_UNKNOWN`.                                                                                                        |
| Batch size cap              | `Math.min(32, max - out.length)`                       | Gains libuv I/O concurrency without speculatively resolving or over-auditing entries past `maxResults`.                                                                                                             |

## Constraints and Risks

- **Nested `.gitignore` files**: Matches the existing `WorkspaceFileSystem` model (workspace-level `loadIgnoreRules` snapshot created at factory boot); does not change ignore-rule discovery semantics.
- **TOCTOU safety**: Because the post-walk loop still runs `fsp.realpath` + `isWithinRoot` + `fsp.lstat` + `ignoreVerdict` on every returned entry, a directory or file swapped for a symlink between `readdir` and resolution is still caught and audited.

## Validation Plan and Acceptance Criteria

1. **Unit tests (`packages/cli/src/serve/fs/workspace-file-system.test.ts`)**:
   - All existing 202 tests pass unchanged.
   - New regression tests pinning: zero `fsp.realpath` calls on ignored subtrees (and no descent into `0o000` subdirectories under an ignored dir), negated `.gitignore` rules (`*\n!src/\n!src/keep.ts`, `*\n!*/\n!*.ts`, `dist/*\n!dist/keep.ts`), symlinks matching an ignored name (in-workspace target returned; outside target triggers `symlink_escape` audit), `includeIgnored: true` returning ignored directory contents, subdirectory `opts.cwd` root-anchored ignore matching, and batched `maxResults` exactness without over-auditing past `max`.
2. **Real repository parity & benchmark**:
   - Verify 100% sorted set equality against the unpruned baseline across `**/*.tsx` (1,187 files), `**/*session*.ts` (407 files), and `packages/core/**/*.ts` (2,134 files), plus latency comparison on `qwen-code`.
3. **Real isolated `qwen serve` HTTP E2E**:
   - Verify `GET /workspaces/:ws/glob` over real loopback HTTP on a multi-rule fixture with ignored subtrees, negated `.gitignore` rules, symlinks (in-workspace and escaping), `includeIgnored`, and `maxResults`.

## Verified Results (Linux x64 Local Benchmark on `qwen-code`)

Measured on idle Linux x64 (Node.js v26.12.1) against `/home/shaojin.wensj/git/qwen-code` (including `.qwen/worktrees/` and `packages/*/dist/`):

| Query                                          | Before (`origin/main`) | After (Pruned + Batched) | Speedup |    Set Parity     |
| ---------------------------------------------- | ---------------------: | -----------------------: | ------: | :---------------: |
| `glob('**/*.ts', { maxResults: 2000 })`        |             9,997.0 ms |                 394.2 ms |   25.4x |    `len=2000`     |
| `glob('**/*.tsx', { maxResults: 2000 })`       |            11,735.7 ms |                 149.7 ms |   78.4x | 1,187/1,187 EXACT |
| `glob('**/*session*.ts', { maxResults: 500 })` |             9,896.0 ms |                  92.4 ms |  107.1x |   407/407 EXACT   |
| `glob('packages/core/**/*.ts')`                |                      — |                        — |       — | 2,134/2,134 EXACT |

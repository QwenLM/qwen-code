# D73: Read-only `switchBranch` plan contract and `workspaceGitSwitchPlan` capability

[English](managed-git-d73-switch-plan.md) | [简体中文](managed-git-d73-switch-plan.zh-CN.md)

## Problem and scope

[D12b](managed-git-d12b-refs.md) implemented direct execution for `switchBranch` in `packages/serve/src/managed-git/refs/refs.ts` while leaving `switchBranch` outside the `plan(ctx, { phase: 'prepare' | 'actual', input })` contract. Supervised LOCAL Git execution (D28/D29b) requires a strictly read-only `prepare` prediction and an independent `actual` observation across all six snapshot fields (`head`, `symbolicRef`, `index`, `files`, `refs`, `config`) before a write can be admitted to the mutation journal.

D73 closes the refs-engine planning gap and aligns the worker probe boundary with the advertised capability without enabling server-side Java dispatch or Web Shell controls:

- Complete read-only `prepare` and independent `actual` six-field snapshot support for `switchBranch` in `packages/serve/src/managed-git/refs/refs.ts`.
- Advertise `workspaceGitSwitchPlan: 1` in `packages/serve/src/managed-runtime-bootstrap.ts` while preserving `workspaceGitRefs: 1` and `workspaceGitRefsPlan: 1` unchanged for backward compatibility.
- Align `packages/serve/src/managed-workspace-git.ts` (`runGitProbe`) so workspace-level (`!scope`, without `sessionFileScope`) `switchBranch` requests route to `refs.ts` through `gitPlan` (`prepare`/`actual`) and `gitRefs` (`run`), while Session linked worktrees (`scope != null`) continue to refuse `switchBranch` with `workspace_git_unsupported`.
- Cover the projection, collision precheck, fail-closed `actual.files` observation, capability handshake, and workspace vs. session-worktree probe routing with unit tests in `packages/serve/src/managed-git/refs/refs.test.ts`, `refs.switch-plan.test.ts`, `managed-runtime-bootstrap.capability.test.ts`, `managed-workspace-upload.process.test.ts`, and `managed-runtime-bootstrap.git-worker.test.ts`.
- Out of scope for D73 (deferred to D74+): Java runner/service/projection changes in `packages/managed-agent-server` and Web Shell UI changes in `packages/web-shell`.

## Six-field snapshot contract

`plan(ctx, { phase, input })` now accepts all five refs-engine mutations (`createBranch`, `switchBranch`, `addRemote`, `setRemote`, `removeRemote`) and continues to reject `operation: 'refs'` with status `400`.

### `before` and `actual`

Both `prepare.before` and `actual` compute the six `Evidence` fields from live repository state using `--no-optional-locks` (leaving `.git/index` and all repository bytes untouched):

| Field         | Computation                                                                                                                                                                                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `head`        | `git rev-parse --verify HEAD^{commit}` (40- or 64-char lowercase hex OID)                                                                                                                                                                                                                                                       |
| `symbolicRef` | `sha256(symbolic-ref --quiet HEAD)` (`HEAD` when detached, immune to refs named `HEAD`)                                                                                                                                                                                                                                         |
| `index`       | Streaming `sha256` of `git ls-files -svz`                                                                                                                                                                                                                                                                                       |
| `files`       | Streaming `git status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none` scoped by the shared `statusScope` pathspecs (`.git`, `.qwen-child-workspaces`, `.qwen-managed-*`, each as a directory and recursive form): `sha256('[]')` when empty; otherwise `sha256` of the raw NUL-terminated UTF-8 status stream |
| `refs`        | `sha256(JSON.stringify(allRefs.sort()))` from `for-each-ref --format=%(refname)%00%(objectname)%00%(symref)`, bounded to `1 MiB`                                                                                                                                                                                                |
| `config`      | `sha256` of raw `<common>/config` bytes, bounded to `1 MiB`                                                                                                                                                                                                                                                                     |

Observing real `files` status in both `before` and `actual` has two properties:

1. For `switchBranch`, `prepare` requires a completely clean working tree (`before.files === sha256('[]')`, `intended.files === sha256('[]')`). If a real `git switch` is interrupted or crashes leaving modified, deleted, staged, or untracked files (even alongside a stale `.git/index.lock`), `actual` still succeeds via `--no-optional-locks` and hashes the real dirty status stream so `actual.files !== intended.files`, failing closed.
2. For `createBranch` and remote writes, clean repositories still observe `sha256('[]')` (preserving all existing assertions), while dirty repositories keep `before.files === intended.files === actual.files` and detect external working-tree drift between `prepare` and `actual`.

### `switchBranch` `intended`

When `phase === 'prepare'` succeeds for `switchBranch`, `intended` equals:

- `head`: the target tip peeled to a commit (`rev-parse --verify <oid>^{commit}`)
- `symbolicRef`: `sha256('refs/heads/' + name)` (guaranteed `!== before.symbolicRef`)
- `index`: streaming SHA-256 projection of the peeled target commit's tree into the exact `git ls-files -svz` byte format
- `files`: `sha256('[]')`
- `refs` stays equal to `before.refs`. The worker follows symbolic refs that resolve to the current branch one hop at a time. It refuses chains through `HEAD` because their `%(symref)` changes even when the tips are identical. Stable aliases pointing directly at a branch remain valid.
- `config`: `before.config` (unchanged)

## Read-only `prepare` guards and projection

`switchBranch` enforces the same preconditions in both `prepare` and direct `run`, rejecting unavailable or unsafe state with `409` before any write and never writing to the working tree or `.git/`:

1. **Common guards**: strict plain-object and refname validation (`400`), canonical `.git` / worktree / symlink checks, forbidden config key checks (`include*`, `extensions.worktreeconfig`, `url.*`, `filter.*`, `credential.*`, `submodule.*`, `core.worktree`, `core.attributesfile`, `core.excludesfile`, `core.sparsecheckout`, `core.fsmonitor`, `core.hookspath`, `core.ignorestat`, `extensions.partialclone`), `1 MiB` refs evidence cap (applied uniformly to all five planned mutations, including `switchBranch`), attached `HEAD` (`current.oid === head`), `expectedHead` and `refsVersion` match, absence of `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `REBASE_HEAD`, `rebase-apply`, `rebase-merge`, `sequencer`, `BISECT_LOG`, `index.lock`, `HEAD.lock`, empty `ls-files -u`, and `checkBranchPaths()` symlink and macOS/Windows case-mismatch checks.
2. **Target and index guards**: `target` exists, `!target.current`, `!target.occupied`; the tip must already be a commit, so a loose ref aimed at an annotated tag object is refused (`rev-parse <oid>^{commit}` must equal `<oid>`); current `git ls-files -svz` must contain only normal stage-0 `H` entries with modes `100644` or `100755` (rejecting assume-unchanged `[a-z]`, skip-worktree `S`/`s`, unmerged `M`, submodule gitlinks `160000`, and symlinks `120000`), and no path segment may be runtime-private (`.git`, `.qwen-child-workspaces`, any `.qwen-managed-*`, matched case-insensitively).
3. **Exact `ls-tree -rz` to `ls-files -svz` index projection**: stream `git ls-tree -rz <target commit>` without buffering the whole tree in memory. Because Git's tree order compares subtrees with a virtual trailing `/` matching `cache_name_compare`, `ls-tree -rz` emits blobs in the exact byte order of `ls-files -svz`. Each record must match `^(100644|100755) blob <oid>\t<path>$` (rejecting `120000` symlinks, `160000` submodules and non-canonical modes), match the repository's OID length, contain valid UTF-8 without `\uFFFD`, and contain no empty, `.`, `..`, `.git`, `.qwen-child-workspaces` or `.qwen-managed-*` segments. Runtime-owned names are refused in every alias form (case, trailing dots/spaces, `:` streams) on every platform, because a volume or server may normalise them; 8.3 names such as `GIT~1` are refused on Windows. Each accepted record feeds `H <mode> <oid> 0\t<path>\0` into the SHA-256 digest (empty trees hash empty input, matching empty `ls-files -svz`). When `core.ignorecase` is `true` (or on `darwin`/`win32`), target trees containing case- or NFD-colliding file/file or file/directory paths are rejected up front so checkout cannot leave a dirty working tree. Symlinks are refused on both sides because the managed workspace access layer rejects every symlink, and runtime-private segments are refused because they would land in a sibling checkout while the status probe hides them. Both the target and current index allow at most 127 path segments (126 directories and one file). The worker walks the full checkout including the root, `.git`, ignored files and private paths. It replaces the clean index file count with the target file count, adds only missing target directories and reserves space for metadata growth. It conservatively counts directories Git may prune. If the projected total exceeds the 100,000 entries allowed by `WorkspaceGitAccess.checkTree`, the worker returns `409` before writing.

   The workspace probe also enforces a separate 20,000-entry Git metadata limit. Prepare and direct run reserve space for a missing index, HEAD reflog and its directory, and possible new shared index or reftable file. Insufficient capacity returns `503` (`workspace_git_unavailable`). `actual` can still observe the original checkout.

   Git can report a clean checkout even when a file was never written. Absolute target paths must be shorter than 1024 UTF-8 bytes on macOS or 4096 on Linux. For added paths, the worker probes components over 255 bytes with `lstat` at the existing checkout root. A missing ancestor can otherwise mask `ENAMETOOLONG`. This lets APFS accept valid multibyte names.

4. **Clean working tree and `--no-overwrite-ignore` collision precheck**: verify `observeFiles().clean` is `true`, where the status probe and the ignored probe both carry the shared `statusScope` pathspecs so runtime-managed directories never count as workspace content. Then run `git diff-tree -r --no-commit-id --no-renames --raw --no-abbrev -z <head> <target commit>` to collect added (`A`) and deleted (`D`) paths. One `git cat-file --batch-check` pass verifies that every distinct object needed for checkout exists and is a blob, including paths without conversion attributes. Missing or wrong-type objects cause prepare and direct run to return `409` before writing. For each added path:
   - Inspect strict ancestor prefixes top-down via `lstat` (memoized, never following symlinks). An absent ancestor or a tracked non-directory in `D` being removed short-circuits deeper inspection; any untracked/ignored file or symlink at an ancestor rejects with `409`.
   - Inspect the target path itself via `lstat`. An existing untracked/ignored file or symlink rejects with `409` (on case-insensitive platforms, a tracked case-only rename in `D` is distinguished by matching NFD-folded path and `(dev, ino)`). An existing directory is walked with `opendir` (never following symlinks, refusing `.git` subdirectories) and accepted only if every non-directory entry inside is in `D` (allowing empty directories and clean tracked-dir-to-file replacements while rejecting ignored files or sub-repositories).
   - Benign ignored files and directories not colliding with added target paths (such as `.env`, `node_modules/`, or unrelated ignored files inside a shared directory) remain untouched and permitted.
5. **Ignore and attribute rule guards**: a changed (added, deleted or modified) `.gitignore` or nested `.gitignore` rejects with `409` while any ignored file exists, because the switch would expose it as untracked; a changed `.gitattributes` rejects unconditionally, because `text`/EOL normalization can dirty already-tracked files on checkout. Rule file names fold to lower case first when the repository is case-insensitive (macOS/Windows or `core.ignorecase=true`), and the fold also strips trailing dots/spaces and `:` streams, because a case-insensitive volume or server can map those spellings onto the real rule file. Repositories merely holding benign ignored files keep switching normally.
6. **Existing conversion rules**: when the repository already carries an unchanged `.gitattributes` that marks paths as text — `text` set, `text=auto`, or a bare `eol`, which also implies text — or sets `filter`/`working-tree-encoding`, or enables `core.autocrlf` in any boolean spelling Git accepts (`true`/`yes`/`on`/`1`) or `input`, every added/modified target blob is screened in one read-only `git cat-file --batch` pass that records, per path, whether it holds a CR byte and whether it looks binary (NUL in the first 8 KiB, Git's own heuristic). A text-marked blob that stores CR is what makes checkout and the clean filter disagree. Only the auto action (`text=auto`, or `core.autocrlf` with no text attribute) consults the binary heuristic, so a NUL-bearing blob marked `text` or a bare `eol` is still refused; ordinary LF blobs cost no per-path probe, so switching many files stays cheap. Paths containing a newline cannot ride that line-oriented batch and are probed directly instead. The risky ones, plus any path carrying `filter`, `working-tree-encoding`, `ident` or the legacy `crlf` attribute, are round-tripped read-only: `git cat-file --filters <target>:<path>` piped into `git hash-object --stdin --path=<path>` must reproduce the target blob OID, otherwise checkout would leave that path dirty and the switch rejects with `409`. Ordinary LF blobs, binary (`text=unset`) paths and repositories whose only attribute is `text=auto eol=lf` cost no per-path probe, so switching many files stays cheap. The probe writes nothing (no `-w`, no worktree change) and genuine conversions are bounded to 64 paths, beyond which the switch fails closed instead of admitting unverified blobs.
7. **Final recheck**: run `recheck()` and `checkBranchPaths()`, and in `prepare` re-verify that the live index digest still equals `before.index`, the working tree is still clean, and `intended.symbolicRef !== before.symbolicRef`. The executing `run` adds a best-effort race guard: a modification that `git status` can still see right after `git switch` is reported as a failure instead of a success. That guard cannot see content that Git's stat cache trusts, which is why the conversion prediction above — not this recheck — is the primary defence; `core.ignorestat` is refused because it would blind both.

## Capability signal and D74 handoff contract

`managed-runtime-bootstrap.ts --help` now emits:

```json
{
  "protocolVersion": 1,
  "capabilities": {
    "workspaceFiles": 1,
    "workspaceFileUpload": 1,
    "workspaceGitHub": 1,
    "workspaceGit": 1,
    "workspaceGitInspect": 1,
    "workspaceGitIndex": 1,
    "workspaceGitPlan": 1,
    "workspaceGitRefs": 1,
    "workspaceGitRefsPlan": 1,
    "workspaceGitSwitchPlan": 1,
    "workspaceGitHubCiPreview": 1,
    "workspaceFileSave": 1
  }
}
```

Exact boundary exposed to D74:

- **Worker engine (`packages/serve/src/managed-git/refs/refs.ts`)**: `plan(ctx, { phase: 'prepare' | 'actual', input })` and `run(ctx, input)` both support `{ operation: 'switchBranch', name, expectedHead, refsVersion }` with the six-field `Evidence` contract above, matching `WorkspaceGitMutationsWire.checkPlan` (`!before.symbolicRef.equals(intended.symbolicRef)`) and `checkActual`.
- **Bootstrap capability (`packages/serve/src/managed-runtime-bootstrap.ts`)**: advertises `workspaceGitSwitchPlan: 1` alongside existing `workspaceGitRefs: 1` and `workspaceGitRefsPlan: 1`.
- **Worker probe dispatch (`packages/serve/src/managed-workspace-git.ts`)**: `runGitProbe` routes workspace-level (`!scope`, no `sessionFileScope`) `switchBranch` requests through `gitPlan` (`prepare`/`actual`, keeping `workspaceFileDirectories(..., readOnly = true)` and enforcing `after.identity === before.identity` and `after.binding === before.binding`) and `gitRefs` (`run`, passing `readOnly = false` to `workspaceFileDirectories` so working-tree root `mtime` updates from `git switch` remain valid while still binding `dev:ino:birthtimeNs` + `realpath` and `after.binding === before.binding`). A `switchBranch` request that carries a well-formed `sessionFileScope` (`scope != null`) or arrives on a non-refs key is refused with `workspace_git_unsupported` before the checkout probe, so an expired worktree keeps a stable error code; a malformed scope is still `invalid_request`. D74 only needs to wire Java `WorkspaceGitLocalRunner` / `WorkspaceGitService` / `WorkspaceGitCapabilities` gated on `workspaceGitSwitchPlan === 1` in addition to `workspaceGitRefs === 1` and `workspaceGitRefsPlan === 1`; until then the advertised capability has no consumer and the worker alone can execute a workspace-level switch.

## Risks and constraints

- **Refs evidence limit uniformity**: bringing `switchBranch` under the `plan` contract also brings direct `run` for `switchBranch` under the `1 MiB` refs evidence cap previously applied to `createBranch` and remote writes, ensuring `prepare`, `run`, and `actual` enforce identical admissibility.
- **Not a transaction**: as in D12b, `prepare` and `recheck` cannot eliminate a race with an external non-cooperating process mutating the checkout right at `git switch`; supervised callers (D74) must hold the exclusive checkout fence and reconcile via `actual`.
- **Memory and traversal cost** — The worker streams the digest, retains distinct target directories, changed paths and object IDs, and walks the checkout to check the entry count. It also retains folded target paths on `darwin`, `win32` or when `core.ignorecase=true`.
- **Symlink-free checkouts**: `switchBranch` refuses any target tree or current index entry with mode `120000`, matching the managed workspace access layer, which rejects every symlink. Repositories tracking symlinks can still be read; only branch switches are refused.
- **Ignore and attribute rule changes**: switches that add, delete or modify `.gitignore` while ignored files exist, or that touch `.gitattributes` at all, are refused so a predicted-clean switch cannot leave a dirty checkout. Benign ignored files never block a switch on their own.
- **Runtime-private paths**: a target tree or current index that tracks `.git`, `.qwen-child-workspaces` or any `.qwen-managed-*` segment is refused, because the status probe hides those paths while checkout would still write them into the workspace (sibling worktrees included).
- **Blob conversion bounded**: the existing-rule round trip costs two read-only Git invocations per affected path and is capped at 64 paths per switch, so a bulk rename under `text` attributes fails closed rather than running unbounded.

## Acceptance and validation

- Real temporary Git repository tests verify `prepare` read-only guarantees (`.git/HEAD`, `.git/index`, and working tree unchanged), byte-for-byte equality between `prepare.intended` and post-`run` `actual` across `100644` regular files, `100755` executables, Chinese/special-character paths, tricky tree/index sort boundaries, empty orphan trees, same-commit branch switches, and linked worktrees.
- Precondition and collision tests verify `409` refusal in `prepare` for detached `HEAD`, missing/current/occupied targets, `160000` submodules, `120000` symlinks in the target tree or current index, runtime-private path segments in the target tree or current index, a branch ref pointing at an annotated tag object, `--assume-unchanged`/`--skip-worktree`, dirty working trees, in-progress Git states and locks including `HEAD.lock`, stale CAS guards, concurrent dirtiness, changed `.gitignore` rules over ignored files (including case-folded `.GitIgnore`), any `.gitattributes` change (including case-folded `.GitAttributes`), target blobs that check out dirty under an existing `.gitattributes` or `core.autocrlf`, and all `--no-overwrite-ignore` collision shapes while allowing benign ignored files and clean tracked dir/file transitions.
- Private-path tests verify that `.qwen-managed-worktrees`, `.qwen-child-workspaces` and `.qwen-managed-*` entries never dirty the switch prediction or the `createBranch` baseline.
- Failure observation tests verify `actual.files !== intended.files` when working-tree drift or partial-checkout residue exists (including with `.git/index.lock` present), while `createBranch` and remote writes remain consistent on both clean and dirty checkouts.
- Regression tests cover missing target blobs, oversized names and paths beneath missing ancestors, HEAD-dependent and stable symbolic refs, reflog and split-index growth, and workspace counts exactly at and above the limit with ignored files retained.
- Capability and probe tests verify `workspaceGitSwitchPlan: 1` alongside `workspaceGitRefs: 1` and `workspaceGitRefsPlan: 1` in both bundled and process bootstrap handshakes, end-to-end workspace `gitPlan(prepare)` -> `gitRefs(switchBranch)` -> `gitPlan(actual)` through `runGitProbe`, and strict `workspace_git_unsupported` refusal on Session linked worktrees.
- See `.qwen/e2e-tests/managed-git-d73-switch-plan.md` for the full local and CI vitest verification checklist.

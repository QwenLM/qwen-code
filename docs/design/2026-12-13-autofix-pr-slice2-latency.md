# `/autofix-pr` Performance Optimization — Slice 2: Eliminating Double Subprocess Cold Starts and Serial I/O Latency

[中文版本](2026-12-13-autofix-pr-slice2-latency.zh-CN.md)

**Status:** Implemented  
**Date:** 2026-12-13  
**Related:** [Autofix PR Command](2026-10-21-autofix-pr-command.md), [Worktree-Rooted Storage](2026-10-29-autofix-pr-worktree-rooted-storage.md), [In-Place Copilot Mode](2026-10-30-autofix-pr-in-place-copilot.md)

## Overview

In `/autofix-pr` watch rounds, three latency bottlenecks compound across every round:

1. **Double Node CLI cold start on every permission check (`autofix_pr` tool):** In non-YOLO/non-PLAN modes, `AutofixPrInvocation.getDefaultPermission()` calls `stillPrepared()` and `checkUnattendedWatch()` calls `listedWatches()`, each cold-starting a full `qwen autofix-pr status <pr> --no-work` Node subprocess (~300–500 ms) right before launching the actual helper subprocess. For `sync` and `push`, it also spawns 2 additional `git` processes per permission check to inspect `core.hooksPath`.
2. **Serial `gh` calls in `prepare.ts`:** `prepare` (fresh worktree, `--in-place`, and resume) invokes `gh pr view`, `gh repo view`, and `currentUser()` (`gh api user`) sequentially, adding multiple subprocess cold starts and network round trips.
3. **Full paginated job listing and serial log download in `ci-log.ts`:** `ci-log` always paginates `repos/<repo>/actions/runs/<runId>/jobs?per_page=30` across the entire workflow run (which may contain hundreds of jobs in large repositories) and downloads each failed job log serially via `execFileSync`.

Slice 2 eliminates these three redundant subprocess and serial I/O costs while preserving every fail-closed security invariant and full backward compatibility.

## Goals

- Remove the extra `qwen autofix-pr status <pr> --no-work` Node subprocess cold start from `stillPrepared()` and `checkUnattendedWatch()` by verifying watch state and git trust anchors in-process (`packages/core/src/tools/autofix-pr-watch-check.ts`).
- Cache `hooksMayRunPrCode(worktree)` git config resolution (keyed by environment, `.git`, and git config file `lstat` signatures with a short TTL) while keeping live filesystem hook checks and immediate invalidation.
- Consolidate `prepare.ts` read queries (`pr view`, `repo view`, `api user`) into a single `gh api graphql` call across fresh, `--in-place`, and resume paths, honoring `REVIEW_IDENTITY_ENV` and skipping REST collaborator checks when the PR author matches the viewer (case-insensitively).
- Expose `jobId` (`CheckRun.databaseId`) on GitHub Actions `ci_failed` events in `snapshot.ts`, add optional `--job-ids` / `job_ids` direct-fetch support to `ci-log.ts` and `autofix_pr` (falling back to `runs/<runId>/jobs` when omitted), and fetch failed job logs with bounded concurrency (`CI_LOG_CONCURRENCY = 4`).

## Non-Goals

- Changing `command: "status"` execution itself (explicit `status` calls still run the CLI helper to return full status payloads).
- Changing trust rules, permission rules, or auto-approval semantics.
- Work belonging to other optimization slices (e.g., daemon polling or snapshot GraphQL schema restructuring).

## Detailed Design

### 1. In-Process Watch Verification and Hooks Config Cache

New module: `packages/core/src/tools/autofix-pr-watch-check.ts`, consumed by `packages/core/src/tools/autofix-pr.ts`.

#### `inspectConfirmedWatch(config, prepared, signal, options)`

Replaces `listedWatches()` in both `stillPrepared()` and `checkUnattendedWatch()`. It mirrors `status.ts`, `state.ts`, and `worktree.ts` with strict fail-closed semantics:

1. **Abort & clone check:** Rejects immediately if `signal.aborted` or `canonicalWorktreePath(config.getTargetDir()) !== canonicalWorktreePath(prepared.targetDir)`.
2. **Vouched scan roots:** Lists worktrees via `git -C <targetDir> worktree list --porcelain -z` (with `--porcelain` fallback) under a sanitized git environment (stripping `GIT_DIR`, `GIT_CONFIG_*`, `GIT_SSH*`, `XDG_CONFIG_HOME`, etc.), filters roots nested under any `.qwen/tmp`, and verifies non-main roots' `.git` back-pointers against the clone's common `worktrees/` directory.
3. **Symlink-safe state selection & read:** Checks `redirectedAncestor(statePath, root) === null` (rejecting any symlinked `.qwen`, `.qwen/tmp`, or state file) and selects the winning root using the same live-worktree preference as `status.ts`. Reads the state file using `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `fstatSync(fd).isFile()` + 16 MiB cap so symlinks and FIFOs can never be followed or block the process.
4. **Ownership & identity validation:** Parses JSON and enforces `version === 1`, matching `prNumber`, case-insensitive `owner/repo`, normalized `host` (when recorded), exact `sessionId === config.getSessionId()`, exact `preparedAt`, `ended === null`, matching `inPlace`, and `forUnattended` rejection of in-place watches. Verifies `actualWorktreePath` is an existing non-symlink directory, has no redirected ancestor, and matches `prepared.worktree` (along with `state.worktreePath`).
5. **External trust anchor & git-dir trust:** Resolves the anchor path under `QWEN_AUTOFIX_ANCHOR_DIR` (default `~/.qwen/autofix-anchors`) keyed by normalized repo slug + SHA-256 prefix of `cloneRoot`. **The configured store root is resolved first** (`realpathSync.native`): it is the user's own layout — a dotfiles-managed `~/.qwen`, a store moved to another volume — and the CLI's `readAnchor` reads through it, so refusing it would be permanent, with a "re-run prepare" remedy that writes back through the same link. The ancestor walk then starts inside the store and still requires `redirectedAncestor(anchorFile, resolvedStoreRoot) === null`, so a symlinked slug directory or anchor file below the root is refused. Reads use `O_NOFOLLOW | O_NONBLOCK`, validates `sameRepository(anchor, state)`, resolves `commonDir` via sanitized `git -C <trustRoot> rev-parse --git-common-dir`, validates `.git` (`untrustedCheckoutGit` for in-place, `untrustedGitfile` for linked worktrees), and recursively checks checked-out submodules (`git ls-files --stage -z`, depth limit 8, strict UTF-8 decoding) so every submodule `.git` points strictly inside `resolvedCommon`.
6. **Fail-closed default:** Any I/O error, parse failure, missing anchor, symlink, or git failure returns `{ ok: false, reason }`, mapping to `watch:unconfirmed` in `stillPrepared()` and refusal in `checkUnattendedWatch()`.
7. **Two refusal voices:** an anchor that is absent, unreadable, unparseable, names another repository, or whose `trustRoot` no longer resolves is an _unconfirmed clone_ and carries the CLI `trustAnchor()` remedy ("re-run `qwen autofix-pr prepare <n>`"). Only a worktree/submodule `.git` the PR's tree controls reports a compromise. A cleaned anchor store or a different `HOME` must not read as tampering.

#### `hooksMayRunPrCode(worktree, signal)`

- **Same environment as the commands it gates.** `push`/`sync` run under `networkGitEnv()`, so the probe builds `sanitizedGitEnv()` plus the `USER_TRANSPORT_ENV` put-backs (`GIT_SSH_COMMAND`, `GIT_SSH`, `GIT_ASKPASS`, `GIT_PROXY_COMMAND`, `GIT_CONFIG_GLOBAL`, `XDG_CONFIG_HOME`) and `GIT_TERMINAL_PROMPT=0`, then drops the deprecated `GIT_CONFIG` — `git config` honours that file while `git push` resolves hooks without it. Forwarding `process.env` verbatim would resolve `core.hooksPath` under an exported `GIT_DIR` — a different repository than the one about to push — and answer "no PR hooks" for a worktree whose `pre-push` the PR wrote.
- On cache miss, executes `git -C <worktree> rev-parse --git-dir --git-common-dir` and `git -C <worktree> config --show-origin --null --get core.hooksPath` in parallel (halving cold-miss latency).
- **Signatures are taken before the probe they vouch for.** `.git` and the config candidates derived from the filesystem (`localGitDirs`) are `lstat`-ed first; after the probe the entry is stored only if git's own `gitDir`/`commonDir`/origin paths were all covered by that pre-snapshot and every signature is unchanged. Capturing afterwards would pair a post-write signature with a pre-write answer and keep that answer for the whole TTL.
- Caches the resolved `(hooksDir, configured)` per canonical worktree (bounded to 64 entries, 10 s TTL) **only when** all of the following hold:
  - No `GIT_CONFIG`, `GIT_CONFIG_COUNT`, or `GIT_CONFIG_PARAMETERS` in the effective env.
  - Config origin is absent or `file:` (not `command line:` / `blob:` / `stdin:`).
  - `.git` and all candidate git config files (`<commonDir>/config`, `<gitDir>/config.worktree`, origin file, global/XDG config, system config) are non-symlink regular files (or `ENOENT`) under 256 KiB and contain no `[include]` / `[includeIf]` sections.
- Cache validation verifies TTL, environment signature, `.git` `lstat` signature (`dev:ino:size:mtimeMs:ctimeMs`), and every tracked config file's `lstat` signature. Because `git config` atomically replaces files via lock+rename, any config mutation invalidates immediately.
- **Live hook check on every call:** Even on a cache hit, `hooksMayRunPrCode()` always checks live whether a configured `hooksDir` (or a symlinked default `hooksDir`) resolves inside `worktree` and checks all four `PUSH_SYNC_HOOKS` (`pre-push`, `post-checkout`, `post-merge`, `reference-transaction`) via `statSync` (failing closed on any non-`ENOENT`/`ENOTDIR` error). Adding or removing a hook file is observed immediately with 0 git spawns.

### 2. Batched GraphQL Query in `prepare.ts`

- Exports `configuredReviewIdentity()` from `packages/cli/src/commands/review/lib/gh.ts`.
- Replaces sequential `gh pr view` + `gh repo view` + `currentUser()` calls in `runInPlacePrepare` and `runPrepare` (both fresh and resume paths) with a single `gh api graphql` call (`fetchPrepareContext` for full prepare; `fetchResumeContext` for minimal resume fields).
- When `REVIEW_IDENTITY_ENV` is configured, omits `viewer { login }` from the GraphQL query (preventing 403 / integration errors under GitHub Actions `GITHUB_TOKEN`) and uses the configured identity.
- Fails closed on any non-empty `errors` array or missing `repository` / `pullRequest` / `viewer`. Real `gh api graphql` prints that envelope on stdout **and exits 1**, so the diagnosis is read from the thrown error's stdout as well; a non-zero exit without an envelope keeps the original error.
- Compares logins case-insensitively in `eligibilityError()` (head-repository owner), `authorCanPush()` (PR author) and `isOwnReply()` (the watch's own replies), so a mixed-case stored viewer cannot make its own replies read as foreign, skipping the REST collaborator permission call for the viewer's own PRs. Folding only the second would refuse the viewer's own fork as "does not allow edits from maintainers" whenever GitHub reports the login in another case.

### 3. Direct `--job-ids` Fetch and Bounded-Concurrency Downloads in `ci-log.ts`

- **Snapshot `jobId`:** `packages/cli/src/commands/autofix-pr/snapshot.ts` adds optional `jobId?: number` (`CheckRun.databaseId`) to `ci_failed` events when `runId !== null` and `databaseId` is a positive safe integer.
- **Tool & CLI contract:**
  - `AutofixPrParams` (`packages/core/src/tools/autofix-pr.ts`) adds optional `job_ids?: number[]` (only for `command: 'ci-log'`, validated as safe positive integers, capped at 100 **distinct** ids — the same count the CLI applies after dedupe — then deduped in order and serialized as `--job-ids=<csv>`).
  - `ciLogCommand` (`packages/cli/src/commands/autofix-pr/ci-log.ts`) adds `--job-ids` parsed by `parseJobIdsOption()` (strict `/^[1-9]\d*$/`, safe integer check, deduped, max 100).
  - A blank `--job-ids=` means "no ids", not a malformed list: it falls back exactly like an omitted flag. A blank token inside a non-blank list is still refused.
  - When `--job-ids` is omitted or empty, `runCiLog` falls back identically to the existing `repos/${repo}/actions/runs/${runId}/jobs?per_page=30` paginated flow.
  - When `--job-ids` is supplied, `runCiLog` skips `runs/<runId>/jobs` pagination completely, resolves human-readable check names from the round's `autofix-pr-<pr>-snapshot.json` (matching `state.lastKnownHeadSha` and `runId`), and fetches only `repos/${repo}/actions/jobs/${id}/logs` scoped to the watch's trusted `owner/repo`. The whole snapshot read — `isRegularFile`, `readRegularFile` and the shape checks — sits inside one advisory `try`: a descriptor swapped for a FIFO/symlink or made unreadable between the check and the open costs the names (`job-<id>`), never the round's log.
  - The skill passes only ids whose own event carries that `runId`, at most 100 distinct ids, and only when **every** `ci_failed` event of that run carries a `jobId`. `--job-ids` replaces the run's whole listing, so a run with even one id-less failure would silently lose that check's log; with more ids, or any event lacking one, it omits `--job-ids` and lets the uncapped listing read the run.
- **Bounded concurrency & budget:**
  - Adds `ghAsync(args, { timeoutMs })` to `packages/cli/src/commands/review/lib/gh.ts` using `execFile` with the same transient 5xx retry policy and deadline enforcement.
  - `runCiLog` becomes `async` (supported natively by `withRefusals`) and runs up to `CI_LOG_CONCURRENCY = 4` workers over the failed job list.
  - Each worker trims its log immediately via `tailJob()` to bound peak memory, writes into a pre-allocated index slot to preserve deterministic output ordering, enforces `CI_LOG_BUDGET_MS` per worker, and converts 404/HTTP errors or empty/whitespace-only logs (e.g., still-running jobs) into `log unavailable: ...` lines without aborting sibling jobs.

## Call & Subprocess Reduction Summary

| Hot Path                                                                                           | Before (main)                                                               | After (Slice 2)                                                                  |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `autofix_pr` permission check (`snapshot` / `ci-log` / `reply` / `rerun` / `schedule` / `cleanup`) | 1 full `qwen autofix-pr status` Node CLI cold start (+ git scans inside it) | **0** Node CLI cold starts (in-process fs + anchor + git checks)                 |
| `autofix_pr` permission check (`sync` / `push`, warm hooks cache)                                  | 1 Node CLI cold start + 2 serial `git` spawns for hooks                     | **0** Node CLI cold starts + **0** `git` spawns for hooks (live `statSync` only) |
| `checkUnattendedWatch` / background fix launch check                                               | 1 full `qwen autofix-pr status` Node CLI cold start                         | **0** Node CLI cold starts                                                       |
| `prepare` (fresh / `--in-place`, viewer's own PR)                                                  | 4 `gh` calls (`auth status` + `pr view` + `repo view` + `api user`)         | **2** `gh` calls (`auth status` + 1 `api graphql`)                               |
| `prepare` (resume, viewer's own PR)                                                                | 3 `gh` calls (`auth status` + `pr view` + `api user`)                       | **2** `gh` calls (`auth status` + 1 narrow `api graphql`)                        |
| `ci-log` with `N` failed jobs & `--job-ids`                                                        | `ceil(totalJobs / 30)` paginated calls + `N` serial `gh` calls              | **0** listing calls + `N` `gh` calls at concurrency `min(4, N)`                  |

## Security Invariants Preserved

- Every symlink check (`O_NOFOLLOW`, `O_NONBLOCK`, `redirectedAncestor`) and external trust anchor check (`QWEN_AUTOFIX_ANCHOR_DIR`, `sameRepository`, `untrustedGitfile`, `untrustedCheckoutGit`, `untrustedSubmodules`) is enforced identically in-process and fails closed on any ambiguity.
- `hooksMayRunPrCode()` disables config caching when `[include]`/`[includeIf]`, `GIT_CONFIG`/`GIT_CONFIG_COUNT`/`GIT_CONFIG_PARAMETERS`, or symlinks are present, and always inspects hook files live.
- Direct `--job-ids` accepts only safe positive integers (`<= 100`) and requests only `repos/${trustedOwner}/${trustedRepo}/actions/jobs/${id}/logs`.
- GraphQL `errors` in `prepare.ts` fail closed before creating any branch, worktree, state file, or anchor.

## Verification & Measurements

Measured on this branch with `main` merged in (slice 1 landed); totals shift as upstream adds cases, so re-run rather than quote these numbers on a later baseline.

- Unit and integration tests: the core `autofix-pr` tool, in-process watch gate, bundled skill, and tool-surface-budget suites pass **278 / 278**; every CLI suite under `packages/cli/src/commands/autofix-pr/` plus `packages/cli/src/commands/review/lib/gh.test.ts` passes **786, with 1 pre-existing skip and 0 failures across 27 files**.
- Test layout: the new suites live in collocated siblings — `autofix-pr-watch-check.test.ts`, `prepare.graphql.test.ts`, `watch-state-roundtrip.test.ts` — sharing `autofix-pr.test-helpers.ts`, so `node .github/scripts/check-test-file-size.mjs` stays green without a `large-test-approved` bypass. The round-trip suite drives the real CLI `writeState`/`writeAnchor` into the core reader, so a one-sided field rename fails instead of silently turning every watch `unconfirmed`.
- Local benchmark (built dist): `status <pr> --no-work` cold CLI subprocess avg `867.11 ms` vs in-process `inspectConfirmedWatch` avg `40.66 ms` (**21.3x speedup**); `hooksMayRunPrCode` cold `14.50 ms` vs warm cache `0.21 ms` (**0 git spawns**).
- Mutation witness: 11 targeted arms — raw `process.env` in the hooks gate, signatures captured after the probe, anchor reported as a compromise, cap before dedupe, exact-case eligibility, no diagnosis on a non-zero `gh` exit, snapshot read outside the advisory block, no per-fetch timeout, a dropped query field, an unchecked linked gitfile, and a renamed state field — each reds its named test and is restored byte-for-byte. Earlier arms (`.qwen/tmp` symlink guard, trust anchor, serial downloads, ignored GraphQL errors) also still kill.
- Disclosed redundancy: for in-place inputs the `.git` trust arms are shadowed by clone-identity checks (`git worktree list` -> state discovery -> anchor). Measured with a probe; the in-place cases therefore pin those earlier guards, and no coverage is claimed for the shadowed arms.
- Full workspace `npm run build`, `npm run typecheck`, ESLint, Prettier, and `scripts/ts-file-size-ratchet.mjs` all pass, as does `node .github/scripts/check-test-file-size.mjs` (red bucket empty).

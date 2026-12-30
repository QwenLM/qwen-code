# `/autofix-pr` Performance Slice 3: Compressing LLM Turns and Reducing Redundant Confirmations

[English](2026-12-13-autofix-pr-slice3-turns-ux.md) | [简体中文](2026-12-13-autofix-pr-slice3-turns-ux.zh-CN.md)

Status: implemented. Date: 2026-12-13.

This design covers **Slice 3** of the `/autofix-pr` performance work: eliminating
fixed-order LLM round-trips inside a round and removing redundant confirmation
prompts during watch startup/resume, while preserving every existing safety,
trust, and compatibility invariant of
[`2026-10-21-autofix-pr-command.md`](2026-10-21-autofix-pr-command.md),
[`2026-10-31-autofix-pr-in-place-scheduled-ask.md`](2026-10-31-autofix-pr-in-place-scheduled-ask.md),
and
[`2026-11-28-web-shell-autofix-pr-entry-points.md`](2026-11-28-web-shell-autofix-pr-entry-points.md).

## 1. Problem

A typical `/autofix-pr` round currently spends 9–15+ pure-orchestration LLM
turns before and after the fix agent runs, even though the model has no real
decision branch between those steps:

1. **Round startup fan-out (6–10+ turns):**
   `status <pr>` → `sync <pr>` → (optional `sync <pr> --discard` on worktree
   leftover) → `snapshot <pr>` → paged `read_file(snapshot.json)` → `N` serial
   `ci-log <pr> <runId>` calls → `read_file(state.json)` (just to read `remote`
   and `baseRefName` for the brief).
2. **Round finish fan-out (3–5 turns):**
   `sync <pr>` → `push <pr> --snapshot-round <roundId>` → `write_file(plan)` →
   `reply <pr> <plan>` → (optional second `reply` when `resolveSkipped` hits a
   transient `head_mismatch`, `recheck_failed`, or `request_failed`).
3. **Startup/resume overhead & redundant confirmation:**
   - Starting `/autofix-pr <url> --in-place --watch` (including from Web Shell's
     `Watch and fix PR #<n> in this session` menu item) triggers **4**
     consecutive prompts in `DEFAULT` approval mode:
     1. `autofix_pr(prepare)` tool confirmation;
     2. `ask_user_question` (`Start` / `Cancel`);
     3. `autofix_pr(schedule)` tool confirmation ("Records the scheduled task of
        the watch of PR #n, replacing any it has") right after the user already
        confirmed both `prepare --in-place --watch` and `Start`;
     4. `cron_create` confirmation for the scheduled gate command.
   - Start step 5 also tells `--in-place` starts to call `autofix_pr(attended)`,
     even though an in-place watch can never hold an `unattended` grant, and a
     brand-new worktree watch (`resumed: false && !tookOver`) already revoked
     any prior grant inside `recordPrepared`.
   - Start step 8 runs a second `cron_list` immediately after step 6 cleared
     prior tasks and minted a new `task` id.

## 2. Goals and Non-Goals

### Goals

1. **Composite round helpers (`round-begin` and `round-finish`)** in a dedicated
   module (`packages/cli/src/commands/autofix-pr/round.ts`) wired into the
   `autofix_pr` tool (`packages/core/src/tools/autofix-pr.ts`):
   - `round-begin <pr>` combines ownership/status checks, `sync` (with safe
     auto-discard of prior-round leftovers in worktree mode only), `snapshot`
     (with one automatic `resync` retry), automatic `ci-log` fetching for all
     eligible `ci_failed` runs, and a compact structured summary (including
     200-char excerpts, `ciLogs` paths/statuses/unavailable jobs, `watch`
     metadata such as `remote` and `baseRefName`, plus tool-injected
     `preparedHere` and `unattended`).
   - `round-finish <pr> <plan>` combines `sync` → `push` (when not
     `--skip-push`) → `reply` with one built-in short-backoff retry for
     transient `reply` post errors or transient `resolveSkipped` reasons
     (`head_mismatch`, `recheck_failed`, `request_failed`).
2. **Preserve full backward compatibility**: keep standalone `status`, `sync`,
   `snapshot`, `ci-log`, `push`, and `reply` subcommands unchanged for existing
   scripts, tests, and exception-recovery paths.
3. **Preserve every safety invariant**:
   - `round-begin` and `round-finish` are both in `WATCH_COMMANDS` and
     `HOOK_COMMANDS`, enforcing `gitTrusted` and `hooksMayRunPrCode` at the same
     strictness as `sync` and `push`.
   - `--in-place` never discards local work, never stops on clean `unpushed`
     commits, and still asks (`Fix it` / `Not now` / `Stop watching`) before
     editing on scheduled/resumed rounds.
   - Stale scheduled ticks (cleaned up, stopped, taken over by another session,
     or `fix.fresh === true`) still short-circuit without prompting the user,
     while daemon-restarted tasks (`preparedHere: false`) still prompt under the
     approval mode.
4. **Eliminate the redundant `schedule` confirmation on Start/Resume** via a
   one-shot `watch:initial` permission match that is strictly consumed on first
   use or upon entering any round helper (before any untrusted PR content is
   read).
5. **Streamline `SKILL.md`** to prefer `round-begin` / `round-finish` and drop
   no-op startup turns (`attended` on `--in-place` or freshly prepared watches,
   redundant pre-round `status` after `prepare`).

### Non-Goals

- Changing GitHub API batching, GraphQL pagination, or daemon watch polling
  (Slices 1/2).
- Weakening `prepare`, `ask_user_question`, or `cron_create` safety gates, or
  skipping the `--in-place` Start/Cancel confirmation.
- Adding a second confirmation modal inside Web Shell's sidebar/tooltip menu
  (see Section 5 for the tradeoff analysis).

## 3. Detailed Design

### 3.1 `qwen autofix-pr round-begin <pr> [--task <id>] [--discard] [--lines <n>]`

Implemented in `packages/cli/src/commands/autofix-pr/round.ts`:

**One absolute call deadline (both composites).** The tool kills a helper at
`AUTOFIX_PR_TIMEOUT_MS` (10 min) and keeps only what already streamed, while a
composite prints nothing until its last line. Each stage budget was sized for a
call of its own (`sync` 3 min of submodule fetch, `snapshot` 8 min of reply
checks, `ci-log` 8 min, `push` 9 min), so chaining them overran the cap. Both
composites now compute `Date.now() + AUTOFIX_PR_TIMEOUT_MS - 30_000` on their
first line — the cap is imported from the tool that owns the kill, never copied
as a literal, so lowering the owner cannot leave the composites budgeting a
call they no longer get — and pass it down: `runSync(..., deadlineMs)` caps the
submodule fetch,
`takeSnapshot({..., deadlineMs})` caps the reply check through
`ReplyCheck.deadlineMs`, `fetchCiLog` gets
`min(deadline, now + CI_LOG_BUDGET_MS)` and its run-listing branch is bounded by
the same budget, `runPush(..., deadlineMs)` caps the git push timeout, and
`runReply({..., deadlineMs})` caps its own read. A stage that cannot start is
skipped, not killed: `round-begin` answers `action: "budget"` with the sync it
finished, a run whose fetch no longer fits is recorded `unavailable` with that
reason, and `round-finish` answers `phase: "budget"` carrying `pushed`/`sha` so
a landed push is never repeated. A retry is a second full `reply` pass, so it is
admitted only with at least `RETRY_PASS_MIN_MS` (30 s) left: an estimate of what
one pass needs to re-read the PR and its candidate threads, not a bound on it —
`reply`'s own posting and resolve calls are not yet capped by the deadline they
are handed. The backoff is clamped by that deadline and the admission re-checked
after it, and `postRetried` is reported only when a second pass actually ran.
The merged reply keeps the first pass's `skipped` and `ignoredChecks`: those
count plan entries against the state each pass started from, so summing them
would report a fresh round as having skipped the replies it just posted, while
`handledCommentIds` and `handledChecks` count only ids fresh against persisted
state and do sum.

**The deadline and sync's own submodule timeout are read before any failure is
classified.** Bounding a stage makes running out of time look like the stage's
own failure: `sync` bounds its submodule fetches by both its own 180 s
`SUBMODULE_FETCH_BUDGET_MS` (and 60 s per-fetch cap) and the caller's deadline,
and a fetch cut short by either answers the same
`{synced: false, reason: "… is not clean …"}` real breakage does. `sync`
therefore marks that outcome `timedOut: true`, and both composites test
`sync.timedOut === true || Date.now() >= deadline` _before_ they classify the
sync — in `round-begin` on both the first sync (skipping automatic `--discard`
escalation too) and the automatic resync retry, and in `round-finish` on the
push path and the `--discard` path (where it returns `phase: "budget"` directly
instead of falling through to `reply`). Otherwise one slow submodule fetch
would answer `blocked` (which ends the watch through Section "Stop"),
`sync_blocked` (which discards the round's verified fix) or `stop`, where
`budget` keeps the finished work and retries in a fresh call. A `synced: false`
without `timedOut` produced _inside_ the deadline still answers those.

**A push the deadline killed checks whether it landed first, and otherwise
answers `budget` — never `push_failed`.** `pushRef` reports the
`killed`/`ETIMEDOUT` condition `ci-log` already reads, because a timed-out
child leaves both streams empty and the streams alone cannot tell a kill from a
push git refused. Before returning `budget`, `pushLocked` runs the existing
`landed` check (`remoteHead === head`) with a short `LANDED_CHECK_TIMEOUT_MS`
(5 s) cap — well inside the composite's 30 s safety margin, so a commit the
remote already took before the kill is still recorded (`lastKnownHeadSha`,
`pushedShas`, `pushCount`, `lastPush` for thread resolution) and `round-finish`
answers `phase: "budget", pushed: true, sha` so the next call runs `reply`
only. If it did not land (or the 5 s check itself timed out), the killed path
skips `remoteHeadMoved` (never burning another 120 s `GIT_TIMEOUT_MS`) and
returns `{pushed: false, action: "budget"}` → `phase: "budget", pushed: false`;
without a composite deadline (standalone `push`, its own nine minutes) a
timeout is still a failed push. As a fallback for the case where the remote did
take the commit before the kill _and_ the 5 s `ls-remote` also timed out,
`sync` marks `alreadyOnRemote: true` when the worktree's `HEAD` was already the
new PR head before `sync` ran (never when `sync` fast-forwarded a no-commit
worktree to someone else's push), and `round-finish` treats a subsequent
"nothing to push" with `sync.alreadyOnRemote` as `adopted: true, sha` and goes
straight to `reply` instead of answering `phase: "push"` / `needs_human`. A
push is not started at all with less than `PUSH_MIN_MS` (1 s) left — the
smallest timeout `pushRef` would hand it, below which the attempt would overrun
the cap anyway.

1. **Local state & ownership validation**: `requireState` → `assertWatching` →
   `assertNoFixInFlight`. Rejects `--discard` immediately when
   `state.inPlace === true`.
2. **Sync with bounded leftover cleanup**:
   - Runs `runSync(pr, Boolean(discard), task)`.
   - In **worktree mode only** (`!inPlace && !discard`): if `runSync` throws
     `AutofixPrRefusal('worktree_dirty')` or returns `action: 'merge'`,
     `synced: false`, or `(unpushed ?? 0) > 0`, automatically re-runs
     `runSync(pr, true, task)`, sets `autoDiscarded: true`, and preserves any
     `abandonedFix` reported by the first `runSync` (since the first call
     already cleared the marker on disk).
   - In **`--in-place` mode**: never discards. Clean `unpushed > 0` continues
     normally with `unpushed` forwarded in the output; dirty or diverged
     checkout returns immediately with `action: 'blocked'`, `synced: false`, and
     `reason` so the skill asks the user.
   - If `!sync.synced` even after worktree discard, returns immediately with
     `action: 'blocked'` and does not call `snapshot`.
3. **Snapshot with single `resync` retry**:
   - Calls `takeSnapshot({ pr, task })` (extracted from `snapshot.ts`, writing
     the full snapshot file to `paths.snapshotPath` with a fresh `roundId` and
     keeping `runSnapshot`'s stdout format unchanged).
   - If `action === 'resync'`, performs one additional `sync` (with the same
     worktree/in-place guard) + `takeSnapshot` (`resyncAttempts: 2`). If the
     second snapshot is still `resync`, returns `action: 'resync'` so the skill
     stops with `"someone else is pushing to this PR"`.
   - Re-reads `state.json` for up-to-date `watch` metadata (`worktreePath`,
     `remote`, `baseRefName`, `headRefName`, `pushTarget`, `inPlace`,
     `preparedAt`, `pushes`, `maxPushes`), eliminating the model's separate
     `read_file(state.json)` turn.
4. **Automatic `ci-log` collection on `action === 'fix'`**:
   - Collects unique `runId`s (and per-run `jobId`s when every failing check of a
     run carries one) from `ci_failed` events where `runId !== null && !startupFailure && !exhausted`.
     Only that run's own ids are forwarded, and at most `MAX_DIRECT_JOB_IDS`
     (100) distinct ones: past the cap the direct ids are omitted and the run
     listing reads them instead, which has no such cap — refusing here would
     cost a wide matrix every log of the round.
   - Awaits `fetchCiLog(pr, runId, lines, task, directJobIds, deadlineMs)`
     (extracted from `ci-log.ts`, reusing Slice 2's direct `--job-ids` path and
     bounded-concurrency downloads under a shared 8-minute wall-clock deadline
     plus explicit `unavailableJobs` tracking; `runCiLog`'s stdout remains
     `{ path, jobs }`).
   - Maps each `runId` into `ciLogs[String(runId)]`:
     - `{ status: 'ok', path, jobs, unavailableJobs? }` on success;
     - `{ status: 'rerun', reason }` when `fetchCiLog` refuses with
       `no_failed_job` (without aborting the rest of `round-begin`).
     - `{ status: 'unavailable', reason }` for a non-`AutofixPrRefusal`
       transport or log-write failure: the snapshot, its `roundId` and its
       events are already persisted, so only that run's log degrades — the
       same treatment a job whose log could not be read already gets via
       `unavailableJobs`.
     - Other structural refusals (`task_replaced`, `watched_elsewhere`,
       `pr_closed`, `failed`, etc.) still throw fail-closed.
5. **Compact event summary**:
   - Summarizes up to 100 events (`MAX_SUMMARY_EVENTS`), normalizing whitespace
     and truncating each body excerpt to 200 Unicode code points (never slicing
     UTF-16 surrogate pairs) while keeping full text in `snapshotPath`.
   - Includes `type`, `ref` fields (`key`, `threadId`, `replyTo`, `id`,
     `commentIds`, `path`, `line`, `outdated`, `author`, `trust`, `state`,
     `deferredOnly`, `startupFailure`, `exhausted`, `url`, `excerpt`, plus
     `jobId` on `ci_failed`), so the main session can write `brief.md` and
     render `--in-place` proposals without paging `snapshot.json`.
   - `watch` carries `reply` and `resolve` as the watch was started with them:
     the round passes `--no-post` / `--no-resolve` from this summary, since it
     does not call `status` separately, and `reply`'s own server-side guard
     only fires for task-carrying rounds.

### 3.2 `qwen autofix-pr round-finish <pr> <plan> [--task <id>] [--snapshot-round <roundId>] [--skip-push] [--discard] [--no-post] [--no-resolve]`

Implemented in `packages/cli/src/commands/autofix-pr/round.ts`:

1. **Validation**: `plan` must pass `isPlanPath` and `misplacedPlan()` in the
   tool (identical to `reply`). `--discard` is only accepted with `--skip-push`
   and is always refused for `--in-place`.
2. **Sync + Push (when `!skipPush`)**:
   - Runs `runSync(pr, false, task)`. If `worktree_dirty` is thrown, `refusal.ts`
     maps `round-finish` + `worktree_dirty` → `next: 'needs_human'` (same as
     `push`). If `!sync.synced`, `sync.action` is set, or `sync.dropped` is set,
     returns immediately at `phase: 'sync'` without pushing or replying.
   - That answer's `action` is sync's own `merge`, `resync` when `sync.dropped`
     is set, or `sync_blocked` when sync answered `synced: false` with no
     action. `SKILL.md` routes the `dropped` case to the standalone `dropped`
     rule (start the round over from step 1 on the new head, once per turn) and
     never to `push`: a history rewrite reset the round's commits away, and
     push's "nothing to push" would otherwise read as "already on the PR",
     answering items fixed for commits that are no longer there.
   - Runs `runPush(pr, task, snapshotRound)`. If `!push.pushed` (`action: 'resync'`,
     `action: 'stop'`, or `nothing to push`), returns immediately at
     `phase: 'push'` without replying so a reply can never claim `"Fixed in"`
     for an unpushed commit.
3. **Optional discard (when `skipPush && discard`)**:
   - Runs `runSync(pr, true, task)` (refused on `--in-place`). If `!synced`,
     returns immediately at `phase: 'discard'`, `action: 'stop'` without
     replying.
4. **Reply with built-in transient retry**:
   - Runs `runReply({ pr, planPath, post: !noPost, resolve: !noResolve, task })`.
   - Retries once after a short backoff (default 1500 ms, overridable via
     `AUTOFIX_PR_RETRY_DELAY_MS` for tests) on transient post/lock errors
     (non-`AutofixPrRefusal` `failed` or `busy`).
   - **A failed reply is always reported under `reply`'s own next step, and a
     successful push is never hidden**: when `reply` ultimately fails (e.g.
     `plan_invalid` or a repeated network error), returns JSON with exit 0
     containing `phase: 'reply_failed'`, `replied: false`, and
     `replyError: refusalOf('reply', err)` — so `next` carries `reply`'s
     semantics (`retry`, `fix_plan`, …), not the composite's push-stage
     `needs_human`. When a push already succeeded it also carries `pushed: true`,
     `sha`, `pushes`, `maxPushes`, `reachedMaxPushes`, so the model fixes the plan
     or retries `reply` without losing push state or re-pushing. Under
     `--skip-push` the same structured answer is returned (`pushed: false`)
     instead of rethrowing.
   - When `reply` succeeds with retryable `resolveSkipped` entries —
     `head_mismatch`, `recheck_failed`, or `request_failed` that `reply` itself
     marked `transient: true` — waits briefly (default 2000 ms, overridable via
     `AUTOFIX_PR_RETRY_DELAY_MS`) and runs `runReply` once more with the same
     plan, unioning `resolvedThreads`, accumulating counts, and preserving the
     first reply result if the retry itself throws (recording
     `resolveRetryError`). Permanent failures (a revoked-token `request_failed`,
     `graphql_error`) are not retried, so a 600 s composite call never re-runs a
     whole `reply` pass over an error that fails identically.
   - The merged outcome keeps the second pass's `resolveSkipped`, so an
     `already_resolved` entry there is the retry meeting a thread the first
     pass resolved. `SKILL.md` carves that reason out of "these threads were
     not resolved", as round step 9 already does.
   - CLI options are declared positive (`post` / `resolve`, default `true`) as
     `reply` and `schedule` already do, reading `argv['post'] === false`: yargs'
     boolean-negation parses `--no-post` into `post: false`, so declaring a
     literal `no-post` option would leave `.strict()` rejecting the very
     spelling the tool emits.

### 3.3 Core Tool Layer (`autofix-pr.ts` & `autofix-pr-grants.ts`)

1. **Permission parity**: `'round-begin'` and `'round-finish'` are added to
   `AUTOFIX_PR_COMMANDS`, `WATCH_COMMANDS`, `HOOK_COMMANDS`, and `SKILL.md`'s
   `allowedTools` (`watch:confirmed`).
2. **In-process read-only preflight short-circuit for `round-begin`**:
   - In `getDefaultPermission`, when checking `round-begin` (and not blocked by
     shell deny/ask rules or `PLAN`/`YOLO` mode), `probeRoundBeginSkip`
     (in `autofix-pr-watch-check.ts`) inspects the watch state and fix marker
     in-process with 0 CLI subprocess spawns before `stillPrepared` runs.
   - If the watch does not exist (`not_prepared`), has `ended !== null`
     (`watch_stopped`), has `sessionId` owned by another session
     (`watched_elsewhere`), does not match the provided `--task`
     (`task_replaced`), or has a fresh fix marker (`fix_in_flight`), the
     invocation records a read-only `roundBeginSkip` payload and returns
     `'allow'`; `execute()` returns that JSON immediately **without spawning
     any subprocess**.
   - Every skip payload is `{action, reason, pr}` and nothing else. The state's
     own strings are workspace-derived free text — `ended.reason` is whatever
     `cleanup` wrote (a branch held by another checkout, uncommitted changes),
     not a closed enum — and relaying them verbatim would hand a process that
     can write the clone's `.qwen/tmp` a prompt-free line into the model's
     context. The skill selects each answer by `reason` alone, so those fields
     carry no contract value; the fix-marker reader returns only its boolean.
   - `execute()` consumes the one-shot `watch:initial` grant **before** it
     returns that payload, in the same place and under the same
     `INITIAL_SCHEDULE_REVOKE_COMMANDS` set as the helper the skip stands in
     for: a round that surfaced workspace text with no prompt must not leave
     the grant armed for a later `schedule`.
   - The freshness predicate is bound-for-bound equivalent to the CLI's
     `freshAttempt`, including the mtime upper bound
     (`mtimeMs <= now + FIX_CLOCK_SKEW_MS`): without it an ahead-of-clock mtime
     makes `now - mtime` negative, the probe answers `fix_in_flight` on every
     tick, and no helper ever gets to clear the marker.
   - One `scanWatchStates` helper classifies the clone's state files for both
     readers of them: `sawUnusablePath` (there but no plain file — symlink,
     directory, redirected ancestor, unreadable) and `sawInvalidState`
     (content that could not be read or parsed, or another PR's). The preflight
     treats either as ambiguity and falls through to the full fail-closed
     check, never reading it as `not_prepared`, which would have the model
     delete the task; `inspectConfirmedWatch` keeps its own policy — such a
     path is not a watch it can confirm, and its remaining trust checks still
     decide. "Absent in this root" (`lstat` ENOENT) stays normal absence for
     both. The same rule holds for the **whole** state, not only the fields
     these decisions read: `parseWatchState` mirrors every rule of the CLI's
     `stateDefect`, so a state it refuses over any field is invalid here too.
     That covers `watch.every` outside `WATCH_INTERVALS`, an `instructions`
     that is absent, over `MAX_INSTRUCTIONS_CHARS` or carries a control
     character, a missing or malformed `remote`/`pushTarget`/`headRefName`/
     `baseRefName`/`lastKnownHeadSha`/`pushedShas`, the id lists and counters,
     `lastPush`, `needsHuman`, `failingChecks`, and an `inPlace`/`inPlaceWatch`
     that is present but not `true` — `false` is a defect there, not a worktree
     watch. The mirror is duplicated rather than shared because core cannot
     import the CLI package, and it is needed by both readers: the preflight
     would otherwise select a skip reason (`task_replaced`, `watch_stopped`,
     `watched_elsewhere`) that has the round delete a live watch's task over a
     file the CLI would refuse, and `inspectConfirmedWatch` would report that
     same state as a confirmed watch and let helpers run without a prompt on
     it. The shared fixture writes a state the CLI's reader accepts, so these
     arms are rejections of an otherwise valid watch rather than of a fixture
     that was never readable.
     The task regex coerces its argument, so a 12-digit number is a state the
     CLI's reader accepts while `assertWatching` still refuses the round's
     string task against it; the extraction's string guard is what keeps the
     preflight answering `task_replaced` instead of reading that number as the
     watch's own task and letting the round run into a helper that refuses.
   - The preflight runs in every approval mode except YOLO and plan.
     `SKILL.md` says so, and extends the quiet scheduled-round rule to the
     refusal shape a YOLO/plan session gets instead (`fix_in_flight`,
     `next: report`), so a busy watch does not report on every tick.
   - If the watch belongs to this session with `ended === null`, matching task,
     and no fresh fix in flight, `stillPrepared` runs in-process
     `inspectConfirmedWatch` + cached `hooksMayRunPrCode`: daemon-restarted
     watches (`preparedHere: false`), untrusted git directories, or PR git hooks
     all fall through to normal approval-mode confirmation.
   - After a normal `round-begin` subprocess finishes, `annotateRoundBegin`
     injects `preparedHere` and `unattended` directly onto the JSON result,
     removing the separate pre-round `status` call on both fresh starts and
     scheduled ticks.
   - **A composite is matched against every shell route it runs.** `asShell`
     stands the tool call for the shell command it would otherwise run, so a
     rule denying or asking for that command applies here too. A composite
     runs its helpers in-process, so matching only the top-level
     `qwen autofix-pr round-finish <pr> <plan>` would let a rule such as
     `Bash(qwen autofix-pr push *)` through and push with no prompt — the
     opposite of what that rule says. `shellCommands()` therefore evaluates
     the composite's own command plus each helper it runs:
     - `round-begin`: **both** plain `sync` and `sync --discard` (because
       `syncForRoundBegin` escalates leftovers to `sync --discard` outside
       in-place, and `round-begin --discard` still runs plain `sync` on its
       automatic resync retry; `asShell` does not read disk or trust a possibly
       stale in-memory `inPlace` flag, so both variants are always matched),
       plus `snapshot` and `ci-log`.
     - `round-finish`: plain `sync` + `push` when `skip_push` is unset;
       `sync --discard` when `skip_push` and `discard` are both set; **no
       `sync` and no `push`** on the reply-only path (`skip_push: true` without
       `discard`, where `runRoundFinish` runs neither); plus `reply`.
       Each route is built from the same `autofixPrArgs` with the round's own
       arguments. `ci-log`'s per-run id is not known until the snapshot has been
       read, so its route carries the PR, task and line count only — a rule
       naming the helper matches it, one naming a single run id cannot be
       anticipated here. Any denial refuses the call and names the command it
       matched; any ask rule asks for the call.
3. **One-shot `watch:initial` for initial `schedule` confirmation**:
   - `autofix-pr-grants.ts` maintains an in-memory `initialSchedules` set per
     `(sessionId, pr)` (leaving `ConfirmedWatch`'s shape unchanged).
   - `recordPrepared` grants `initialSchedule` **only** when `authorCanPush === true`
     and either `!inPlace` or (`inPlace` with explicit `params.watch === true`
     or `reported.inPlaceWatch === true`, emitted by `prepare.ts` for scheduled
     in-place watches). One-shot `--in-place` and `authorCanPush: false` never
     receive it.
   - `consumeInitialSchedule(sessionId, pr)` revokes the flag immediately before
     executing `schedule` **or any round helper** (`round-begin`, `round-finish`,
     `snapshot`, `ci-log`, `sync`, `push`, `reply`, `rerun`, `fix-end`), the
     read-only `round-begin` skip included, as well as on `cleanup`, session
     reset, or watch replacement. Consumption is before the spawn, fail-closed:
     a helper that failed still burned the grant.
   - **Deliberate residual**: `status` is not in that set. It prints `ended` and
     `needsHuman` from the same state file, and in the resume flow it runs while
     the grant is armed; adding it would re-prompt the legitimate
     resume-then-`schedule` flow the one-shot exists to make frictionless. The
     skip path no longer relays any of that text, but `status`'s own output is
     the CLI's and is relayed as it stands. Closing that surface means either
     the revoke-set trade-off above or bounding the CLI's `status` output,
     neither of which this slice takes.
   - `autofixPrWatchMatch` returns `'initial'` for `command: 'schedule'` only
     when `watchConfirmed && hasInitialSchedule`. `SKILL.md` allows
     `autofix_pr(command:schedule,watch:initial)`, eliminating the redundant
     prompt during Start/Resume while ensuring that:
     - `schedule` still keeps `getDefaultPermission() === 'ask'` and
       `hideAlwaysAllow: true`;
     - any second `schedule` or any `schedule` invoked during/after a round
       (when untrusted PR content is in context) gets `watch: 'confirmed'` and
       **always prompts**;
     - deny rules (`AutofixPr(command:schedule)`) and shell ask/deny rules still
       take full precedence.

## 4. Expected Turn & Confirmation Reduction

| Flow                                                                                                                   | Before                                                                                        | After                                                                                                          | Saved                                           |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Round start (`status` + `sync` + [`--discard`] + `snapshot` + `read_file(snapshot)` + `N×ci-log` + `read_file(state)`) | `6 + N` to `8 + N` LLM turns                                                                  | **1 turn** (`round-begin`)                                                                                     | `5 + N` to `7 + N` turns                        |
| Round finish (`sync` + `push` + `write_file(plan)` + `reply` + [transient retry `reply`])                              | `4` to `5` LLM turns                                                                          | **2 turns** (`write_file(plan)` + `round-finish`)                                                              | `2` to `3` turns                                |
| Full fix round (with 2 failing CI runs + 1 transient `head_mismatch`, excluding the `agent` turn itself)               | ~12–14 orchestration turns                                                                    | **4 orchestration turns** (`round-begin`, `write_file(brief)`, `write_file(plan)`, `round-finish`) + 1 `agent` | ~8–10 turns (~65–72% fewer orchestration turns) |
| Web Shell `Watch and fix` (`--in-place --watch`) startup confirmations (DEFAULT mode)                                  | 4 prompts (`prepare`, `ask_user_question`, `schedule`, `cron_create`) + no-op `attended` turn | **3 prompts** (`prepare`, `ask_user_question`, `cron_create`), 0 `schedule` prompt, 0 `attended` turn          | -1 confirmation prompt, -2 startup turns        |

## 5. Web Shell Entry Point Tradeoff Analysis

We audited `WebShellSidebar.tsx`, `SessionDetailsTooltip.tsx`,
`AutofixPrActionButton.tsx`, `StartAutofixPrDialog.tsx`, `App.tsx`, and the
entry-points design (`2026-11-28-web-shell-autofix-pr-entry-points.md`):

1. **Why not add a Web Shell modal before dispatching `startInSession`?**
   - `2026-11-28-web-shell-autofix-pr-entry-points.md` Decision 2 & 4
     intentionally established one-click dispatch for session-owned compact
     surfaces (`SessionDetailsTooltip` hover popovers cannot safely nest
     portaled modals without hover-dismiss races, and both sidebar menu and
     tooltip share `resolveSessionAutofixPrAction`).
   - Adding a frontend confirmation dialog before sending `/autofix-pr <url> --in-place --watch`
     would **increase** total user clicks (frontend modal + `prepare` tool
     confirmation + `ask_user_question` + `cron_create`), because frontend UI
     cannot bypass `prepare`'s trust anchor or `cron_create`'s gate-command
     confirmation.
   - `WebShellSidebar.tsx` (12,124 lines) and `App.tsx` (31,354 lines) are also
     pinned by `scripts/ts-file-size-ratchet.json`, and existing unit tests
     (`WebShellSidebar.bind-pr.test.tsx`, `SessionDetailsTooltip.test.tsx`,
     `AutofixPrActionButton.test.tsx`) explicitly pin one-click `startInSession`
     dispatch.
2. **Conclusion**: The real UX friction after clicking `Watch and fix` was
   backend-side: the redundant `schedule` tool prompt immediately after
   `prepare --in-place --watch` + `Start`, the wasted `attended` turn, and the
   slow multi-turn startup (`status` → `sync` → `snapshot` → `read_file` →
   `ci-log` → `read_file`) before the user saw anything happen. Fixing those in
   the CLI/tool/skill layer eliminates the duplicate confirmation and cuts
   time-to-first-action sharply with zero frontend bloat or regression risk.

## 6. Risks and Mitigations

- **Risk: Prompt injection calling `schedule` via `watch:initial`.**
  - _Mitigation:_ `initialSchedule` is strictly revoked before executing the
    first `schedule` OR any round helper (`round-begin`, `snapshot`, `sync`,
    `ci-log`, `push`, `reply`, `rerun`, `fix-end`) — i.e., before any untrusted
    PR text enters the conversation.
- **Risk: `round-finish` pushing and then failing `reply`, causing a retry loop
  to lose the pushed SHA — or describing an unpushed reply failure as a push
  failure that needs a person.**
  - _Mitigation:_ Whenever `reply` fails, `round-finish` exits 0 with
    `phase: 'reply_failed'` and `replyError: refusalOf('reply', err)`, so the
    next step is `reply`'s own (`retry`, `fix_plan`, `end_task`, …). When a push
    succeeded it also carries `pushed: true` and `sha`, so the caller
    fixes/retries `reply` directly without re-pushing; under `--skip-push` it
    reports `pushed: false` rather than throwing the composite's push-stage
    `needs_human`.
- **Risk: a clock skewed forward stalls a watch silently.**
  - _Mitigation:_ the probe's fix-marker freshness carries the same mtime upper
    bound as the CLI's `freshAttempt`, so an ahead-of-clock marker is not a live
    fix and the round proceeds (where `sync` clears the abandoned marker).
- **Risk: a tampered or half-written state file reads as "no watch" and has the
  cron task of a live watch deleted.**
  - _Mitigation:_ only `lstat` ENOENT counts as absence; a symlink, directory,
    redirected ancestor, unreadable, unparseable or foreign-PR state file falls
    through to the full fail-closed check and prompts.
- **Risk: `--in-place` accidentally discarding user work in `round-begin` or
  `round-finish`.**
  - _Mitigation:_ Both `round.ts` and `sync.ts` independently reject `--discard`
    on `inPlace: true` watches; `round-begin` never auto-discards when
    `inPlace === true` and preserves clean `unpushed` commits.

## 7. Validation Plan

1. CLI unit tests (`packages/cli/src/commands/autofix-pr/round.test.ts`,
   `ci-log.test.ts` and `refusal.test.ts`): full matrix for `round-begin`,
   `round-finish`, auto-discard vs `--in-place` protection, `resync` retry cap,
   `ci-log` `no_failed_job`, a degraded `unavailable` run beside a successful
   one, a structural refusal still throwing, `unavailableJobs` asserted at its
   producer (`fetchCiLog`) for the 404, empty-log and out-of-time jobs,
   `reply` post retries, resolve retries gated on `transient` (a permanent
   `request_failed` and `graphql_error` get one call), `reply_failed` push
   preservation and its `pushed: false` form under `--skip-push`, and coded
   refusal mapping, and the direct job-id cap in both directions (100 ids
   forwarded, 101 falling back to the run listing). The three consumers of the
   composite deadline are pinned at their own producers rather than through the
   composite's mocks: `snapshot.reply-check-deadline.test.ts` (a reply check
   whose deadline has passed asks nothing, with a generous-deadline control
   that does), `ci-log.test.ts` (the run listing's `timeoutMs` is the inherited
   deadline, with the own-budget control), and `reply.deadline.test.ts` (the
   deadline reaches the reply check `fetchPrData` is handed, and is absent when
   none was given). `round.test.ts` pins both retry admissions — time left but
   below one full pass, and the backoff spending the pass it needed — that
   `postRetried` is absent when no second pass ran, and that the merged counters
   report the first pass's `skipped` and `ignoredChecks`. It also pins the
   ordering on all four paths in both directions: a sync that answers
   `synced: false` after the deadline — or inside the deadline with
   `timedOut: true` from `sync`'s own 180 s submodule budget — is `budget` on
   `round-begin` (with no automatic `--discard` escalation), on its resync
   retry, on `round-finish`'s push path and on its `--discard` path (without
   falling through to `reply`), while a non-timed-out `synced: false` inside
   the deadline is still `blocked`, `sync_blocked` and `stop`. It further pins
   the `alreadyOnRemote` fallback (`round-finish` adopts and proceeds to
   `reply` only when `sync.alreadyOnRemote` is true, and still answers
   `phase: "push"` when `sync` fast-forwarded to someone else's commit).
   `sync.test.ts` pins `timedOut: true` on a deadline-truncated submodule fetch
   (absent on an unreachable commit) and `alreadyOnRemote` in both directions
   (worktree HEAD already on remote vs fast-forward to someone else's push).
   `push.test.ts` pins both deadline-killed shapes against real bare-remote
   hooks: a four-second `pre-push` hook killed before landing answers
   `action: "budget"` with the remote unmoved (below `PUSH_MIN_MS` the hook
   never starts; roomy control lands it), and a four-second `post-receive` hook
   killed _after_ the remote updated the ref is still detected by the bounded
   `ls-remote` check and recorded as `pushed: true` with `lastPush`.
2. CLI integration tests (`packages/cli/src/commands/autofix-pr/chain.integration.test.ts`):
   real temporary git clone + bare remote end-to-end chain through `prepare` →
   `round-begin` → commit → `round-finish` in both worktree mode (leftover
   auto-discard, CI log download, push, reply, and thread resolution) and
   `--in-place` mode (`--discard` refusal, clean local `unpushed` commit
   preservation, push, reply, and thread resolution), plus a case driving the
   real command module with the literal `--no-post --no-resolve` spelling the
   tool emits and asserting nothing was posted and no thread resolved, and a
   case passing `--no-resolve` alone, where `reply` reaches its resolve phase,
   asserting the reply was posted while the thread stayed open.
3. Core tool & skill tests (`packages/core/src/tools/autofix-pr.test.ts`,
   `packages/core/src/tools/autofix-pr.round-helpers.test.ts`,
   `packages/core/src/tools/autofix-pr-watch-check.test.ts`,
   `packages/core/src/skills/bundled/autofix-pr/SKILL.test.ts`,
   `packages/core/src/config/autofix-pr-tool-activation.test.ts`):
   `WATCH_COMMANDS` / `HOOK_COMMANDS` / `misplacedPlan` enforcement for
   `round-begin` and `round-finish`; `roundBeginSkip` read-only short-circuit
   vs `preparedHere: false` prompting; an ahead-of-clock fix marker not read as
   a live fix (and one within the skew still read as live); a truncated,
   non-JSON, foreign-PR, symlinked or directory state file falling through to
   `ask` while absence stays a quiet skip; `watch:initial` single-use
   consumption enumerated over an independent list of all ten revoke commands
   (plus set equality, so dropping any member reds); `SKILL.md` frontmatter,
   every `round-finish` phase and `sync_blocked`, the `sync.dropped` routing
   that keeps a history rewrite out of push's "nothing to push", the
   `already_resolved` carve-out, the preflight's approval-mode split with the
   quiet refusal shape, the `autoDiscarded` report, the four hooks-clone
   helpers, and the safety contracts; the shared watch-state scan is pinned on
   the same planted shapes for both readers (preflight defers, inspection
   denies, absence stays absence), and `reply.resolve-transient.test.ts`
   stamps a both-attempts 502 resolve failure `transient: true` at its
   producer. The skip path is pinned on both halves: its payload is exactly
   `{action, reason, pr}`, with a planted `ended.reason` never appearing in it,
   and it consumes `watch:initial` — read back through the match once the watch
   is active again — as does a helper whose subprocess failed, since
   consumption is before the spawn. The task comparison is pinned in both
   directions (`probe('aaaaaaaaaaaa')` against `watch.task: 'aaaaaaaaaaaa'`
   stays null, `'bbbbbbbbbbbb'` answers `task_replaced`), including a state with
   no `watch` at all, which the CLI's `assertWatching` also refuses, and a
   12-digit numeric task the CLI's regex accepts by coercion but
   `assertWatching` refuses against the round's string task. The state-validity
   mirror is pinned by a corpus of fifty-six shapes the CLI's `stateDefect`
   refuses — including inputs chosen so each conjunct (`commandSafe(remote)`,
   `commandSafe(baseRefName)`, `stateBranchName(headRefName)`,
   `STATE_OWNER_RE`, `STATE_REPO_RE`, `watch.resolve`, integer bounds,
   `pendingPosts`, `failingChecks`) is rejected only by itself rather than
   shadowed by an earlier guard — each asserted to make the preflight defer
   _and_ `inspectConfirmedWatch` report the state invalid. The composite's
   shell-rule fold is pinned in `autofix-pr.shell-rules.test.ts` through a real
   `PermissionManager`: a deny on `Bash(qwen autofix-pr push *)` refuses
   `round-finish` naming the inner command and leaves `round-finish
--skip-push` at `ask`; a deny or ask on `Bash(qwen autofix-pr sync 12
--discard)` matches `round-begin` even without `discard: true`, while a deny
   on plain `sync 12` matches `round-begin --discard`; a deny on `Bash(qwen
autofix-pr sync *)` leaves reply-only `round-finish --skip-push` at `ask`
   while refusing `round-finish --skip-push --discard` and the push path; a
   deny on `snapshot` refuses `round-begin`, an ask rule on `push` asks for
   `round-finish`, and a rule naming the composite itself still applies.
   `SKILL.test.ts` pins the flow-list token
   `autofix_pr(command:schedule,watch:initial)` verbatim. The composite
   tool-layer suite lives in
   `autofix-pr.round-helpers.test.ts`, the transient stamp in
   `reply.resolve-transient.test.ts` and the shell-rule fold in
   `autofix-pr.shell-rules.test.ts`, all siblings reusing the existing
   fixtures, so `autofix-pr.test.ts` stays under the test-size ceiling
   (2,481 lines) and `reply.test.ts` takes no additions at all — it is already
   2,565 lines, over the 2,500 hard limit, where the guard blocks any growth
   beyond +30 net lines.
4. Web Shell regression verification (`WebShellSidebar.bind-pr.test.tsx`,
   `SessionDetailsTooltip.test.tsx`, `AutofixPrActionButton.test.tsx`).
5. Full repository build, typecheck, lint, format check, and size-ratchet check.

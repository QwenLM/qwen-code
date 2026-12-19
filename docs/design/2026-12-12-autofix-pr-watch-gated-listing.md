# Offer the bundled `/autofix-pr` skill only while a session holds a watch

[English](2026-12-12-autofix-pr-watch-gated-listing.md) | [简体中文](2026-12-12-autofix-pr-watch-gated-listing.zh-CN.md)

Status: implemented. Date: 2026-12-12.

## Problem

Every session advertises the bundled `autofix-pr` skill in the startup
`<available_skills>` listing, whether or not the user ever watches a pull
request. Its rendered entry was 540 characters (a 437-character `description`
plus the `<skill>` wrapper) — 144 tokens as `/context detail` measured it. The
names-only startup tier (#20187) has since landed and cut that row to its name
alone, 11 tokens; this gate removes the entry outright, so the row goes to 0 —
carried in the cached prompt prefix of every request of every session.

The `autofix_pr` **tool** is already on-demand: it is registered only when the
bundled skill activates and stays deferred afterwards. The **skill listing
entry** is the part that still costs context unconditionally.

## Current state

- `SkillManager.isSkillActive()` returns `true` for every skill without a
  `paths:` frontmatter field, so `autofix-pr` is always eligible.
- `collectAvailableSkillEntries()` filters by `skillModelInvocationBlock()`,
  which consults `isSkillActive()`; the startup prelude and the per-turn delta
  both render from those entries.
- Two existing mechanisms hide a skill, and neither fits this one:
  - `disable-model-invocation: true` removes the entry and the `/autofix-pr`
    slash command keeps working, but the model can no longer invoke the skill.
    A scheduled watch round is delivered as the prompt
    `Run /autofix-pr tick <owner>/<repo>#<n> …` and reaches the model as plain
    text: the TUI (`use-llm-stream.ts`), the daemon/ACP session
    (`Session.ts`, `#executeCronPromptInner`) and headless
    (`nonInteractiveCli.ts`) all deliver `job.prompt` without expanding slash
    commands, and `cron_create` requires prompts to be instructions rather than
    slash commands. Hiding the skill from model invocation therefore breaks
    every scheduled round, and would need a new fire-time expansion in each
    delivery path plus a migration of already-persisted task prompts.
  - `paths:` is a hard gate, not a listing hint: an unactivated conditional
    skill is refused by `SkillTool.validateToolParams()`. `/autofix-pr` is not
    triggered by touching a file, and a rehydrated round touches no matching
    file before it needs the skill.
- Watch state is available in core without any filesystem scan:
  `autofix-pr-grants.ts` keeps the watches a session's own `prepare` confirmed,
  and `Config.getCronScheduler().list()` exposes the session's scheduled tasks,
  including durable ones rehydrated after a restart.

## Goals

- An ordinary session carries no `autofix-pr` entry in `<available_skills>`.
- A session that holds a watch keeps the skill offered, so scheduled rounds,
  `/autofix-pr resume`, and the background-fix follow-up that re-invokes the
  skill all work unchanged.
- `/autofix-pr` stays invocable by the user in every session where cron is
  enabled and no shell sandbox is set — the qualification the Risks and
  acceptance criteria below already carry, since `BundledSkillLoader` hides
  the command otherwise.
- No change to the cron delivery paths, to persisted task prompts, or to the
  `autofix_pr` tool's own activation.

## Non-goals

- No new frontmatter field and no general "deferred skill" mechanism.
- No change to `BUNDLED_LISTING_BUDGET`: that ratchet measures the potential
  frontmatter of every model-invocable bundled skill, which is unchanged.
- No change to how a watch is started, scheduled, or stopped.

## Proposed solution

Gate the bundled skill in `SkillManager.isSkillActive()` through the shared
predicate `isBundledAutofixPr(skill)` exported from `autofix-pr-grants.ts`:

```ts
if (isBundledAutofixPr(skill)) {
  return this.hasAutofixPrWatch();
}
```

`hasAutofixPrWatch()` is true when either signal holds:

1. `hasConfirmedWatch(sessionId, config.getTargetDir())` — this session
   confirmed a watch through its own `prepare` **from the directory it is now
   in**, whatever directory the watch worktree is rooted in. Stale entries are
   cleared not only on `cleanup` / `prepare`, but also whenever `status` or a
   helper refusal (`not_prepared`, `watch_stopped`, `watched_elsewhere`) proves
   this session no longer owns the watch, and an `ended` watch is dropped even
   while it still lists as this session's. Scoping the signal to `targetDir`
   means `/cd` to another clone stops offering the skill there, while that
   watch's own scheduled rounds still reach it through signal 2.
2. `config.isCronEnabled()` and a scheduled task whose probe names this session
   **and matches a record the helper wrote**. `autofixPrWatchGate(job.gate)`
   parses `{pr, session, task?}`; the arm requires `session === sessionId` plus
   `hasRecordedWatchTask(...)` (this session's `schedule` record) or
   `watchStateConfirmsTask(...)` (the state file `prepare`/`schedule` write).
   The matcher is anchored to the exact probe command
   `packages/cli/src/commands/autofix-pr/schedule.ts` prints, with a CLI
   contract test pinning producer and matcher together across the shapes the
   producer emits (default, port-bearing host, watch without a task id).
   **The shape is not authorization**: `cron_create` takes the gate from the
   model, so a watch-free session could otherwise hand-write a probe naming
   itself and win the skill and its `allowedTools`. The task id must come from
   the helper's record, or from the state file `prepare`/`schedule` leave
   behind, which is what survives a restart. That file is the weaker of the
   two — it sits in the model-writable workspace, so a session can write it —
   and it therefore decides offering only: the unattended-fix boundary stays
   in the in-memory record. Ownership is read from the gate rather than from
   `job.boundSessionId` because a terminal watch is session-only and carries no
   binding. A durable task bound to this session survives a restart, so a
   rehydrated round still finds the skill.

`/clear` also drops the departing session's **session-only** watch tasks,
through `Config.dropSessionWatchTasks(sessionId)` called from the clear
command. The successor is refused the skill, so the round that would delete a
task whose watch is no longer this session's never runs; left armed, the probe
would keep firing into a session that cannot act on it until the task expired.

The drop is **not** part of `startNewSession()`, which cannot tell a forward
switch from a rollback. `/resume` and `/branch` call it too, but only **past
their commit point** (the UI re-key): a failed switch rolls back before that to
the session that owns the watch, so its tasks survive; a committed one leaves
the conversation for good, and its probe must not keep delivering rounds into
a session this gate refuses — the round that would delete the task can no
longer run there. Sweeping on every rotation instead silently stopped the
watch of the session a failed switch returned to. Durable tasks stay in every
case: `cancelSessionCron` refuses them, and they are project-level — another
session or a restart may still own them, and a daemon watch ends with
`/autofix-pr stop`.

In `SkillTool.validateToolParams()`:

- On the live path, the bundled `autofix-pr` check runs **before** the cached
  `availableSkills` and `commandExists` short-circuits (and only when
  `isSkillEnabled` accepts the skill, which is what reads `skills.disabled`
  under both spellings of its name, so a disabled skill still gets the
  disabled message). Reading `skillModelInvocationBlock(...,
liveOnly = true)` here handles both transitions without needing a
  `SkillManager` event — accepting a newly confirmed watch and refusing a
  recently stopped watch — and prevents the bundled `/autofix-pr` slash command
  registered by `BundledSkillLoader` from bypassing the gate.
- `getModelInvocableCommands()` on the live path also adds enabled
  model-invocable `knownSkills` to its shadow set, matching the pinned-turn
  snapshot path and `skill-utils.ts`, so the gated bundled slash command never
  leaks into error listings.
- On both the pinned-turn snapshot path and the live path, a refused call
  returns a shared helper's message, in this order: a session with
  `tools.executionSandbox` is told the sandbox is the blocker (a sandbox also
  turns cron off, and neither lifts from inside the session, so naming cron
  there would send the model after a setting it cannot change); otherwise a
  cron-disabled session is told cron is the blocker (since `BundledSkillLoader`
  does not register `/autofix-pr` while cron is off); otherwise the message
  names `/autofix-pr <pr>` and `/autofix-pr resume <pr>`.

## Design decisions and rationale

- **Watch state, not a new frontmatter flag.** The condition is a property of
  the session, not of the skill file, and core already holds both signals. A
  flag would add surface for a single consumer.
- **Bundled level only.** A project or personal skill named `autofix-pr` shadows
  the bundled one and must keep its own behavior; `isBundledAutofixPr()` checks
  `skill.level === 'bundled'`.
- **In-memory signals rather than a scan of `.qwen/tmp`.** A watch is rooted at
  the clone's main worktree outside the daemon and at the session's own
  toplevel inside it, so a scan keyed on `getProjectRoot()` would miss a watch
  owned by a terminal session running in a linked worktree. The confirmed-watch
  map records the directory the watch was confirmed from, which is what the
  listing signal compares against the session's current `targetDir`.
- **Ownership from the gate, not from `boundSessionId`.**
  `CronScheduler.list()` exposes every durable task from the shared project
  file across sessions, and a terminal watch is session-only with no binding at
  all. Since `/clear` keeps the Config and its jobs, a binding-based test would
  hand the departed session's task to its successor. The probe always prints
  its owner's `--session`, so comparing that to the current session covers
  durable, session-only and legacy unbound tasks with one rule. Anchoring the
  matcher to the exact `schedule.ts` format also prevents an arbitrary
  scheduled command mentioning `autofix-pr snapshot` from unlocking the skill.
- **`targetDir`-scoped confirmation rather than a relocation hook.** Every
  invalidation path reads the current clone, so a session-wide confirmation
  could never be cleared after `/cd`. Comparing the recorded directory in the
  listing predicate closes that without touching `Config.relocateWorkingDirectory`,
  and leaves the watch's scheduled rounds served by the gate signal.
- **Live read before cached short-circuits in validation.** `availableSkills`
  refreshes only on `SkillManager` events, and neither confirming nor
  forgetting a watch fires one. Evaluating the gate live before `skillExists`
  and `commandExists` ensures both accept and release transitions take effect
  immediately and that the bundled slash command cannot bypass the gate.
- **Both validation paths answer alike, and split the cron-off hint.** A turn
  may run under a pinned skill snapshot or against the live listing; both call
  the same helper, which points at `/autofix-pr` when cron is enabled and names
  cron as the blocker when cron is disabled.
- **Clearing stale confirmed watches on `status` and loss refusals.** If
  another session stops or takes over a watch, `status` or a helper refusal
  (`not_prepared`, `watch_stopped`, `watched_elsewhere`) clears the in-memory
  entry so the listing does not stay stuck open for the rest of the session.
  `pr_closed` intentionally keeps the entry so the round's `cleanup` still runs
  confirmed; `status` skips missing-PR eviction when `unreadable` is non-empty
  to avoid clearing on transient I/O errors.
- **`getCronScheduler()` is only called when cron is enabled**, so the listing
  predicate never constructs a scheduler for a session that has cron off. The
  constructor is side-effect-free and `list()` is a pure read.

## Constraints

- The gate must not make the skill unreachable for a session that holds a
  watch, including after a daemon restart and after `/clear` or `/resume`.
- The slash command path is untouched: `disableModelInvocation` stays unset, so
  in cron-enabled sessions `/autofix-pr` loads the skill and applies its
  `allowedTools` and hooks as before.
- The predicate is synchronous and cheap: one map lookup and at most one
  in-memory list scan, plus — only for a gate that names this session and has
  no in-memory record — one bounded read of that PR's state file. The read
  goes through `openSyncNoFollow` with `O_NONBLOCK`, requires a regular file
  within `WATCH_STATE_MAX_BYTES`, reads exactly the measured length rather
  than to EOF so a concurrent append cannot outrun the cap, and fails closed, so a FIFO or a link the
  fix agent planted in the same `.qwen/tmp` cannot block the session's thread
  or read without a bound. It runs once per listing collection, which is
  memoized for two seconds per manager.

## Risks

- **The state-file arm reads `targetDir`, not the watch root.** The producer
  roots that file at the clone's main worktree, so for a session started in a
  subdirectory or a linked worktree the two differ, and the arm cannot re-offer
  the skill after a rotation wipes the in-memory records. Fail-closed: the user
  re-arms with `/autofix-pr resume <pr>`. `isSkillActive` is synchronous and core
  has no synchronous main-worktree accessor, so closing this is a design change
  tracked in #20339, not a path swap here.

- **Discoverability.** In a session with no watch, asking the model in plain
  words to watch a PR no longer reaches the skill; the refusal names the slash
  command (or the sandbox, or cron). This is the intended trade for the context
  saving and is documented in `docs/users/features/autofix-pr.md`.
- **Sessions where the skill cannot run at all.** `BundledSkillLoader` already
  hides cron-dependent bundled slash commands when cron is disabled and refuses
  skill commands under `tools.executionSandbox`, so model invocations there are
  refused with a message naming the actual blocker rather than advertising the
  skill or pointing at a setting the session cannot change.
- **After `/cd` to another clone** a watch this session _confirmed_ there no
  longer offers the skill, and moving back offers it again. A watch it has
  already scheduled stays reachable: the gate arm is deliberately
  directory-independent, or that watch's own round after `/cd` would be refused
  the skill it needs.
- **`/clear` drops the departing session's session-only watch tasks.** The
  successor is refused the skill, so the round that would delete a task whose
  watch is no longer this session's never runs; left armed, the probe would keep
  firing until the task expired. Durable tasks are project-level and stay.
- **A watch whose task expired and whose state file remains** is not offered on
  resume, so a restored transcript does not re-arm the skill's side effects.
  There is no live watch to serve in that state; `/autofix-pr resume <n>`
  starts one and applies them fresh.
- The debug reason for a declined resume re-arm still reads
  "its `paths:` activation has not fired" for this skill. It is a local debug
  line, and the existing wording is asserted by a test for `paths:` skills;
  left unchanged.

## Validation plan

- `packages/core/src/skills/autofix-pr-listing.test.ts` (new, 23 tests) against
  real `Config` instances in temporary directories:
  - no watch → absent from the listing and `isSkillActive()` false;
  - confirm → present and allowed, then `forgetConfirmedWatch` without a
    `SkillManager` event → absent and refused (covering release-side cache
    bypass);
  - two sessions → in-memory confirmed watch isolated to its session;
  - real durable task rehydration via `addCronTask` + `enableDurable` → offered
    to the bound session, absent in a sibling session sharing the task file;
  - session-only scheduled watch → present, including one whose probe carries
    no task id;
  - restart with a task-less state file and a task-less probe → present, and a
    task id a later `schedule` wrote into that file does not disqualify the
    older probe;
  - unrelated and spoofed gates (`echo autofix-pr snapshot …`, `; echo pwn`) →
    rejected;
  - same-name project skill → ungated and present;
  - live validation with a registered bundled `autofix-pr` slash command
    provider → refused with the hint when no watch, absent from error listing,
    accepted once confirmed;
  - cron disabled (`QWEN_CODE_DISABLE_CRON=1`) → absent from listing and
    refused with the cron-disabled message on both live and pinned-turn paths;
  - pinned-turn snapshot → refused with no watch and accepted with a watch;
  - stale cached listing predating a watch → accepted;
  - `/clear` → `dropSessionWatchTasks` plus the rotation leave the departing
    session's session-only watch task out of `list()` while an unrelated job,
    a durable watch of that same session and a session-only probe naming a
    different session all stay, and the successor is refused;
  - a core rotation and its rollback → the watch task stays armed through
    both legs, and the returned session is offered the skill again through
    its state file;
  - a state path that is no regular file (POSIX only) → a FIFO, a symlink to a
    file elsewhere, and a regular file padded past the read bound are each
    refused without blocking; without the guard the FIFO arm times out rather
    than fails;
  - a skill the user disabled → the disabled message on the live path, with
    and without a confirmed watch, never the watch hint;
  - a watch-shaped probe installed with no `schedule` record and no state file
    → absent and refused; a record for a different task id does not authorize
    it, the matching record does; a state file naming another session, or
    carrying a task id other than the probe's, does not authorize it either;
  - `relocateWorkingDirectory()` to another clone → the confirmed watch stops
    offering the skill there, while a scheduled watch stays reachable through
    its recorded task (the linked-worktree case);
  - `restoreLoadedSkillsFromHistory()` on a real Config → re-arms `autofix_pr`
    with a rehydrated bound durable watch, and does not without one;
  - a shell sandbox with cron off → the sandbox message on both validation
    paths, not the cron one.
- `packages/core/src/tools/autofix-pr.test.ts`: verifies `status` (`thisSession:
false`, an `ended` watch, a bare `status` with no `pr` over an empty list,
  preserved when `unreadable` is non-empty, a `pr`-scoped empty list leaving
  another PR of the same root confirmed) and every watch-loss refusal code
  (`not_prepared`, `watch_stopped`, `watched_elsewhere` forget; `pr_closed` and
  `task_replaced` preserve).
- `packages/cli/src/commands/autofix-pr/schedule.test.ts`: contract test
  feeding real `runSchedule` output to core's `autofixPrWatchGate(...)`, plus a
  table over the shapes the real `scheduledTask` emits — default, port-bearing
  host, watch without a task id. Each shape also writes the state file the
  producer leaves and feeds it to `watchStateConfirmsTask`: the matching
  session and task confirm, a different task id and another session do not.
- `packages/cli/src/ui/commands/clearCommand.test.ts`: `/clear` calls
  `dropSessionWatchTasks` with the departing session id, once, before
  `startNewSession` — the wiring that keeps the drop off the rotation path.
- `packages/cli/src/ui/opentui/session-switch.test.ts`, five legs: a
  committed resume and a committed branch each drop the departing
  session's watch tasks; a resume and a branch whose client initialization
  fails roll back to it and drop nothing; and a resume onto the session
  already current keeps its own tasks, since that is not a transition.
- Mutation witnesses, each run against the test it is meant to protect and
  restored: dropping gate-session ownership, dropping the helper-provenance
  check, dropping the `/clear` job sweep, dropping `targetDir` scoping, dropping
  the sandbox branch, dropping the bare-`status` sweep arm, dropping the `ended`
  clause, shrinking the watch-loss code set, adding `task_replaced` to it,
  tightening the host or task segment of the anchored regex, resolving the live
  gate by level instead of by name, deleting the cron arm of
  `hasAutofixPrWatch()`, dropping the state-file arm's session equality,
  dropping either arm's task equality, dropping either arm's task-less
  relaxation, dropping the `pr` filter of the `status` sweep, mirroring
  `targetDir` scoping onto the recorded-task arm, deleting the
  `knownSkills` shadow spread, reading the state file through a plain blocking
  `openSync`, opening it non-blocking but without `O_NOFOLLOW`, dropping the
  regular-file and size guard, putting the sweep back on every rotation,
  removing the `/clear` call, widening its filter from the named session to
  any watch probe, removing the drop at the resume commit point,
  and letting the live gate answer a disabled skill — each reddens its own
  named test. A rotation that deletes durable
  watch tasks reddens the `/clear` case; removing the loop's `durable` skip
  alone cannot, because `cancelSessionCron` refuses durable jobs itself, so
  that skip is not carried as a separate guard. Likewise the live gate's
  separate `skills.disabled` lookup was redundant with `isSkillEnabled`, which
  reads it under both spellings, so only the latter is carried.
- Related suites green: 13 core test files (651 tests) and 3 CLI test files
  (63 tests); core and CLI full `typecheck` pass.
- TUI evidence, both arms from the same head, the same scratch project, the
  same 110-column terminal and the same theme, driven through
  `integration-tests/terminal-capture`: `/context detail` reports `Skills`
  797 tokens with an `autofix-pr` row of 11 tokens with the gate removed from
  `isSkillActive`, and 786 tokens with that row at 0 with it in place. Both
  arms are on a base that already carries the names-only tier (#20187), which
  is why the row is 11 rather than the 144 measured before it landed.
- Real-environment verification with no mocks: a real `Config`, the real
  `cron_create` tool, the real `runSchedule` producer writing its own state
  file, and real durable hydration in scratch git repositories cover a
  model-authored probe that installs a task yet is still refused, `/clear`
  dropping the session-only watch task while a durable one stays, the
  producer's file offering the skill to its owner only, `/cd` leaving a
  scheduled watch reachable while a confirmed one stops offering, a session
  switch and its rollback keeping the watch task, and a real `mkfifo` /
  symlink / oversize file at the state path being refused in about a
  millisecond instead of blocking.

## Acceptance criteria

- An ordinary session's `<available_skills>` carries no `autofix-pr` entry,
  even when a sibling session in the same project holds a durable watch.
- A watch-holding session's listing carries it, and a scheduled round can
  invoke the skill after a restart.
- In cron-enabled sessions, `/autofix-pr` works in every session.
- A model invocation with no watch is refused on both validation paths — even
  when `BundledSkillLoader` registered the `/autofix-pr` command, after a prior
  watch stopped, when the model hand-wrote a well-shaped probe it never
  scheduled, and after `/cd` to another clone (for a watch confirmed there) —
  with the slash-command hint, or the message naming the sandbox or cron when
  that is the blocker.
- After `/clear`, the departing session's session-only watch task is gone from
  `getCronScheduler().list()`, while unrelated and durable tasks stay. A
  committed `/resume` or `/branch` drops it too; a switch that fails and rolls
  back keeps it, so returning to a session restores its watch.
- All targeted core/CLI unit tests, mutation witnesses, typecheck, lint, and
  local real-environment checks pass.

## Open questions

- Whether other rarely used bundled skills should get the same treatment, and
  whether that deserves a general mechanism rather than a per-skill condition.
  Out of scope here.

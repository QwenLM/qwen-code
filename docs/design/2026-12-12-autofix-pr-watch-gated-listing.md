# Offer the bundled `/autofix-pr` skill only while a session holds a watch

[English](2026-12-12-autofix-pr-watch-gated-listing.md) | [简体中文](2026-12-12-autofix-pr-watch-gated-listing.zh-CN.md)

Status: implemented. Date: 2026-12-12.

## Problem

Every session advertises the bundled `autofix-pr` skill in the startup
`<available_skills>` listing, whether or not the user ever watches a pull
request. Its rendered entry is 540 characters (a 437-character `description`
plus the `<skill>` wrapper) — 144 tokens as `/context detail` measures it —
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
- `/autofix-pr` stays invocable by the user in every session.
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

1. `hasConfirmedWatch(sessionId)` — this session confirmed a watch through its
   own `prepare`, whatever directory the watch is rooted in. Stale entries are
   cleared not only on `cleanup` / `prepare`, but also whenever `status` or a
   helper refusal (`not_prepared`, `watch_stopped`, `watched_elsewhere`) proves
   this session no longer owns the watch.
2. `config.isCronEnabled()` and a scheduled task belonging to this session
   (`job.boundSessionId === undefined || job.boundSessionId === sessionId`)
   whose `gate` matches `isAutofixPrWatchGate(job.gate)` — anchored to the
   exact probe command `packages/cli/src/commands/autofix-pr/schedule.ts`
   prints, with a CLI contract test pinning producer and matcher together.
   Filtering `boundSessionId` prevents another session's durable task in the
   shared project task file from unlocking the skill in unrelated sessions;
   a durable task bound to this session survives a restart, so a rehydrated
   round still finds the skill even though no in-memory watch exists.

In `SkillTool.validateToolParams()`:

- On the live path, the bundled `autofix-pr` check runs **before** the cached
  `availableSkills` and `commandExists` short-circuits (and only when the skill
  is not disabled by user config). Reading `skillModelInvocationBlock(...,
liveOnly = true)` here handles both transitions without needing a
  `SkillManager` event — accepting a newly confirmed watch and refusing a
  recently stopped watch — and prevents the bundled `/autofix-pr` slash command
  registered by `BundledSkillLoader` from bypassing the gate.
- `getModelInvocableCommands()` on the live path also adds enabled
  model-invocable `knownSkills` to its shadow set, matching the pinned-turn
  snapshot path and `skill-utils.ts`, so the gated bundled slash command never
  leaks into error listings.
- On both the pinned-turn snapshot path and the live path, a refused call
  returns a shared helper's message: naming `/autofix-pr <pr>` and
  `/autofix-pr resume <pr>` when cron is enabled, or stating that cron is
  disabled when `!config.isCronEnabled()` (since `BundledSkillLoader` does not
  register `/autofix-pr` while cron is off).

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
  map is keyed by session and is root-independent.
- **Session-scoped durable task filtering and anchored gate matching.**
  `CronScheduler.list()` exposes every durable task from the shared project
  file across sessions, so matching `boundSessionId` is required to keep
  sibling sessions clean. Anchoring `isAutofixPrWatchGate()` to the exact
  `schedule.ts` format prevents an arbitrary scheduled command mentioning
  `autofix-pr snapshot` from unlocking the skill.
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
- The predicate is synchronous and cheap: one map lookup, and at most one
  in-memory list scan. It runs once per listing collection, which is memoized
  for two seconds per manager.

## Risks

- **Discoverability.** In a session with no watch, asking the model in plain
  words to watch a PR no longer reaches the skill; the refusal names the slash
  command (or cron when cron is disabled). This is the intended trade for the
  context saving and is documented in `docs/users/features/autofix-pr.md`.
- **Cron-disabled sessions.** Because `BundledSkillLoader` already hides
  cron-dependent bundled slash commands when cron is disabled, one-shot model
  invocations in cron-disabled sessions are refused with a message naming cron
  rather than advertising the skill unconditionally.
- **A watch whose task expired and whose state file remains** is not offered on
  resume, so a restored transcript does not re-arm the skill's side effects.
  There is no live watch to serve in that state; `/autofix-pr resume <n>`
  starts one and applies them fresh.
- The debug reason for a declined resume re-arm still reads
  "its `paths:` activation has not fired" for this skill. It is a local debug
  line, and the existing wording is asserted by a test for `paths:` skills;
  left unchanged.

## Validation plan

- `packages/core/src/skills/autofix-pr-listing.test.ts` (new, 12 tests) against
  real `Config` instances in temporary directories:
  - no watch → absent from the listing and `isSkillActive()` false;
  - confirm → present and allowed, then `forgetConfirmedWatch` without a
    `SkillManager` event → absent and refused (covering release-side cache
    bypass);
  - two sessions → in-memory confirmed watch isolated to its session;
  - real durable task rehydration via `addCronTask` + `enableDurable` → offered
    to the bound session, absent in a sibling session sharing the task file;
  - session-only scheduled watch → present;
  - unrelated and spoofed gates (`echo autofix-pr snapshot …`, `; echo pwn`) →
    rejected;
  - same-name project skill → ungated and present;
  - live validation with a registered bundled `autofix-pr` slash command
    provider → refused with the hint when no watch, absent from error listing,
    accepted once confirmed;
  - cron disabled (`QWEN_CODE_DISABLE_CRON=1`) → absent from listing and
    refused with the cron-disabled message on both live and pinned-turn paths;
  - pinned-turn snapshot → refused with no watch and accepted with a watch;
  - stale cached listing predating a watch → accepted.
- `packages/core/src/tools/autofix-pr.test.ts`: verifies `status` (`thisSession:
false`, empty list with no `unreadable`, preserved when `unreadable` is
  non-empty) and helper refusals (`watched_elsewhere` forgets, `pr_closed`
  preserves).
- `packages/cli/src/commands/autofix-pr/schedule.test.ts`: contract test
  feeding real `runSchedule` output to core's `isAutofixPrWatchGate()`.
- Related suites green: 10 core test files (656 tests) and 2 CLI test files
  (49 tests); `npm run typecheck --workspace=@qwen-code/qwen-code-core` passes.
- TUI evidence, both arms from the same scratch project, the same 110-column
  terminal and the same theme, driven through
  `integration-tests/terminal-capture`: `/context detail` reports `Skills`
  2.0k tokens with an `autofix-pr` row of 144 tokens on the base tree, and
  1.9k tokens with that row at 0 on this branch.
- Real-environment verification against local CLI/daemon processes in an
  isolated `HOME` and scratch git repository covering no-watch listing, live
  `commandExists` refusal, watch start/confirm, durable rehydration across
  sessions, and stop/release.

## Acceptance criteria

- An ordinary session's `<available_skills>` carries no `autofix-pr` entry,
  even when a sibling session in the same project holds a durable watch.
- A watch-holding session's listing carries it, and a scheduled round can
  invoke the skill after a restart.
- In cron-enabled sessions, `/autofix-pr` works in every session.
- A model invocation with no watch is refused on both validation paths — even
  when `BundledSkillLoader` registered the `/autofix-pr` command and even after
  a prior watch stopped — with the slash-command hint (or the cron-disabled
  message when cron is off).
- All targeted core/CLI unit tests, mutation witnesses, typecheck, lint, and
  local real-environment checks pass.

## Open questions

- Whether other rarely used bundled skills should get the same treatment, and
  whether that deserves a general mechanism rather than a per-skill condition.
  Out of scope here.

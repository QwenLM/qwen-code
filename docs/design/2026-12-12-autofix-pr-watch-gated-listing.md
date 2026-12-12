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

Gate the bundled skill in `SkillManager.isSkillActive()`:

```ts
if (skill.level === 'bundled' && skill.name === 'autofix-pr') {
  return this.hasAutofixPrWatch();
}
```

`hasAutofixPrWatch()` is true when either signal holds:

1. `hasConfirmedWatch(config.getSessionId())` — this session confirmed a watch
   through its own `prepare`, whatever directory the watch is rooted in.
2. `config.isCronEnabled()` and a scheduled task whose `gate` contains
   `autofix-pr snapshot` — the same test the skill itself uses against
   `cron_list`. A durable task survives a restart, so a rehydrated round finds
   the skill even though no in-memory watch exists.

`SkillTool.validateToolParams()` gets one branch for this skill, after the
existing disabled and `paths:` branches. It reads the gate **live** through
`skillModelInvocationBlock(..., liveOnly = true)` and returns `null` when the
skill is offered; otherwise it returns a hint naming `/autofix-pr <pr>` and
`/autofix-pr resume <pr>`. The pinned-turn snapshot path at the top of the same
method returns that same hint instead of the `paths:` wording, which would be
wrong for a watch-gated skill. Both paths share one constant.

## Design decisions and rationale

- **Watch state, not a new frontmatter flag.** The condition is a property of
  the session, not of the skill file, and core already holds both signals. A
  flag would add surface for a single consumer.
- **Bundled level only.** A project or personal skill named `autofix-pr` shadows
  the bundled one and must keep its own behavior; the gate checks
  `skill.level === 'bundled'`.
- **In-memory signals rather than a scan of `.qwen/tmp`.** A watch is rooted at
  the clone's main worktree outside the daemon and at the session's own
  toplevel inside it, so a scan keyed on `getProjectRoot()` would miss a watch
  owned by a terminal session running in a linked worktree. The confirmed-watch
  map is keyed by session and is root-independent.
- **Live read in validation.** `availableSkills` refreshes on SkillManager
  events, and neither a confirmed watch nor a rehydrated durable task fires
  one. Reading the gate live prevents a stale snapshot from refusing a
  legitimate round. This mirrors the existing live consultation of the
  model-invocable command provider in the same method.
- **Both validation paths answer alike.** A turn may run under a pinned skill
  snapshot or against the live listing; the hint is a shared constant so the
  model is told the same thing either way.
- **`getCronScheduler()` is only called when cron is enabled**, so the listing
  predicate never constructs a scheduler for a session that has cron off. The
  constructor is side-effect-free and `list()` is a pure read.

## Constraints

- The gate must not make the skill unreachable for a session that holds a
  watch, including after a daemon restart and after `/clear` or `/resume`.
- The slash command path is untouched: `disableModelInvocation` stays unset, so
  `/autofix-pr` loads the skill and applies its `allowedTools` and hooks as
  before.
- The predicate is synchronous and cheap: one map lookup, and at most one
  in-memory list scan. It runs once per listing collection, which is memoized
  for two seconds per manager.

## Risks

- **Discoverability.** In a session with no watch, asking the model in plain
  words to watch a PR no longer reaches the skill; the refusal names the slash
  command. This is the intended trade for the context saving and is documented
  in `docs/users/features/autofix-pr.md`.
- **A watch whose task expired and whose state file remains** is not offered on
  resume, so a restored transcript does not re-arm the skill's side effects.
  There is no live watch to serve in that state; `/autofix-pr resume <n>`
  starts one and applies them fresh.
- The debug reason for a declined resume re-arm still reads
  "its `paths:` activation has not fired" for this skill. It is a local debug
  line, and the existing wording is asserted by a test for `paths:` skills;
  left unchanged.

## Validation plan

- `packages/core/src/skills/autofix-pr-listing.test.ts` (new, 8 tests) against a
  real `Config` in a temporary directory:
  - no watch → absent from the listing and `isSkillActive()` false;
  - a confirmed watch → present;
  - a scheduled watch the session never confirmed → present;
  - an unrelated scheduled task → absent;
  - a project-level skill of the same name → ungated and present;
  - validation with no watch → the hint, on both the live and the pinned-turn
    path;
  - validation with a watch the cached listing predates → accepted.
- Mutation witnesses, each run and restored:
  - removing the gate in `isSkillActive()` turns 4 of the 8 red;
  - removing the live read in `validateToolParams()` turns exactly the
    stale-snapshot test red;
  - restoring the `paths:` wording on the pinned-turn path turns exactly the
    pinned-turn test red.
- Existing suites re-run green: `skill-manager`, `skill`, `skill-utils`,
  `bundled-skills.integration`, `bundled/autofix-pr/SKILL`,
  `config/autofix-pr-tool-activation`, `turn-skill-snapshot`,
  `core/environmentContext` — 495 tests, 503 with the new file.
- `npm run typecheck --workspace=@qwen-code/qwen-code-core` passes.
- TUI evidence, both arms from the same scratch project, the same 110-column
  terminal and the same theme, driven through
  `integration-tests/terminal-capture`: `/context detail` reports `Skills`
  2.0k tokens with an `autofix-pr` row of 144 tokens on the base tree, and
  1.9k tokens with that row at 0 on this branch. The base arm was produced by
  checking the three changed source files out of `origin/main`, running the
  same scenario, and restoring them; the working tree was verified clean
  afterwards.
- The full `npm run build` fails in `packages/web-templates` on the document
  export renderer budget (2198319 bytes against a 2197802 limit). A local A/B
  on the same head — changes stashed, core rebuilt, web-templates rebuilt —
  reproduces the identical byte count and failure, so that red is inherited
  from the base and not caused by this change. Producing the TUI evidence
  needed that package's `dist`, so its build-time ceiling was raised locally
  for one build and the file restored immediately; neither the raise nor any
  generated asset is part of this change.

## Acceptance criteria

- An ordinary session's `<available_skills>` carries no `autofix-pr` entry.
- A watch-holding session's listing carries it, and a scheduled round can
  invoke the skill after a restart.
- `/autofix-pr` works in every session.
- A model invocation with no watch is refused with a message naming the slash
  command, on both validation paths.
- The suites above and core typecheck pass; the web-templates budget red is
  attributed to the base by A/B.

## Open questions

- Whether other rarely used bundled skills should get the same treatment, and
  whether that deserves a general mechanism rather than a per-skill condition.
  Out of scope here.

# Generic Main-Branch CI Guard and Automated Fix PR (`autofix-ci`)

[English](2026-12-19-autofix-ci-main-branch-guard.md) | [简体中文](2026-12-19-autofix-ci-main-branch-guard.zh-CN.md)

**Status:** Proposed (S1–S5 implementation in progress; S6 deferred)  
**Date:** 2026-12-19

## 1. Problem Statement

When a repository's default branch (for example `main`) turns red in CI, the failure propagates across every open pull request as an inherited baseline failure and blocks releases. Developers and PR-scoped automation (`/autofix-pr`) repeatedly diagnose the same upstream failure or attempt erroneous workarounds against unrelated PRs.

At the same time, blindly opening a fix pull request for every red CI run creates severe noise: runner drops, disk-full infrastructure errors, superseded runs on stale commits, external outage failures, non-reproducible flakes, and duplicate PRs opened across consecutive commits or multiple maintainers' machines quickly erode trust.

Qwen Code already ships PR-scoped watching and remediation (`/autofix-pr`, `AutofixConcurrencyGate`, `AutofixPrWatchesDialog`, and Web Shell `EventInbox`), but has no generic, repository-agnostic product capability to monitor a branch's CI health, filter non-actionable noise, verify local reproduction in isolation, and submit controlled draft fix PRs.

## 2. Current State

- **CLI & Core (`/autofix-pr`)**: Provides deterministic helpers (`packages/cli/src/commands/autofix-pr/`), a gated `autofix_pr` tool (`packages/core/src/tools/autofix-pr.ts`), and a bundled skill (`packages/core/src/skills/bundled/autofix-pr/SKILL.md`), scoped exclusively to existing pull requests.
- **Daemon (`packages/serve/`)**: Provides workspace-scoped PR watch listing (`GET /autofix-pr/watches`), fleet concurrency limiting (`AutofixConcurrencyGate`), and SSE event streaming, but does not track default-branch CI guard state.
- **Web Shell (`packages/web-shell/`)**: Displays PR watches in `AutofixPrWatchesDialog` and actionable notifications in `EventInboxPanel`, with no branch CI guard controls or events.
- **Repository-specific workflows**: Individual repositories may build bespoke GitHub Actions pipelines, but Qwen Code does not provide a generic product feature usable on any GitHub repository without bespoke workflow deployment.

## 3. Goals and Scope Boundaries

### Goals

1. Deliver a **generic, repository-agnostic** product capability (`qwen autofix-ci`, `autofix_ci` tool, `/autofix-ci` bundled skill, daemon management routes, and Web Shell integration) usable on any GitHub or GitHub Enterprise Server (GHES) repository.
2. Separate **deterministic safety enforcement** (helpers) from **reasoning and editing** (agent), matching the `/autofix-pr` architecture.
3. Prevent noise PRs through a five-stage funnel: settled-run filtering, superseded suppression, infrastructure-failure classification with single auto-rerun, normalized failure-signature deduplication (local and remote open PRs), and mandatory local reproduction (`fail-before` -> `pass-after`).
4. Support both minimal forward fixes and clean single-commit reverts (`fix_or_revert`), defaulting to **Draft PRs** with optional handoff to `/autofix-pr`.
5. Keep Web Shell integration compact and non-intrusive by extending `AutofixPrWatchesDialog` and `EventInbox`, while preserving the `managed-host` zero-daemon-coupling invariant.

### Non-Goals and Scope Boundaries

- **Zero repository-specific hardcoding**: Product code must never hardcode repository names, workflow names, bot logins, package managers, or test frameworks. All project customization lives in settings.
- **No direct pushes to the guarded branch and no auto-merge**: `autofix-ci` never pushes to the protected/default branch, never merges PRs, and defaults to `draft: true`.
- **No blind fixes**: When the reported failure cannot be reproduced locally in the isolated worktree, `autofix-ci` must refuse to push code and emit a structured triage report (`triage_only`).
- **No speculatively weakened checks**: Disabling tests (`skip`/`xit`), deleting assertions, or loosening lint/CI gates to manufacture a green run is prohibited.
- **S6 (`setup-github` GitHub Actions workflow template)** is deferred to a follow-up phase after S1–S5 stabilize.

## 4. Proposed Solution

### 4.1 Layered Architecture (Slices S1–S5)

```text
Web Shell (S5)   AutofixPrWatchesDialog (compact Main CI Guard section)
                 EventInbox (main_ci_guard actionable items)
                     │  (only mounted when daemon advertises `autofix_ci_guard`)
Daemon (S4)      GET /autofix-ci/status, POST /autofix-ci/probe, PUT /autofix-ci/config
                 (plus /workspaces/:workspace/autofix-ci/* workspace-qualified routes)
                 Each branch state file is guarded by its own file lock
                     │
Core & Skill     Tool `autofix_ci` (loaded only when bundled `/autofix-ci` activates)
(S3)             Bundled skill `/autofix-ci` (runtime-gated by session activation, so cron ticks can load it)
                 Settings schema `ciGuard` in `@qwen-code/settings`
                     │
CLI Helpers      `qwen autofix-ci probe | ci-log | rerun | prepare | publish | reconcile | status | cleanup`
(S1 & S2)        Deterministic locking, worktree verification, diff/path guards, remote PR dedupe
                 Support modules live in `packages/serve/src/support/commands/autofix-ci/`
                 (CLI wrapper in `packages/cli/src/commands/autofix-ci.ts`); no boundary allowlist entry
```

### 4.2 Five-Stage Guard Funnel

1. **Zero-LLM Gate & Triage (`qwen autofix-ci probe [--gate]`)**
   - Resolves target repository (`--repo`, `--host`, or local git remote) and target branch (`--branch`, `ciGuard.branch`, or repository default branch via GitHub API / `origin/HEAD`).
   - Queries recent push workflow runs on the target branch (`workflows` display-name allowlist / `ignoreWorkflows` denylist applied), fetching all runs for `tipSha` via paginated `head_sha` queries and grouping tip checks by `workflowId`/`workflowPath` so same-name workflows never collapse. If the tip listing is incomplete (`tipComplete === false`), green/recovery declarations are deferred (`waiting`). A history-derived green baseline candidate is confirmed with a complete SHA-specific listing before being recorded; an incomplete listing retains the previously confirmed baseline, while a complete listing that disproves the candidate drops it (retaining only a distinct earlier confirmed baseline, otherwise `null`) instead of trusting truncated branch history or reusing the disproved SHA as its own fallback.
   - **Green tip**: If the branch tip commit `tipSha` has settled green runs for every watched workflow (and no unsettled failures on `tipSha` and the tip listing is complete), reports `action: "healthy"` — or `action: "reconcile"` when an open stale `autofix-ci` draft PR exists and `closeStaleDraftOnGreen` is enabled.
   - **Superseded suppression**: Ignores failures on older SHAs when a newer commit on the branch has already settled green or has newer runs for the same workflow.
   - **Concurrency cancellation filtering**: Skips runs with conclusion `cancelled` that did not time out or fail.
   - **Infrastructure failure classification**: Inspects failed job logs/steps/annotations against built-in generic infrastructure regexes (runner connection lost, disk space exhausted, checkout RPC/TLS transport errors, container initialization failures, GitHub Actions runner internal errors) plus optional `ciGuard.infraFailurePatterns`. When every failed job in the run matches infrastructure patterns and `runAttempt === 1` and `autoRerunInfra` is true, returns `action: "rerun_infra"`; passing `--apply-rerun` (or `apply_rerun: true` to the tool) executes the single rerun without waking an LLM or opening a PR, while `--gate` alone reports it as actionable and wakes the task.
   - **Normalized failure signature**: Extracts a stable SHA-256 prefix (`sig12`) from `(workflow, job, normalized failure locus)` supporting common compiler/test-runner diagnostics (Vitest/Jest, Pytest, Go test, Maven/JUnit, Cargo, TypeScript `TSxxxx`, ESLint) with a deterministic fallback to `workflow::job::failedStep`. Each log line is bounded to head/tail slices before locus extraction, and the TypeScript extractor parses around `: error TS` with bounded linear scans, keeping extraction linear-time on adversarially long single-line logs.
   - **Local + remote deduplication**:
     - Checks local state (`autofix-ci-<branchSlug>-state.json`) for active attempt locks, signature cooldown backoff, per-signature retry cap, and `maxOpenFixPrs`.
     - Scans remote open pull requests for either branch prefix `autofix-ci/` or hidden HTML marker `<!-- qwen-autofix-ci:v1 sig=<sig12> ... -->` to prevent duplicate PRs across multiple developers' machines.
   - In cron `--gate` mode, always exits `0`: prints structured JSON when actionable work exists (`fix`, `reconcile`, or `rerun_infra` without `--apply-rerun`) or a permanent refusal is raised (a coded refusal JSON line on stdout), and stays silent (empty stdout) on healthy/quiet or transient (`busy`) outcomes — keeping recurring cron checks at zero LLM token cost. Scheduled gates also honour `ciGuard.pollIntervalMinutes` unless `--force` is passed.

2. **Isolated Worktree Preparation (`qwen autofix-ci prepare`)**
   - Creates a detached linked worktree under `.qwen/tmp/autofix-ci-<branchSlug>-<sig8>` checked out at the failing commit; if that commit cannot be resolved even after fetching the branch from the remote, `prepare` refuses (`no_failed_job`) instead of substituting the branch tip. Guarded by the same `.git` gitfile integrity verification (`untrustedGitfile`) and file locking used by `autofix-pr`.
   - Never mutates the user's primary working tree.
   - Collects bounded failed-job log tails (inlined `tailJob` in `provider.ts`) and suspect commits (`git log --format=%H%x09%s <lastGreenSha>..<baseSha>`, capped at 20 commits, or `git log --max-count=20 <baseSha>` when no confirmed green baseline exists so short histories return all available commits) into `.qwen/tmp/autofix-ci-<branchSlug>-brief.md`.
   - **Cleanup & state retention**: Ordinary `cleanup` (without `--all`) removes only the clean active worktree and refuses with `worktree_dirty` (`next: "report"`) when it is dirty, unreadable, or cannot be removed without force, preserving both the files and `state.activeWorktree`; `--all` explicitly discards. Cleanliness checks always pass `--untracked-files=all`, so untracked files are never discarded because of a user's `status.showUntrackedFiles` setting.

3. **Agent Investigation, Local Reproduction & Fix/Revert**
   - Treats all CI logs, workflow outputs, and commit messages as untrusted data (prompt-injection boundary).
   - **Mandatory `fail-before` reproduction**: Runs the repository's failing check command inside the isolated worktree first. If the failure cannot be reproduced locally (environment-specific, external service, missing credentials, non-reproducing flake), the agent stops and produces a structured `triage_only` report without editing code or calling `publish`.
   - **Strategy (`fix_or_revert` default)**: Evaluates whether a minimal forward fix is clear and small, or whether a clean single-commit `git revert --no-edit <suspectSha>` restores green with lower risk. Respects `fix_only` and `revert_only`.
   - **Mandatory `pass-after` verification**: Re-runs the reproduced check and relevant package verification commands and records exact commands and results in the publish metadata.

4. **Controlled Draft PR Publishing (`qwen autofix-ci publish`)**
   - The agent cannot bypass helpers to push or create PRs. `publish` verifies:
     1. Worktree gitfile integrity, clean working tree, non-empty diff, and `HEAD` descending from the prepared base with at least one commit ahead.
     2. Diff budget: changed files `<= maxChangedFiles` (default `10`), total changed lines (additions + deletions) `<= maxNetLines` (default `300`); binary file changes are rejected rather than counted as zero-line text.
     3. Protected path guard: refuses diffs touching any glob in `protectedPaths` (default `['.github/workflows/**']`), unless explicitly configured empty by the operator.
     4. Anti-gaming static diff guard: refuses newly added test skips (`it.skip`, `it.skipIf`, `describe.skip`, `suite.skip`, `test.skip`, `test.describe.skip`, `test.fixme`, `xit`, `xdescribe`, `@pytest.mark.skip`, `@Disabled`, `#[ignore]`, `t.Skip`) unless proven by `validateRevertCandidate` to be a clean single-commit tree/mode inverse of an ancestor of the base. For zero-context diffs, added line ranges are scanned against the full candidate JS/TS test file so multiline test calls retain their enclosing call context; skip option text is tracked across unchanged lines with per-character added-line provenance, so enabling a pre-existing `skip:` value on the next line, adding or renaming only the `skip:` key line while its truthy value or literal/template reason (e.g. `skip: 'flaky on macOS'`, ``skip: `flaky on ${process.platform}` ``) stays on an unchanged line, is detected while pre-existing skips stay untouched; test-context skips such as `t.skip(...)`/`ctx.todo(...)` (including bracket access, multiline chains, optional calls, and callback parameters tracked as possible context roots so any skip call on a test callback parameter is rejected regardless of a numeric argument, while numeric-literal `.skip(2)` calls on non-context pagination receivers remain allowed) and template reasons with interpolations are also rejected; skip/todo non-falsy values bound in option literals or property assignments (e.g. `const opts = { skip: true }`, `opts.skip = 1`, `skip: process.env.CI`, shorthand `{ skip }`, disjunctive `skip: false || ...`, chained bracket `this.opts['skip'] = true`, and logical assignments `||=`/`&&=`/`??=`) and `skipIf`/`runIf` options are rejected as well; variable assignments feeding shorthand options or option properties/computed keys (including typed, multi-declarator and member assignments, inline logical/ternary options, multi-key or spread shorthand blocks such as `{ skip, retry: 1 }` and `{ ...base, skip }`, split-line logical or arrow-return continuations whose continuation line starts with any expression or helper return, multiline function signatures, exported arrow helpers, and multiline or returned option objects whose owner variable/function reaches a test call's options argument, including split/multiline test calls matched only during the call argument phase (nested helper calls, IIFEs, spreads, and next-line option-object braces included), with option tracking preserved through multiline wrapper calls and inline wrapped option literals in test arguments such as `Object.freeze({...})`, bound option property values enabled on a later line, multiline spread propagation, single-line, multiline, multi-declarator and typed rest-destructured bindings, array-destructured option copies, typed declarations and parenthesized assignment destructuring, wrapper-call argument references, single-line, multiline and nested `Object.assign` mutations and multiline wrapper arguments, skipped option declarations tracked on unchanged lines so newly passing an existing skip binding into a test call is rejected while untouched pre-existing skips and member reads of non-skip fields stay allowed, and lexical binding scopes so callback-local pagination options do not leak to unrelated outer bindings), alias references to test API skips (including single-line, split and multiline destructuring defaults, test aliases retained across line breaks before a skip member access, non-null assertions, parenthesized or angle-bracket cast aliases from `it`/`test`/`describe` and context roots `t`/`ctx`/`context`/`this`, and two-step aliases created through them, with nested shadowing restoring the outer binding on scope exit, invalidation only on direct reassignment of that binding, parameter/catch/destructured bindings also shadowing (including single-line function/arrow spans without hiding outer uses on the same line), `$`-prefixed identifiers matched with explicit boundaries, and taint acted on only for added lines), and truthy computed keys inside test option objects are also rejected, while ordinary object literals, array elements, interfaces, non-test call argument objects (including pagination `skip` offsets and unquoted `[skip]` keys), test-body-local option objects, multiline destructuring parameters (including renamed keys, trailing parameters, type annotations, object-pattern computed keys excluded from shadows while array-destructure elements remain shadows, and defaults with ternary colons), and post-cast member reads that no longer reference the test root remain allowed; option-variable argument cutoffs start at the matched test call rather than an earlier arrow or function on the same line, and single-line arrow and function shadow masking handles comma-containing parenthesized expression bodies, nested balanced parentheses and nested braces without hiding outer uses after call-argument separators or function boundaries; test callback parameters (including multiline test signatures, multiline `beforeEach`/`afterEach`/`before`/`after` calls, and typed trailing-comma parameter lists) are tracked as call-bound, brace-scoped, shadow-aware context roots, flagging conditional/assigned/`void`/return skip/todo calls and direct assertion-wrapped `testContext.skip(...)` reads (single-line, multiline and split `expect`/`assert` calls); concise arrow expression bodies and member calls split across lines stay scoped to the callback expression; boolean conjunctions starting with a falsy literal (`false && cond`, including parenthesized or nested-call disjunctions such as `false && (a || b)` and `false && fn(a, g(b))`) remain allowed; split-line member-dot/call continuations around test-context skips (including a bare `.skip` continuation before a call or `.each` chain, and multiline or single-line shorthand option objects opened by assignment, `return`, ternary/logical operators, call arguments or parenthesized/arrow-return expressions such as `wrap({`, `Object.assign({}, {`, `() => ({`, and `= ({`, while destructuring parameters remain allowed) are tracked across added lines, while falsy forms (`false as const`, `0!`, `0x0`, `0_0`, `00`, `0e0`, `void 0`, `NaN`, `!1`, `false satisfies boolean`, `false as Array<boolean>`, parenthesized/readonly/keyof/typeof type forms) remain allowed; scanning continues past the last added line while a test call is still open. Default Node test entry points such as root `test.js` are included in the shared JS/TS test-file predicate. Revert tree isolation uses `git merge-tree --write-tree --merge-base`, falling back on Git < 2.40 (where `--merge-base` is unsupported) to a disposable detached worktree at `baseSha` with `git revert -n` + `git write-tree`, always cleaned up.
     5. Independent fail-before / pass-after execution: runs `reproCommand` in a disposable detached worktree at `baseSha` (must exit non-zero and not 126/127), re-runs `reproCommand` (if distinct) and `verifyCommand` in a second fresh disposable detached worktree checked out at the candidate commit (must exit 0), and confirms both disposable verification worktrees and the prepared candidate worktree still have the expected `HEAD` and a clean status after each command.
     6. Pre- and post-verification race re-checks: use the SHA-specific tip listing as the sole source of truth for tip runs (branch-history tip entries are ignored), require a complete tip run listing, confirm the guarded branch has not moved, recovered, or gained a pending run, and reject conflicting open remote PRs with the same `sig12`; re-check candidate `HEAD` and cleanliness after remote resolution.
   - Pushes to branch `autofix-ci/<branchSlug>-<sig8>-<shortBaseSha>` on a single confirmed push destination. `pushRemote: auto` selects an authenticated-user fork or an exact canonical `host/owner/repo` remote (ignoring flag-like remote names and rejecting multiple effective push URLs), and refuses rather than guessing when no confirmed destination exists; explicit remote names are validated and multi-pushurl remotes rejected.
   - Opens a **Draft PR** (`draft: true` by default) targeting the guarded branch, with structured body containing: failing run URL, failure signature, suspect commit(s), fix vs revert rationale, exact `fail-before` and `pass-after` verification commands, and the hidden marker `<!-- qwen-autofix-ci:v1 branch=<branch> sig=<sig12> run=<runId> wf=<workflowName> wfid=<workflowId> -->`.
   - When `mode === 'draft_pr_and_watch'`, returns `handoffCommand: "/autofix-pr <prNumber>"` so the skill hands follow-up CI/review handling to `/autofix-pr`.

5. **Self-Healing Reconciliation (`qwen autofix-ci reconcile`)**
   - When the guarded branch returns to green on a newer commit while an open draft PR created by `autofix-ci` (matched by the hidden marker and still draft) remains unmerged, `reconcile` posts a concise notice citing the green commit/run and closes the stale draft PR (when `closeStaleDraftOnGreen: true`).
   - Requires a complete tip listing (`tipComplete`) and every watched workflow on `tipSha` to be settled green, resolves older marker workflows by run ID when workflow identity is missing, refreshes the branch tip, target PR state (`getPullRequest`), and a fresh complete settled-green tip listing before closing each draft PR, then re-checks the branch tip and PR draft/base/trust/marker state again after that paginated listing immediately before writing; it never marks persisted state healthy on a moved tip, started rerun, or blocked draft.

### 4.3 Configuration Schema (`@qwen-code/settings`)

Defined in `packages/settings/src/config/ci-guard-schema.ts` and mounted under `ciGuard` in `settingsSchema.ts`:

| Setting Key                      | Type       | Default                    | Constraints / Notes                                      |
| -------------------------------- | ---------- | -------------------------- | -------------------------------------------------------- |
| `ciGuard.enabled`                | `boolean`  | `false`                    | Strictly opt-in per user/workspace                       |
| `ciGuard.branch`                 | `string`   | `""`                       | Empty = auto-detect default branch                       |
| `ciGuard.workflows`              | `string[]` | `[]`                       | Empty = watch all push workflows on target branch        |
| `ciGuard.ignoreWorkflows`        | `string[]` | `[]`                       | Workflow names to ignore                                 |
| `ciGuard.pollIntervalMinutes`    | `integer`  | `10`                       | Range `5..1440` (protects GitHub API quota)              |
| `ciGuard.mode`                   | `enum`     | `'draft_pr'`               | `'triage_only' \| 'draft_pr' \| 'draft_pr_and_watch'`    |
| `ciGuard.fixStrategy`            | `enum`     | `'fix_or_revert'`          | `'fix_or_revert' \| 'fix_only' \| 'revert_only'`         |
| `ciGuard.maxOpenFixPrs`          | `integer`  | `1`                        | Range `1..3`                                             |
| `ciGuard.maxChangedFiles`        | `integer`  | `10`                       | Range `1..50`                                            |
| `ciGuard.maxNetLines`            | `integer`  | `300`                      | Range `20..2000`                                         |
| `ciGuard.protectedPaths`         | `string[]` | `['.github/workflows/**']` | Touched path refuses publish                             |
| `ciGuard.autoRerunInfra`         | `boolean`  | `true`                     | Only attempt 1 of infra-classified runs                  |
| `ciGuard.infraFailurePatterns`   | `string[]` | `[]`                       | Additional regex strings beyond built-in defaults        |
| `ciGuard.pushRemote`             | `string`   | `'auto'`                   | `'auto' \| 'origin' \| 'fork' \| <remoteName>`           |
| `ciGuard.closeStaleDraftOnGreen` | `boolean`  | `true`                     | Auto-close unmerged draft fix PR once branch turns green |

Security note: `ciGuard.protectedPaths`, `ciGuard.maxChangedFiles`, `ciGuard.maxNetLines`, and `ciGuard.maxOpenFixPrs` follow safe clamping in code. When folder trust is enabled, a workspace `ciGuard` block from an untrusted folder is ignored; state, lock, log, brief, and worktree writes refuse symlinked `.qwen`/`.qwen/tmp` ancestors and symlinked target files.

### 4.4 Core Tool & Bundled Skill (S3)

- **Tool**: `ToolNames.AUTOFIX_CI = 'autofix_ci'` in `packages/core/src/tools/autofix-ci.ts`.
  - Runs `qwen autofix-ci <command>` without a shell using typed parameters (`probe`, `ci-log`, `rerun`, `prepare`, `publish`, `reconcile`, `status`, `cleanup`).
  - Registered lazily only when the bundled `/autofix-ci` skill is activated (`config.enableAutofixCiTool()`), and denied in workspace-agent/plan subagent read-only policies (`ToolNames.AUTOFIX_CI: 'deny'`).
- **Bundled Skill**: `packages/core/src/skills/bundled/autofix-ci/SKILL.md`.
  - Stays model-invocable so scheduled ticks (plain prompts and `/autofix-ci tick`) can load its body, while `SkillManager` lists it only after session activation by a `/autofix-ci` prompt. `autofix_ci` is registered deferred, so the skill directs the model to discover it through `tool_search` when it is not listed. `allowedTools` pre-grants only read-only helpers (`read_file(/.qwen/tmp/autofix-ci-*)`, `autofix_ci(command:ci-log)`, `autofix_ci(command:status)`, `cron_list`) so mutating actions and gated `cron_create` stay under normal approval/classifier control. Users invoke `/autofix-ci [--once | --watch | --triage-only | status | stop]` explicitly.

### 4.5 Daemon Routes & Ownership (S4)

Advertised capability in `packages/sdk-typescript/src/daemon/capabilities.ts`: `autofix_ci_guard: { since: 'v1' }`.

| Route                                          | Ownership Scope            | Purpose                                                                |
| ---------------------------------------------- | -------------------------- | ---------------------------------------------------------------------- |
| `GET /autofix-ci/status`                       | Legacy-primary workspace   | Read local CI guard state & effective config (no network calls)        |
| `POST /autofix-ci/probe`                       | Legacy-primary workspace   | Trigger an on-demand probe (`{ branch?, applyRerun?, force? }`)        |
| `PUT /autofix-ci/config`                       | Legacy-primary workspace   | Update workspace CI guard enabled/mode/branch/interval settings        |
| `GET /workspaces/:workspace/autofix-ci/status` | Selected workspace runtime | Workspace-scoped local status (never falls back to primary runtime)    |
| `POST /workspaces/:workspace/autofix-ci/probe` | Selected workspace runtime | Workspace-scoped on-demand probe (never falls back to primary runtime) |
| `PUT /workspaces/:workspace/autofix-ci/config` | Selected workspace runtime | Workspace-scoped config update (never falls back to primary runtime)   |

All workspace-scoped routes resolve strictly inside the requested runtime, check trust and draining fences, and return structured `403`/`404`/`409`/`422`/`503` errors without ever falling back to the primary runtime. Subdirectory workspaces never escape to a parent repository root (`GET /status` reports `available: false, reason: 'workspace-not-repo-root'`, and `POST /probe` / `PUT /config` return `422 not_git_repo`). Config, state, and worktrees for a linked worktree live inside that worktree's own root.

### 4.6 Web Shell Integration (S5)

- **Zero new top-level navigation items or persistent chrome bars.**
- **`AutofixPrWatchesDialog`**: Adds a compact collapsible/inline `Main CI Guard` section (`packages/web-shell/client/components/autofixCi/MainCiGuardSection.tsx`) shown only when the daemon advertises `autofix_ci_guard` and the active workspace is trusted and non-`live`. Displays current branch health badge, enable toggle, open draft fix PR link (if any), and a read-only `Check now` action (`applyRerun: false`, disabled while guard is off); expanding settings reveals mode/strategy/interval controls and the last probe reason.
- **`EventInbox`**: Adds `EventInboxKind = 'main_ci_guard'` so failing branches and open Draft fix PRs surface in the existing inbox with links to the run and draft PR. Polling targets trusted non-`live` workspaces, uses the legacy `/autofix-ci/status` route for the primary workspace and workspace-qualified `/workspaces/:workspace/autofix-ci/status` routes for other workspaces, and times out hung requests.
- **Managed-host isolation**: All daemon-backed `autofixCi` hooks and UI are isolated from `managed-host` exports so the managed-host bundle remains 100% daemon-free.

## 5. Design Decisions and Rationale

1. **Symmetric `/autofix-ci` sibling instead of overloading `/autofix-pr`**: A PR watch assumes a mutable PR head branch, review threads, and PR number. A branch CI guard has no PR until a fix is verified, must dedupe across remote PRs by failure signature, and must handle reverts and self-healing closeouts. Sharing low-level git/worktree utilities while keeping state machines, refusal codes, and signature logic separate keeps both implementations simple and auditable.
2. **Draft PR + local reproduction by default**: Experience from real CI pipelines shows that non-reproducible flakes and infra glitches dominate red-build volume. Requiring `fail-before` reproduction before any edit and publishing Draft PRs eliminates nearly all low-value PR spam.
3. **Runtime-gated `/autofix-ci` skill listing**: The skill stays model-invocable so scheduled ticks load it, while `SkillManager` hides it until a `/autofix-ci` prompt activates the session; this prevents models from spinning up branch watchers during unrelated conversations.
4. **HTML comment signature marker (`<!-- qwen-autofix-ci:v1 ... -->`)**: Works across every GitHub repository without requiring custom repository labels (which contributors without triage permissions cannot create).

## 6. Constraints and Risks

| Risk                                                              | Mitigation                                                                                                                                                             |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Multiple maintainers run local `autofix-ci` against the same repo | `probe` and `publish` both query remote open PRs for matching `sig12` marker/branch prefix before starting or opening a PR                                             |
| Prompt injection via untrusted CI logs or commit messages         | Strict data-vs-instruction boundary in skill; all external writes go through deterministic helpers with diff/path/anti-gaming checks                                   |
| GitHub API rate-limit exhaustion                                  | Minimum 5-minute poll interval (default 10m), `--gate` zero-LLM quiet exit, bounded log concurrency, up to 2 linear retries on transient 5xx (HTTP 429 is not retried) |
| Stale draft PR merged after `main` already recovered              | `reconcile` detects green `tipSha` and closes or flags unmerged draft fix PRs                                                                                          |
| Oversized source files & managed-host bundle contamination        | New logic lives in sibling modules; minimal wiring in existing root files; daemon-free boundary verified by build & tests                                              |

## 7. Validation Plan

- **Unit tests (per slice)**:
  - S1: Settled/superseded filtering, infra classification + attempt-1 rerun gating, multi-ecosystem signature extraction & normalization, remote open-PR dedupe, refusal JSON contract.
  - S2: Detached worktree creation & gitfile safety, diff budget & protected-path & anti-skip-gaming rejection, pre-publish race re-check, Draft PR body marker formatting, `reconcile` self-healing closeout.
  - S3: `autofix_ci` tool parameter allowlist, skill activation/lazy registration, `bundled-skills.integration.test.ts` budget check, settings schema validation & locale coverage (`workspace-settings-i18n.test.ts`).
  - S4: Daemon routes for legacy and workspace-qualified endpoints, fail-closed untrusted/draining/unknown workspace checks, per-branch state lock contention, `integration-tests/cli/qwen-serve-routes.test.ts` capabilities list.
  - S5: Web Shell daemon workspace actions, `MainCiGuardSection` rendering/toggle/probe states, `EventInbox` `main_ci_guard` mapping & dedupe, `vite-config.test.ts` proxy coverage, `managed-host` daemon-free check.
- **Real-environment local verification**: Run built CLI (`qwen autofix-ci`) against a local bare Git remote + mocked `gh` binary (zero external network side effects) exercising the full `probe -> prepare -> fail-before -> fix -> pass-after -> publish -> reconcile` lifecycle.
- **Full gates**: `npm run build`, `npm run typecheck`, `npm run lint`, and targeted package vitest runs.

## 8. Acceptance Criteria

1. `qwen autofix-ci probe --gate` exits `0` silently on healthy/superseded/deduped runs; on attempt-1 infra failures it reports `rerun_infra` as actionable JSON (`--gate` alone) or executes a single rerun silently (`--gate --apply-rerun`); actionable failures exit `0` with structured JSON.
2. `qwen autofix-ci prepare` isolates work in a verified detached worktree and never modifies the user's checkout.
3. `qwen autofix-ci publish` rejects over-budget diffs, protected-path edits, newly skipped tests, dirty/incomplete runs, unconfirmed or multi-pushurl remotes, and raced/already-green tips, and opens a Draft PR with deterministic signature marker.
4. `qwen autofix-ci reconcile` closes stale unmerged draft fix PRs only after a complete tip listing and all watched workflows are settled green, re-checking tip, PR state, and a fresh settled-green tip listing immediately before closing.
5. `autofix_ci` tool and `/autofix-ci` bundled skill pass all core tool/skill tests without exceeding the bundled skill listing budget checked in `bundled-skills.integration.test.ts` (3,750 chars).
6. Daemon serves both legacy and workspace-qualified `/autofix-ci/*` routes behind capability `autofix_ci_guard`, never falling back across workspace boundaries.
7. Web Shell renders the compact `Main CI Guard` section inside `AutofixPrWatchesDialog` and surfaces actionable alerts in `EventInbox`, with zero daemon leakage into `managed-host`.
8. Zero repository-specific strings (`QwenLM/qwen-code`, internal workflow names, etc.) exist in product code.

## 9. Open Questions and Follow-ups

- **S6 (`setup-github` workflow template)**: Package `qwen autofix-ci` as an optional GitHub Actions workflow template for 24/7 team-level CI guardianship after S1–S5 are validated in practice.
- **Non-GitHub CI providers**: Future adapters (GitLab CI, Buildkite, Jenkins) can implement the provider interface introduced in S1 without changing S2–S5 contracts.

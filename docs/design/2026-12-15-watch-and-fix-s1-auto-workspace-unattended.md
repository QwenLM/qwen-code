# Web Shell Watch and Fix Optimization — Slice 1: Auto Workspace Resolution, Autonomous Mode, and Non-Preemptive Daemon Start API

[English](2026-12-15-watch-and-fix-s1-auto-workspace-unattended.md) | [简体中文](2026-12-15-watch-and-fix-s1-auto-workspace-unattended.zh-CN.md)

- **Status:** Implemented (Slice 1)
- **Date:** 2026-12-15
- **Scope:** CLI `autofix-pr` workspace resolution & autonomous state, Core `autofix_pr` tool/grants & bundled `autofix-pr` skill rules, Daemon non-preemptive session start route

---

## 1. Problem Statement

Field measurements against a live `qwen serve` daemon (23 open PR sessions) exposed three compounding bottlenecks when users trigger **Watch and fix** from Web Shell:

1. **87% immediate refusal rate (20 / 23 open PR sessions):** Clicking **Watch and fix** dispatches `/autofix-pr <prUrl> --in-place --watch`. `autofix-pr prepare --in-place` refuses whenever the session lives in the main checkout (`main` or another branch), holds uncommitted changes, lacks an upstream tracking branch, or sits on a detached `HEAD` inside a linked worktree.
2. **No true unattended execution for in-place watches:** Even when `prepare --in-place --watch` succeeds, the skill requires an interactive `ask_user_question` confirmation at start and before every round (`Fix it` / `Not now`), and the core tool (`inspectConfirmedWatch(..., { forUnattended: true })`) unconditionally refuses `state.inPlace`. Even sessions running in `ApprovalMode.YOLO` for push-authorized authors cannot run unattended.
3. **Preemptive UI injection causes cross-PR cancellation:** Web Shell previously drove `/autofix-pr` by switching the active view and injecting a slash prompt through a single shared client-side reference (`pendingBoundRunRef`), so clicking **Watch and fix** across multiple PRs canceled earlier requests and interrupted ongoing work.

## 2. Goals and Non-Goals

### Goals

- **Automatic workspace resolution (`--auto-workspace`):** Determine safely whether a PR can run in place inside a dedicated linked worktree or must fall back to an isolated worktree (`.qwen/tmp/autofix-pr-<n>`) inside the session's workspace, exposing structured decision metadata (`resolvedWorkspaceMode`, `workspaceResolutionAction`, `fallbackReason`) in `prepare` JSON output.
- **True autonomous mode (`--autonomous`):** Allow push-authorized PRs (`authorCanPush === true`) under `ApprovalMode.YOLO` or explicit authorization to execute `in_place` and `worktree` watches without repetitive start/per-round `Fix it / Not now` prompts while preserving every security red line.
- **Non-preemptive Daemon start API:** Expose a workspace-qualified route `POST /workspaces/:workspace/sessions/:sessionId/autofix-pr/start` (and live-session-owner `POST /sessions/:sessionId/autofix-pr/start`) that validates workspace trust, generation currency, session ownership, and strict request payloads, constructs a canonical `/autofix-pr` command, and enqueues it non-preemptively via `admitSessionPrompt` with short-window idempotency deduplication.
- **Strict slice orthogonality:** Keep changes disjoint from Slice 2 (`snapshot.ts`, `reply.ts`, `push.ts`, `round.ts`), Slice 3 (`autofix-pr-watches.ts`, `pr-watch-*.ts`), and Slice 4 (`packages/web-shell/**`).

### Non-Goals

- Modifying Web Shell frontend components (deferred to Slice 4).
- Changing `SERVE_CAPABILITY_REGISTRY` (because `packages/web-shell/client/daemon/chat-capabilities.ts` exhaustively maps `ServeFeature`, and Slice 1 must not touch `packages/web-shell/**`) or promoting the new endpoint into the stable 26-route public REST integration contract (`daemon-rest-api.openapi.json`).
- Changing PR snapshot, reply, push, or round orchestration logic (Slice 2) or watch polling infrastructure (Slice 3).

## 3. Proposed Design

### 3.1 Smart Workspace Resolution (`workspace-resolution.ts` + `prepare.ts`)

Add a dedicated module `packages/cli/src/commands/autofix-pr/workspace-resolution.ts` invoked when `autofix-pr prepare` receives `--auto-workspace`. `--auto-workspace` is mutually exclusive with `--in-place` and compatible with `--watch` (applied when resolved to `in_place`; ignored as redundant when resolved to `worktree`, which is scheduled by default).

Resolution checks all read-only safety preconditions before performing any git branch/upstream mutation:

- **Preconditions for `in_place` eligibility:**
  1. Current checkout is a trusted linked worktree (`.git` is a gitfile whose resolved `git-dir` differs from `git-common-dir`, not the main checkout), and `untrustedSubmodules(checkout, cloneRoot) === null` is verified before any `git status` probe.
  2. In a daemon session (`QWEN_CODE_SERVE=1`), `process.cwd()` is at the checkout root so commands pass the daemon shell guard.
  3. Watch directory is not symlink-redirected and watch state files are not git-tracked.
  4. Working tree is clean (`checkoutHoldsWork(checkout) === false`).
  5. `pushTarget` resolves to a unique named git remote of the clone.

- **Case A — Linked worktree already on `headRefName` and clean:**
  - Fetch `refs/pull/<n>/head` into the watch's private ref (`paths.headRef`) with `--no-write-fetch-head`, leaving both `HEAD` and `FETCH_HEAD` untouched.
  - Verify `HEAD` exists (`unborn_head` otherwise) and equals or is an ancestor of the PR head (unpushed local commits fall back to Case C with `unpushed_local_commits`).
  - If upstream already tracks `<pushTarget>/<headRefName>`, reuse in place (`workspaceResolutionAction: 'reused_branch'`).
  - If upstream is unset, fetch `<pushTarget>`'s `refs/heads/<headRefName>` tracking ref (also with `--no-write-fetch-head`) and run `git branch --set-upstream-to=<pushTarget>/<headRefName> <headRefName>`, then run in place (`workspaceResolutionAction: 'configured_upstream'`).
  - If upstream explicitly tracks a different target, do not overwrite user config; fall back to Case C (`upstream_mismatch`).

- **Case B — Linked worktree on detached `HEAD`, clean, at or behind PR head:**
  - Verify `headRefName` is not checked out in another worktree via shared `worktreeCheckouts()` (null listing falls back with `worktree_list_failed`).
  - Refuse with `upstream_mismatch` when local `refs/heads/<headRefName>` already tracks a different upstream (mirroring Case A).
  - Refuse to reset a local branch whose tip is neither equal to nor an ancestor of the detached `HEAD` (`local_branch_has_unpushed_commits` fallback), so `checkout -B` never moves a branch backwards.
  - Fetch `refs/pull/<n>/head` into `paths.headRef` (`--no-write-fetch-head`) and verify detached `HEAD` equals or is an ancestor of the PR head (`detached_head_diverged` falls back to Case C).
  - Verify the PR head tree contains no tracked watch files and fetch the remote tracking ref for `<pushTarget>/<headRefName>` (`--no-write-fetch-head`).
  - Run `git checkout -B <headRefName>` (attaching the branch at current `HEAD` without discarding files) and configure upstream `<pushTarget>/<headRefName>`, then run in place (`workspaceResolutionAction: 'attached_detached_head'`).

- **Case C — Fallback to isolated worktree inside the session workspace:**
  - Triggered for the full `AutoWorkspaceFallbackReason` union: `main_checkout`, `untrusted_worktree`, `daemon_subdirectory`, `symlinked_watch_dir`, `tracked_watch_files`, `unreadable_worktree`, `dirty_worktree`, `upstream_not_resolvable`, `upstream_mismatch`, `upstream_fetch_failed`, `unpushed_local_commits`, `unborn_head`, `detached_head_diverged`, `branch_checked_out_elsewhere`, `local_branch_has_unpushed_commits`, `worktree_list_failed`, `other_branch`, and `existing_worktree_watch`.
  - Falls back to `<watchRoot>/.qwen/tmp/autofix-pr-<n>` on branch `qwen-autofix/pr-<n>`. Never touches dirty user files, never switches the user's branch, never spawns a new session, and stays inside the session directory to satisfy the daemon shell guard.

- **Observability:** `prepare` JSON output includes `resolvedWorkspaceMode: 'in_place' | 'worktree'`, plus `workspaceResolutionAction` (when `--auto-workspace` resolves to `in_place`) or `fallbackReason` (when `--auto-workspace` falls back to `worktree`).

### 3.2 True Autonomous Mode (`--autonomous`)

- **Persisted state (`state.ts`):** Add optional `autonomous?: true` to `AutofixPrState` and validate in `stateDefect` that any non-`undefined` value must be strictly `true`. Existing `snapshot`, `needsHuman`, and `maxPushes` fields remain untouched.
- **CLI enforcement (`prepare.ts`, `schedule.ts`, `status.ts`):**
  - `prepare --autonomous` is tri-state: `true` records (`--autonomous`), `false` clears (`--no-autonomous`), and `undefined` keeps a resumed watch's recorded flag. `--autonomous` refuses with an error if `authorCanPush !== true`, writing nothing to disk.
  - On resume, if GitHub reports that `authorCanPush` is no longer `true`, any previously persisted `autonomous: true` is stripped from state (and an explicit `--autonomous` flag refuses).
  - `prepare` reports `autonomous: true` when active.
  - `schedule.ts` appends `--autonomous` to scheduled `tick` prompts when `state.autonomous === true && state.authorCanPush === true`; serve-side `expectedAutofixTask()` mirrors the same prompt clause.
  - `status.ts` includes optional `autonomous: true` on watch entries when recorded.
- **Core tool & grant layer (`autofix-pr-grants.ts`, `autofix-pr-watch-check.ts`, `autofix-pr.ts`):**
  - `ConfirmedWatch` stores `autonomous?: boolean`. Its in-memory authorization from the watch start is authoritative: a resumed `prepare` never re-blesses an on-disk `autonomous: true` flag unless it was already authorized in this session or the current call explicitly passed `autonomous: true`; `authorCanPush === true` is always required.
  - `autofix_pr` tool accepts `auto_workspace?: boolean` and tri-state `autonomous?: boolean` on `prepare` (forwarding `--auto-workspace`, `--autonomous`, or `--no-autonomous`), rejects `auto_workspace` + `in_place`, and allows `watch` with either `in_place` or `auto_workspace`.
  - `inspectConfirmedWatch(..., { forUnattended: true })` checks `state.autonomous === Boolean(prepared.autonomous)` and allows `state.inPlace` when `state.autonomous && prepared.autonomous && prepared.authorCanPush`. Ordinary non-autonomous `--in-place` watches remain refused, and ordinary (attended) helper inspection does not treat an on-disk autonomous flag mismatch as unattended authority.
  - An unattended grant carries its PR and is honored only while no other confirmed watch of the session shares the same worktree (`worktreeSharedWithOtherWatch`), so a second in-place watch in the same checkout never inherits another PR's grant.
  - `unattended` refuses external authors (`authorCanPush !== true`) in every approval mode including `ApprovalMode.YOLO`.
  - `annotateStatus` and `annotateRoundBegin` expose `autonomous` derived from the verified in-memory `ConfirmedWatch`.
- **Bundled skill (`SKILL.md`):**
  - Document `--auto-workspace`, `--autonomous`, and `--audit-on-start` in `Arguments`, `Start`, and `In-place`.
  - When started with `--autonomous` and `prepare` confirms `authorCanPush: true` + `autonomous: true` under `YOLO` or explicit authorization, skip redundant start and per-round `Fix it / Not now` `ask_user_question` prompts and run the fix, audit, and local real-environment verification loop directly. In-place watches still execute in the foreground and never run `sync --discard`.

### 3.3 Non-Preemptive Daemon Start Route (`autofix-pr-session-start.ts`)

Add `packages/cli/src/serve/routes/autofix-pr-session-start.ts` and mount it minimally in `packages/cli/src/serve/server.ts`.

- **Routes and Ownership Classification:**
  - `POST /workspaces/:workspace/sessions/:sessionId/autofix-pr/start` — **`selected-runtime`** scoped. Resolves `:workspace` via `resolveWorkspaceRuntimeFromParamAsync`, enforces `requireTrustedWorkspaceRuntime`, verifies session ownership via `workspaceRegistry.resolveLiveSessionOwner` (409 on cross-workspace conflict, 500 `ambiguous_session_owner` on ambiguity, 404 when not live in the selected runtime, 503 when runtime unavailable — never falls back to the primary runtime).
  - `POST /sessions/:sessionId/autofix-pr/start` — **`live-session-owner`** scoped. Resolves the live owner runtime without persisted primary fallback (`allowPersistedPrimaryFallback: false`), enforces `requireTrustedWorkspaceRuntime`, and refuses standalone/internal sessions with `400 unsupported_action`.
- **Strict Payload Validation (`zod` `.strict()`):**
  - `{ prUrl: string, prNumber?: number, mode?: 'auto' | 'in_place' | 'worktree', autonomous?: boolean, auditOnStart?: boolean, instructions?: string }`
  - `prUrl` must be a valid `http:` or `https:` PR URL (`/<owner>/<repo>/pull/<number>`) with no embedded credentials, whitespace, or control characters; if `prNumber` is provided, it must match the URL's PR number.
  - `instructions` is sanitized to single-line text without control/format characters and bounded to `MAX_INSTRUCTIONS_CHARS` (currently 2000, shared with the CLI state schema).
- **Canonical Command Construction:**
  - `/autofix-pr <canonicalPrUrl>` + mode flags (`--auto-workspace --watch` for `auto`, `--in-place --watch` for `in_place`, `--watch` for `worktree`) + optional `--autonomous` + optional `--audit-on-start` + optional `-- <sanitizedInstructions>`.
- **Generation Currency, Non-Preemptive Admission & Idempotency:**
  - Acquires `archiveCoordinator.runSharedMany([sessionId], ...)`, synchronously asserts generation currency via `captureRuntimeGenerationAssertion` immediately before calling `admitSessionPrompt` (no `await` gap).
  - Supports an explicit `Idempotency-Key` header (hashed together with the `workspaceId + sessionId + canonicalCommand` fingerprint, re-prefixed within `PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH`, so reusing one key for a different PR never deduplicates against the first admission) or falls back to a bounded in-memory sliding-window dedupe map (default 10 s, keyed by `workspaceId + sessionId + canonicalCommand`) paired with `admitSessionPrompt`'s atomic synchronous receipt store, rolling back the sliding-window entry if pre-admission throws.
  - Returns HTTP `200`:
    ```json
    {
      "ok": true,
      "sessionId": "<sessionId>",
      "prUrl": "<canonicalPrUrl>",
      "prNumber": 42,
      "command": "/autofix-pr https://github.com/owner/repo/pull/42 --auto-workspace --watch --autonomous",
      "admitted": true,
      "promptId": "<uuid>",
      "deduplicated": true
    }
    ```
    (`deduplicated` is omitted on fresh admission and set to `true` when deduplicated.)

## 4. Security and Safety Invariants

1. **External non-push authors (`authorCanPush !== true`) are never autonomous or unattended** — enforced independently in CLI `prepare.ts`, persisted state resume, `schedule.ts`, core `autofix-pr-watch-check.ts`, `autofix-pr.ts` (including `ApprovalMode.YOLO`), and `SKILL.md`.
2. **No force-push, no auto-merge, no discarding dirty user trees:** Neither `--auto-workspace` nor `--autonomous` relaxes push/merge guards or touches dirty working trees; dirty checkouts always fall back to an isolated worktree.
3. **Anti-escalation against on-disk tampering:** `inspectConfirmedWatch(..., { forUnattended: true })` requires on-disk `state.autonomous` to match the in-memory authorization recorded when the watch was prepared (`prepared.autonomous`), and `recordPrepared` never lets a resumed `prepare` promote an on-disk `autonomous: true` flag into that authorization without prior session authorization or an explicit `autonomous: true` call. Untrusted PR code editing the state file therefore cannot escalate an attended watch into an autonomous one.
4. **Workspace isolation:** Workspace-qualified start requests strictly stay inside the selected trusted runtime and never fall back to the primary runtime on unknown, untrusted, ambiguous, conflicting, bootstrapping, draining, or removed states.

## 5. Validation Plan & Acceptance Criteria

- **Unit tests:**
  - `workspace-resolution.test.ts`: covers Case A (reused branch, auto-configured upstream, upstream mismatch, unpushed local commits), Case B (detached HEAD at/behind PR head, branch checked out elsewhere, diverged detached HEAD, local branch with unpushed commits), Case C (main checkout, dirty worktree, other branch, cross-repo URL target, daemon subdirectory), and CLI `prepare --auto-workspace --autonomous` end-to-end with a local bare git remote + fake `gh` fixture.
  - `autofix-pr-autonomous.test.ts`: covers `auto_workspace` / `autonomous` validation & argv forwarding, `in_place` + `autonomous` unattended approval, disk tampering refusal, and external author refusal across default and `YOLO` approval modes.
  - `SKILL.test.ts`: verifies `--auto-workspace`, `--autonomous`, and `--audit-on-start` rules and preserves all existing invariants.
  - `autofix-pr-session-start.test.ts`: covers strict zod validation, URL/PR mismatch, workspace trust boundary, generation closure, cross-workspace conflict/ambiguity/404 without primary fallback, standalone refusal, sliding-window & header idempotency deduplication, multi-PR concurrent non-preemptive queueing, and `PromptQueueFullError` handling.
- **Real-environment verification:**
  - Run compiled `dist` `qwen autofix-pr prepare --auto-workspace --autonomous` against real temporary git repositories and linked worktrees covering clean PR branch (missing upstream), detached HEAD, and dirty main checkout, comparing before (`--in-place` 3/3 refused) vs after (3/3 resolved cleanly).
  - Boot an isolated real `qwen serve` daemon and send concurrent `POST /workspaces/:workspace/sessions/:sessionId/autofix-pr/start` requests (plus duplicate click and untrusted workspace rejection), verifying non-preemptive HTTP 200 admission and deduplication.
- **Repository gates:** `npm run build`, `npm run typecheck`, ESLint & Prettier on all touched files, TS file-size ratchet check, and full affected unit test suites pass cleanly.

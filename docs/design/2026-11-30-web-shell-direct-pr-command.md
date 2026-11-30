# Direct (Non-Queued) `/pr` Execution in Web Shell

[English](2026-11-30-web-shell-direct-pr-command.md) | [简体中文](2026-11-30-web-shell-direct-pr-command.zh-CN.md)

Status: Implemented  
Date: 2026-11-30

## Problem Statement

In Web Shell, `/pr` is currently not intercepted locally. Any submission of `/pr` or `/pr <number | url>` falls through to the generic slash-command prompt path (`POST /session/:id/prompt`). While a turn is running (or while a Goal owns the session), Web Shell queues `/pr` behind the active turn (`enqueueBlockedCommand` / `enqueuePrompt`) instead of running it immediately.

However, `/pr` is purely a session-metadata operation: it inspects or updates the session's PR bindings (`<sessionId>.pr.json`) and never starts a model turn or mutates conversation state owned by the active turn. The daemon already handles `PATCH /session/:id/metadata` and `GET /session/:id/status` outside the per-session prompt queue, and Web Shell's `BindSessionPrDialog` already binds PRs during an active turn.

## Goals

- Execute `/pr` (list bound PRs) and `/pr <number | url>` (bind PR) immediately in Web Shell — both in the main chat view (`App.tsx`) and in split/side-task panes (`ChatPane.tsx`) — without entering the prompt queue while a turn or Goal is running.
- Preserve parity with the CLI `/pr` command (`packages/cli/src/ui/commands/pr-command.ts`):
  - Bare `/pr` lists current session bindings and usage.
  - Bare numbers (`123`), `#123`, and full PR URLs (`https://<host>/<owner>/<repo>/pull/<n>...`) are accepted; invalid syntax fails immediately without network calls or queueing.
  - Bare numbers and `#N` resolve open, merged, and closed PRs through `gh pr view` in the session's workspace or managed git worktree repository.
  - Full PR URLs still bind via canonical URL when `gh` is unavailable, times out, or fails, letting the daemon's refresh sweep fill in `state` later.
  - Newly bound vs already-bound PRs produce distinct status messages, and sidebar/session metadata refreshes immediately.
- Never split an in-flight streaming assistant turn when rendering `/pr` status feedback.
- Respect user/project/extension custom `/pr` commands, host `onSlashCommand` / `hiddenCommands`, non-workspace sessions, and older daemons that do not yet advertise the new resolve route.

## Non-Goals

- Changing CLI interactive streaming dispatch for `/pr` or `/model`.
- Changing `BindSessionPrDialog` UI flows.
- Adding a Managed Agent Server equivalent route (`workspace_github_pr_resolve` is daemon-only, matching `workspace_github_prs` and `workspace_github_pr_files`).

## Design

### 1. Core Helper (`packages/core`)

Extend `fetchPullRequestByReference(cwd, reference, env?)` in `packages/core/src/utils/github-prs.ts` with an optional third parameter `env?: Readonly<Record<string, string | undefined>>` passed to `ghEnv(env)`. Existing callers remain unchanged; workspace-scoped daemon routes pass `runtime.env.effectiveEnv`.

### 2. Daemon Control-Plane Route (`packages/cli/src/serve`)

Add a read-only workspace-scoped route in `packages/cli/src/serve/routes/workspace-github-prs.ts`:

- **Endpoint:** `GET /workspaces/:workspace/github/prs/resolve?ref=<number | url>[&cwd=<path>][&sessionId=<id>]`
- **Ownership class:** `selected-runtime` (workspace-scoped, read-only).
- **Trust & runtime boundary:** Resolves the target runtime through `resolveWorkspaceRuntimeFromParam` and `requireTrustedWorkspaceRuntime`, checking `runtime.generationGuard?.assertOpen()` before and after async work. Unknown, untrusted, ambiguous, bootstrapping, draining, or removed workspaces fail closed with their declared HTTP errors and never fall back to the primary runtime.
- **Input validation:** Requires `ref` to be a single non-empty string matching either a bare positive integer (`/^[1-9]\d{0,8}$/`), `#<positive-safe-int>` (normalized to its decimal digits), or an `http(s)` PR URL canonicalized via `pullRequestViewUrl(ref)` and accepted by `isValidSessionPrUrl(canonical)`. Any other input (including flag-like values such as `--help`, leading zeros, credentials-only URLs, or repeated query keys) returns HTTP `400` (`code: 'invalid_pr_reference'`) before inspecting `cwd` or spawning `gh`.
- **Worktree resolution:** Resolves `cwd` via `resolveSessionManagedGitCwdForRoute`, matching `GET /workspaces/:workspace/github/prs/:number/files`, so sessions running in managed git worktrees resolve bare PR numbers against the worktree checkout.
- **Response (`200 OK`):**
  - Resolved PR: `{ v: 1, workspaceCwd, status: 'pr', number, url, state }` (validated as positive safe integer + `isValidSessionPrUrl`).
  - `gh` error/unavailable/timeout: `{ v: 1, workspaceCwd, status: 'error', reason: 'unavailable' | 'timeout' | 'failed' }` (no raw stderr or host path leakage).
- **Capability:** Register unconditional baseline feature `workspace_github_pr_resolve: { since: 'v1' }` in `SERVE_CAPABILITY_REGISTRY` (`packages/sdk-typescript/src/daemon/capabilities.ts`), mark `NO_MANAGED_EQUIVALENT` in `packages/cli/src/serve/capability-parity.ts`, and map it in `packages/web-shell/client/daemon/chat-capabilities.ts`.

### 3. TypeScript SDK (`packages/sdk-typescript`)

- Export `DaemonGitHubPullRequestResolution` from `packages/sdk-typescript/src/daemon/types.ts` and `index.ts`.
- Add `DaemonWorkspaceClient.workspaceGitHubResolvePullRequest(ref, options?)` calling `GET /workspaces/:workspace/github/prs/resolve`.

### 4. Web Shell Direct Execution (`packages/web-shell`)

Create a shared helper `packages/web-shell/client/utils/pr-command.ts` consumed by both `App.tsx` and `ChatPane.tsx`:

- **Shadowing guard (`isBuiltinPrCommand`):** If `connection.commands` contains an entry named `pr` with `source !== 'builtin-command'`, do not intercept — let the custom command proceed through normal prompt handling.
- **Workspace & session guard:** Add `'pr'` to `NON_WORKSPACE_BLOCKED_COMMANDS` in `App.tsx` (matching `'prs'`, `'diff'`, `'log'`, `'branch'`). In both `App.tsx` and `ChatPane.tsx`, require an active workspace session before executing `/pr`.
- **Bare `/pr`:** Calls `client.sessionStatus(sessionId, clientId)` (non-blocking `GET /session/:id/status`, which hydrates persisted PR bindings) and renders the bound PR list plus usage.
- **`/pr <number | url>`:**
  - Validates and canonicalizes input locally with the same rules as `pr-command.ts`.
  - Reads current session status (best-effort, also recovering `summary.worktree?.path` when the caller does not track worktree state separately, as in `ChatPane.tsx`) to detect whether the canonical PR is already bound and to pass the worktree `cwd`/`sessionId` into resolution.
  - When `workspace_github_pr_resolve` is advertised, resolves through `workspaceGitHubResolvePullRequest`. On `status: 'error'`, a full canonical URL still binds without `state`; a bare number returns the distinct `failed` vs `unavailable`/`timeout` message.
  - On older daemons without `workspace_github_pr_resolve`: full URLs still bind directly via `bindSessionPr`; bare numbers fall back to matching against `workspaceGitHubPullRequests()` when `workspace_github_prs` is available, or advise passing the full URL.
  - Persists via `actions.bindSessionPr(binding)` (`PATCH /session/:id/metadata`, non-blocking), updates `currentSessionSummary` and refreshes the workspace session catalog.
- **Stream-safe rendering:** Skips `appendLocalUserMessage` whenever a turn is active (`streamingState !== 'idle'` or `sessionHasActivePrompt`, including silent tool gaps so `applyTurnCollapse` cannot split an active turn) and dispatches status blocks with `clearActiveText: false` (preventing mid-stream assistant block finalization), guarded by `sessionOwnerGuard`.

## Risks and Mitigations

- **Mid-turn transcript corruption:** Mitigated by skipping `appendLocalUserMessage` whenever `streamingState !== 'idle'` and always passing `clearActiveText: false` on the status block.
- **Flag or credential injection into `gh`:** Mitigated by strict `ref` validation and URL canonicalization on both client and server (`pullRequestViewUrl` + `isValidSessionPrUrl`).
- **Stale async completion after session switch:** Mitigated by capturing `sessionOwnerGuard` before async requests and dropping UI status dispatches if the session owner changed.
- **Custom `/pr` command shadowed by built-in interception:** Mitigated by checking `connection.commands` (`source !== 'builtin-command'`).

## Verification Plan

1. Unit tests in `packages/core/src/utils/github-prs.test.ts` verifying `fetchPullRequestByReference` forwards custom `env`.
2. Unit tests in `packages/cli/src/serve/routes/workspace-github-prs.test.ts`, `packages/cli/src/serve/capability-parity.test.ts`, and `packages/cli/src/serve/server.test.ts` covering route validation, worktree cwd, `effectiveEnv`, error mapping, trust/unknown/closed-generation fail-closed behavior, and capability registration.
3. Unit tests in `packages/sdk-typescript/src/daemon/DaemonClient.test.ts` covering `workspaceGitHubResolvePullRequest`.
4. Unit tests in `packages/web-shell/client/utils/pr-command.test.ts`, `i18n.test.ts`, `App.test.tsx`, and `ChatPane.test.tsx` verifying mid-turn direct execution without queueing, bare `/pr`, bare number (including merged/closed), full URL fallback, already-bound vs newly-bound messaging, worktree propagation, older-daemon fallback, custom command shadowing, and `clearActiveText: false`.
5. Full `npm run build && npm run typecheck`, ESLint/Prettier checks, and targeted Vitest runs across all touched packages.

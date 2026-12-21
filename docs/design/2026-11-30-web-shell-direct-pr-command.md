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
- **Input validation & host allowlist:** Requires `ref` to be a single non-empty string matching either a bare positive integer (`/^[1-9]\d{0,8}$/`), `#<positive-safe-int>` (normalized to its decimal digits), or an `http(s)` PR URL canonicalized via `pullRequestViewUrl(ref)` and accepted by `isValidSessionPrUrl(canonical)`. For URL references, verifies that the host (hostname plus any explicit port, compared exactly) is either `github.com` or configured for the workspace via `GH_HOST` in `ghEnv(runtime.env.effectiveEnv)`, `gh`'s `hosts.yml` (`readGhConfiguredHosts(..., { keepPort: true })`), or the repository's git remote (`fetchRemoteWebUrl`). Any invalid syntax or unconfigured host/port (including flag-like values such as `--help`, leading zeros, cloud metadata IPs, non-default ports such as `github.com:8443`, or repeated query keys) returns HTTP `400` (`code: 'invalid_pr_reference'`) before spawning `gh`.
- **Worktree resolution:** Resolves `cwd` via `resolveSessionManagedGitCwdForRoute`, matching `GET /workspaces/:workspace/github/prs/:number/files`, so sessions running in managed git worktrees resolve bare PR numbers against the worktree checkout.
- **Response (`200 OK`):**
  - Resolved PR: `{ v: 1, workspaceCwd, status: 'pr', number, url, state }` (validated as positive safe integer + `isValidSessionPrUrl`).
  - `gh` error/unavailable/timeout: `{ v: 1, workspaceCwd, status: 'error', reason: 'unavailable' | 'timeout' | 'failed' }` (no raw stderr or host path leakage).
- **Capability:** Register unconditional baseline feature `workspace_github_pr_resolve: { since: 'v1' }` in `SERVE_CAPABILITY_REGISTRY` (`packages/sdk-typescript/src/daemon/capabilities.ts`), mark `NO_MANAGED_EQUIVALENT` in `packages/cli/src/serve/capability-parity.ts`, and map it in `packages/web-shell/client/daemon/chat-capabilities.ts`.

### 3. TypeScript SDK (`packages/sdk-typescript`)

- Export `DaemonGitHubPullRequestResolution` from `packages/sdk-typescript/src/daemon/types.ts` and `index.ts`.
- Add `WorkspaceDaemonClient.workspaceGitHubResolvePullRequest(ref, cwd?, sessionId?)` (obtained via `client.workspaceByCwd(cwd)`) calling `GET /workspaces/:workspace/github/prs/resolve`.

### 4. Web Shell Direct Execution (`packages/web-shell`)

Create a shared helper `packages/web-shell/client/utils/pr-command.ts` consumed by both `App.tsx` and `ChatPane.tsx`:

- **Shared gate (`canRunDirectPrCommand` + active session):** Only active workspace sessions (`connection.sessionId` set, `workspaceCwd` resolved) with positive evidence that `/pr` is active as a built-in command (`connection.commands` contains `pr` with `source === 'builtin-command'`) take the direct fast path. Session-less New chat drafts, standalone sessions, Live sessions, disabled `/pr` (`slashCommands.disabled`), and custom `/pr` commands are not intercepted and fall through to the existing daemon prompt path. Submissions carrying images, files, or input annotations return `false` with `prCommand.attachmentsUnsupported` so drafts and attachments are never silently dropped.
- **Bare `/pr`:** Calls `client.sessionStatus(sessionId, clientId)` (non-blocking `GET /session/:id/status`, which hydrates persisted PR bindings via `readSessionPrsDetailed` and sets `prsUnreadable: true` when a sidecar is corrupt/unreadable with no live bindings) and renders the bound PR list plus usage, or `prCommand.readFailed` when `prsUnreadable` is set.
- **`/pr <number | url>`:**
  - Validates and canonicalizes input locally with the same rules as `pr-command.ts` (shared with `BindSessionPrDialog`).
  - Reads current session status (best-effort, also recovering `summary.worktree?.path` when the caller does not track worktree state separately, as in `ChatPane.tsx`) to detect whether the canonical PR is already bound (comparing lowercased `origin + pathname` without trailing slashes, matching core `canonicalSessionPrUrl`) and pass the worktree `cwd`/`sessionId` into resolution. Unlike bare `/pr`, explicit `/pr <number | url>` proceeds even when `status?.prsUnreadable` is set (matching CLI `/pr` and `BindSessionPrDialog`) so users can recover a corrupt sidecar instead of hitting a dead-end loop, while non-ENOENT sidecar I/O errors are still rejected on the metadata PATCH route by `upsertSessionPr`.
  - When `workspace_github_pr_resolve` is advertised, resolves through `workspaceGitHubResolvePullRequest`. On `status: 'error'` or non-2xx failure, a full canonical URL still binds without `state`; a bare number returns the distinct `failed` vs `unavailable`/`timeout` message.
  - On older daemons without `workspace_github_pr_resolve`: full URLs still bind directly; bare numbers fall back to matching against `workspaceGitHubPullRequests()` when `workspace_github_prs` is available (reading `DaemonHttpError.body.code` for `github_cli_unavailable`), or advise passing the full URL.
  - Persists by explicit captured session ID via `client.workspaceByCwd(workspaceCwd).updateSessionMetadata(sessionId, { pr }, clientId)` (`PATCH /workspaces/:workspace/session/:id/metadata`, non-blocking), so switching sessions while `gh` is in flight can never bind the PR to a different session, and refreshes the workspace session catalog.
- **Stream-safe rendering:** Skips `appendLocalUserMessage` whenever a turn is active (`streamingState !== 'idle'` or `sessionHasActivePrompt`, including silent tool gaps so `applyTurnCollapse` cannot split an active turn) and dispatches status blocks with `clearActiveText: false` (preventing mid-stream assistant block finalization), guarded by `sessionOwnerGuard`.

## Risks and Mitigations

- **Mid-turn transcript corruption:** Mitigated by skipping `appendLocalUserMessage` whenever a turn is active and always passing `clearActiveText: false` on the status block.
- **Flag, credential, or arbitrary host injection into `gh`:** Mitigated by strict `ref` validation, URL canonicalization (`pullRequestViewUrl` + `isValidSessionPrUrl`), and workspace GitHub host allowlisting (`github.com`, `GH_HOST`, `gh` `hosts.yml`, or the repository git remote).
- **Cross-session mutation after session switch:** Mitigated by binding via explicit captured `sessionId` (`updateSessionMetadata(sessionId, { pr }, clientId)`) and guarding UI status updates with `sessionOwnerGuard`.
- **Custom `/pr` command or standalone/Live session regression:** Mitigated by gating both `App.tsx` and `ChatPane.tsx` through `canRunDirectPrCommand` so standalone sessions, Live sessions, and custom `/pr` commands fall through untouched.

## Verification Plan

1. Unit tests in `packages/core/src/utils/github-prs.test.ts` verifying `fetchPullRequestByReference` forwards custom `env`.
2. Unit tests in `packages/cli/src/serve/routes/workspace-github-prs.test.ts`, `packages/cli/src/serve/capability-parity.test.ts`, `packages/cli/src/serve/server.test.ts`, and `integration-tests/cli/qwen-serve-routes.test.ts` covering route validation, host allowlist, worktree/subdirectory `cwd`, `effectiveEnv`, error mapping, trust/unknown/closed-generation (pre- and post-`gh`) fail-closed behavior, and capability registration.
3. Unit tests in `packages/sdk-typescript/test/unit/DaemonClient.test.ts` covering `workspaceGitHubResolvePullRequest`.
4. Unit tests in `packages/web-shell/client/utils/pr-command.test.ts`, `i18n.test.ts`, `App.test.tsx`, and `ChatPane.test.tsx` verifying mid-turn direct execution without queueing, bare `/pr`, bare number (including merged/closed), full URL fallback, case-insensitive already-bound vs newly-bound messaging, explicit `sessionId` binding across session switch, worktree propagation, older-daemon fallback with `DaemonHttpError.body.code`, standalone/Live/custom-command pass-through, and `clearActiveText: false`.
5. Full `npm run build && npm run typecheck`, ESLint/Prettier checks, targeted Vitest runs across all touched packages, and real local `qwen serve` + git repo/worktree + Chromium end-to-end verification.

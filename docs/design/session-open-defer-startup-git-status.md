# Defer Startup Git Snapshot Off `LlmClient.startChat()`

> Languages: English (this document) | [中文](session-open-defer-startup-git-status.zh-CN.md)

## Background & Problem

When opening or resuming a session (`POST /session/:id/load`, `POST /session`, or CLI startup), `LlmClient.startChat()` previously awaited `this.gitStatusState.getAsync(this.config)` synchronously inside the `initial_chat_history` stage. That call spawns both `git status --short --branch` and `git log --oneline -n 5` with `-c core.fsmonitor=`.

On large monorepos or worktrees with `node_modules` present, a single probe routinely takes **400–1,600 ms** (up to the 5,000 ms timeout under load). Because the wait sat directly on the `startChat()` critical path:

- Opening a historical session just to read its transcript blocked on git I/O before `POST /session/:id/load` could return.
- Git probing did not overlap with `tool_registry_warm`, `agent_reminder_seed`, `session_start_hook`, or `set_tools`.
- If `/cd` (`addWorkingDirectoryChangedContext`) or `/clear` (`resetChat`) ran before the first prompt, the initial git probe work was discarded after already blocking session open.

## Design Decisions

1. **Kick off probe at the start of `startChat()`, do not block on unfinished subprocesses.**
   - `ClientGitStatusState.startProbe(config)` starts `getAsync(config)` immediately (returning an already-settled probe when host git status is disabled or cached) and records `{ generation, settled, value, promise }` without leaking unhandled rejections or retaining `chat` closures.
   - `StartupGitStatusCoordinator` (`packages/core/src/core/startup-git-status.ts`) starts the probe at the top of `startChat()`.
   - When `initial_chat_history` runs, if the probe has already settled (disabled, cached, or fast repo), `takeImmediate(probe)` passes the snapshot straight to `getInitialChatHistory()`. Otherwise it passes `null` and registers the deferred probe on the newly constructed `chat`.
   - Before `startChat()` returns, `applyIfSettled(chat)` commits the snapshot immediately at zero extra wait if the probe finished while `session_start_hook` or `set_tools` ran.

2. **Preserve byte-for-byte startup prelude order and KV-cache prefix stability.**
   - `insertStartupGitStatusIntoHistory(history, gitStatus, { hasStartupPrelude })` in `packages/core/src/core/environmentContext.ts` splices the wrapped git snapshot into the exact canonical slot produced by `getInitialChatHistory()` — immediately before the trailing deferred-tools reminder (if present), or at the end of `history[0].parts`, or as a newly prepended startup prelude when `hasStartupPrelude` is `false`.
   - Before the first non-side-query `sendMessageStream()` turn runs, `ensureApplied(chat, signal)` awaits the already-in-flight probe and commits the snapshot into `history[0]` via `LlmChat.updateStartupPrelude()` (avoiding `setHistory()` side effects such as clearing restored loaded-skill tracking or rescanning the full transcript), so turn 1 and every subsequent turn share the identical prefix.

3. **Keep refresh, `/cd`, `/clear`, and cancellation race-free.**
   - `resetChat()` and `addWorkingDirectoryChangedContext()` call `startupGitStatus.invalidate()`, advancing `ClientGitStatusState`'s generation and clearing any pending probe so a stale old-cwd or old-session snapshot can never land.
   - `refreshStartupContextReminder()` and `restoreStartupContextAfterCompaction()` use `resolveForRefresh()`, which awaits the in-flight async probe instead of falling back to blocking `execFileSync` via `getSync()`, and falls back only if invalidated mid-await.
   - If `sendMessageStream()` is aborted while awaiting a slow probe, `awaitStartupGitStatusProbe()` resolves cleanly as `{ status: 'aborted' }` without dropping the pending probe so the next prompt still receives the snapshot once it settles.
   - Concurrent side queries (`isConcurrentSideQuery: true`) do not mutate main chat history or consume the pending probe.

## Constraints & Non-Goals

- Does not change the git snapshot format, cache TTL, or `NO_EXEC_CONFIG_ARGS` security flags.
- Does not change `startChat()` profiler stage names or counts.
- Keeps net line growth in `packages/core/src/core/client.ts` well below the `+30` TS file-size ratchet ceiling by isolating coordination in `startup-git-status.ts`.

## Acceptance Criteria

1. `insertStartupGitStatusIntoHistory()` matches eager `getInitialChatHistory()` output across all 32 combinations of `[mcp, skills, agents, startupReminder, deferredTools]` with and without `extraHistory`.
2. `LlmClient.startChat()` returns immediately while a slow git status probe is still pending; the snapshot is spliced into `history[0]` before the first prompt turn.
3. Probes that settle during `session_start_hook` / `set_tools` are committed before `startChat()` returns without extra waiting.
4. `invalidate()` (`/clear`, `/cd`), `AbortSignal` cancellation, probe rejections, and `refreshStartupContextReminder()` / `restoreStartupContextAfterCompaction()` all behave deterministically without stale snapshots, sync fallbacks during in-flight async probes, or closure retention leaks.

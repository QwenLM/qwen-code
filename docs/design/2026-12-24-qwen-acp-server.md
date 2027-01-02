# The ACP child on the Harness kernel: skeleton

[English](2026-12-24-qwen-acp-server.md) | [简体中文](2026-12-24-qwen-acp-server.zh-CN.md)

Status: implemented by the pull request that adds this document. It builds on [the protocol package](2026-12-24-acp-protocol-package.md) (#22256).

## Problem

`qwen serve` starts one `qwen --acp` child per workspace and talks to it over ACP plus a set of private methods and `_meta` fields. The new CLI in `packages/qwen` runs the Harness kernel's `AcpServer`, which knows only standard ACP. With `QWEN_CLI_ENTRY` pointing at the new entry, the daemon fails in this order:

1. The handshake is refused, because the child does not acknowledge the tool guard.
2. A session created with a caller-supplied id is refused, because the child picks its own id.
3. Closing a session fails, because `qwen/control/session/close` is unknown.

## Goals

- An unmodified `qwen serve` can start the new child, create a session, run a turn and close the session.
- A client that starts `qwen --acp` directly sees no change.

## Non-goals

- Every other private method. Each answers JSON-RPC `-32601`, which the protocol design defines as "not supported".
- Changes to the daemon, the bridge, the wire protocol or `packages/harness`.
- A `serve` command in the new CLI. [A later change](2026-12-24-qwen-serve-command.md) adds it.

## Design

`QwenAcpAppFramework` extends the kernel's `AcpAppFramework` and creates a `QwenAcpServer`, which extends the kernel's `AcpServer`. The framework factory loads them only in ACP mode. Code under `packages/qwen/src/acp` imports neither the old core nor `acp-bridge`. Method names come from `@qwen-code/acp-protocol`; the few `_meta` keys and environment variables it does not define yet sit in one file, `daemon-protocol.ts`.

### Handshake

The framework reads the private environment variables in its constructor and deletes them, before it starts any MCP server or hook that would inherit them.

- **Parent capability.** When `QWEN_CODE_PRIVATE_ACP_CAPABILITY` was set, `initialize` must carry the same value in `_meta`. A mismatch answers `-32602`, and the process then refuses every later attempt.
- **Capabilities.** The response names only what works: channel liveness, when the daemon asks for version 1, and the tool guard, when it is installed. Active-work heartbeats, retirement receipts, startup profiles and model route health are not echoed, so the daemon does not rely on them.

### Tool guard

The daemon requires the guard whenever no execution sandbox is pinned, which is the default. It uses the guard to keep a session's shell commands from changing Git repositories outside its working directory. Acknowledging it without implementing it would silently drop that protection, so the child implements it.

A built-in `PreToolUse` hook sends each `Bash`, `PowerShell` and `Monitor` call to `qwen/control/external_tool_guard/prepare` under the 0.x tool name and runs the call only on `allowed: true`.

- The kernel ignores a hook that throws or times out. The hook therefore turns every failure into a denial and gives up on the daemon after 30 seconds, before the kernel's own timeout.
- It is an internal hook, so `disableAllHooks` does not turn it off.
- It runs sequentially after user and project hooks and checks the command they produced.
- The kernel's shell keeps its directory between calls. The hook sends the directory the session or sub-agent started in and puts any later `cd` in front of the command, so the daemon judges it where it will run.
- `BashInput` types into a running terminal. The daemon cannot judge keystrokes, so the call is denied.
- An external guard provider must see every tool and sub-agent call. The hook does not send those, so with a provider attached the child does not acknowledge the guard and the daemon refuses to start it.

### Session ids

`session/new` reads `_meta['qwen-code/sessionId']`, requires an RFC UUID v1–v5 and lower-cases it. Errors keep the 0.x shapes: `-32602` with `errorKind: 'invalid_session_id'` and `httpStatus: 400`, or with `errorKind: 'session_id_conflict'`. An id conflicts when its session is live, is still being created, or has a transcript in the project. The kernel leaves this check to products: opening a live id would replace that session's state.

### Private methods

| Method                           | Behavior                                                                                                             |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `qwen/status/channel/ping`       | Validates `v` and `nonce` and returns them.                                                                          |
| `qwen/status/workspace/resource` | Returns `rssBytes` and `cpuPercent` since the previous poll. Omits `heap`, which the bridge reads as "not measured". |
| `qwen/control/session/close`     | Validates like the 0.x child and closes through the kernel. An unknown session counts as closed.                     |

[A later change](2026-12-24-qwen-serve-command.md#approval-mode) adds `qwen/control/session/approval_mode`.

Close accepts three conditions:

- `requireFlush` writes a durable checkpoint first. If that fails, the request fails and the session stays open.
- `onlyIfUnheld` on a live session answers `closed: false`, because the child cannot prove the session idle yet.
- A strict retirement answers `retirementUnavailable: true`.

The daemon sends the last two only to a child that negotiated the matching capability.

## Decisions

- **Guard as a hook, not a permission checker.** Registering a checker for `Bash` replaces the kernel's own checker. A hook runs in every permission mode and needs no kernel change.
- **No wrapping of `session/update` and no turn markers.** The bridge does not need either for ordinary turns.

## Known limits

- A hook from an installed plugin, or one a skill or agent registers for the session, runs after the guard. If it rewrites the command, the daemon has judged the earlier text. Closing this needs a kernel hook point right before execution.
- The same gap exists for a `PermissionRequest` hook that rewrites the command while approving it, and for shell commands embedded in a skill body, which the kernel runs without any `PreToolUse` hook.
- `drainTimeoutMs` is validated and applied as the upper bound on the **idle wait** before the pending shell-history flush on `session/close` (40% of the budget, max 5 seconds); the transcript write itself is not time-boxed. A failed or timed-out flush rejects `session/close` and leaves the session open, with any in-flight turn already cancelled. Separately, `session/prompt` rejects with `-32000` (`errorKind: 'session_busy'`) when a queued shell-history record cannot be flushed before that prompt. Other kernel transcript shutdown waits remain bounded by the kernel's own 5-second limit.
- The daemon's own duplicate check does not look at the new CLI's transcripts. Reusing the id of a closed session is refused by the child, and REST reports it as HTTP 500 instead of 409.
- The daemon's experimental paired engines also require an engine receipt on `session/new`, which the child does not send.
- `--experimental-lsp`, `--restore-ask-user-question` and `--openai-logging-dir`, which the daemon forwards when the matching option is on, are unknown to the new CLI. The new CLI's own `qwen serve` refuses them.
- Daemon features built on other private methods, such as MCP and skill status, session titles and restoring history in Web Shell, do not work yet.

## Validation

Unit tests cover the validation, error and refusal paths. An end-to-end test starts the built `qwen --acp` with a fake model, once as the daemon does and once as an editor does.

Acceptance:

- The requested session id is used; an invalid or duplicate id is refused.
- A turn completes and closing the session succeeds.
- A wrong parent capability fails the handshake.
- A private method that is not implemented answers `-32601`.
- A shell command the daemon denies, or cannot judge, does not run.
- A direct client gets the standard response without private fields.

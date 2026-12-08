# Opt-In Sub-Session Pre-Dispatch Preparation Handshake

[English](2026-12-06-sub-session-prepare-handshake.md) | [简体中文](2026-12-06-sub-session-prepare-handshake.zh-CN.md)

## Background

When a parent session calls `create_sub_session`, the daemon spawns a brand-new `childSessionId` and immediately dispatches its initial prompt before any external host client knows `childSessionId` exists. Hosts that attach session-scoped runtime MCP servers (for example browser automation or computer-use bridges isolated per session) need a deterministic window to provision those servers on `childSessionId` before turn 1 runs, without changing default behavior for clients that do not opt in.

## Design

- **Zero-overhead opt-in**: Only parent sessions whose authoritative owner explicitly registers via `POST /session/:id/sub-session-prepare` (or ACP `_qwen/session/sub_session_prepare/enable`) pause between child spawn and initial prompt dispatch. Unregistered callers, reused follow-up sessions, and standalone sessions skip the handshake completely.
- **Handshake state machine**:
  1. `createSubSessionLauncher` spawns `childSessionId`, then calls `subSessionPrepare.prepare(...)`.
  2. The coordinator emits a `sub_session_prepare` control event on the parent session's live event stream containing `{ sessionId, requestId, parentSessionId, childSessionId, workspaceCwd, parentWorkspaceCwd }`.
  3. The parent owner provisions session-scoped runtime MCP servers on `childSessionId` via `POST /session/:id/mcp/servers` (or workspace-qualified `/workspaces/:workspace/session/:id/mcp/servers`, or ACP `_qwen/session/mcp/servers/add`). Both HTTP and ACP authorize either a client registered on `childSessionId` or the authoritative owner of `parentSessionId` (including cross-workspace child sessions).
  4. The parent owner acknowledges via `POST /session/:id/sub-session-prepare/:requestId` (or ACP `_qwen/session/sub_session_prepare/ack`) with `action: 'ready'` or `action: 'abort'`.
  5. On `ready`, turn 1 dispatches immediately. On `abort`, timeout, client detach, stream disconnect, `unregister`, or workspace close, the handshake fails closed and the launcher rolls back the newly spawned `childSessionId`.
- **Rollback cleanup**: When a rolled-back child session closes via `killSession` or `closeSession`, child-side `sessionClose` -> `Config.shutdown()` authoritatively tears down all session-scoped runtime MCP servers attached to that child, while a definitively refused `sessionClose` leaves the live child session and its `Config` untouched.
- **Vacant-owner reconnect**: When the authoritative owner detaches, `lastDepartedOwnerClientId` is recorded so the reconnecting owner (or sole reconnecting client) can reclaim vacant ownership on `resumeSession`, while never stealing ownership from a still-connected live owner.
  Preparation stays enabled on the parent session across detach. Each new handshake uses the current authoritative owner and requires a live owner stream. Pending work tied to the departed client is canceled.
  A daemon attachment that restores a session for a follow-up prompt or completion notification neither claims ownership nor counts as an observer when a client reclaims vacant ownership.
- **SDK & Transport parity**: `DaemonClient` exposes `addSessionRuntimeMcpServer`, `removeSessionRuntimeMcpServer`, `enableSubSessionPrepare`, `disableSubSessionPrepare`, and `acknowledgeSubSessionPrepare` across both HTTP and ACP transports.

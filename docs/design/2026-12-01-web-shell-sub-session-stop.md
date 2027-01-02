# Stop a sub-session from the Web Shell task pane

[English](2026-12-01-web-shell-sub-session-stop.md) | [简体中文](2026-12-01-web-shell-sub-session-stop.zh-CN.md)

Status: implemented and verified with focused unit tests and a mock-daemon Chromium acceptance test on 2026-12-01. Broader checks are recorded in the pull request validation section.

## Problem

The right-hand task pane can display a running child started by `create_sub_session`, but it has no visible stop control. The page-level Escape handler only cancels the parent session, so Escape does not reliably stop a child displayed beside the parent conversation. Touch users have no equivalent key at all.

## Current state

- `useEnvironmentSubSessions` exposes the current `DaemonSessionSubSessionTaskStatus` snapshot, including `running`, terminal states, and `waitingForInput`.
- The right-hand `session` tab already keeps the target session id and mounts `SessionPanel` with its own provider and transcript.
- `DaemonClient.cancel(sessionId)` already calls `POST /session/:id/cancel`. The existing route cancels that session without deleting it.
- The App-level `sessionActions.cancel()` belongs to the parent session and must not be reused for the child.
- The pane is read-only. Existing `/send --session-id` and `create_sub_session` follow-ups target the same child session without adding a composer to the pane. Its status line normally renders the Esc cancel hint, so the read-only pane must suppress that hint while page-level Escape continues to target the parent.

## Goals and non-goals

Goals:

- Put a visible Stop button in the panel header while the displayed child has a running task, including when `waitingForInput` is true.
- Cancel only the displayed child. The parent and sibling children continue independently.
- Keep the tab and transcript mounted. The existing task-event and polling path updates the running state and allows existing follow-up flows.

Non-goals:

- No new daemon route, SDK method, capability, protocol field, or task type.
- No parent-level cancellation and no iteration over sibling tasks.
- No inline reply composer in the read-only pane and no change to transcript persistence.
- No optimistic terminal state. The daemon snapshot remains authoritative.

## Design

`App.tsx` passes the retained `subSessions.tasks` snapshot along with the shared `subSessions.props.onCancelSubSession` handler and `subSessions.props.cancellingSubSessionIds` pending set through `artifactPanelSharedProps` — not `currentTasks`, which is `undefined` while a tasks refresh is in flight and would unmount the Stop button. `ArtifactPanel.tsx` uses `useSubSessionStop` to match a local `session` tab (`kind === 'session'` with no `remote` target) by `sessionId`, not by completion task id, because one child session can have multiple follow-up task ids. Tasks with a `daemonLink` are skipped because their `sessionId` belongs to that linked daemon, not the page client.

When a matching task has `status === 'running'` and `onCancelSubSession` is available, the header shows the shared `Button` labeled with the existing `tasks.action.stop` text. Waiting for a permission or question does not hide the button because the task is still running.

Clicking Stop invokes the shared `onCancelSubSession(activeTask)` from `useEnvironmentSubSessions`, which posts `client.cancel(sessionId, undefined, { cancelReason: 'user' })`. The handler never calls the parent's `sessionActions.cancel()` and never closes the tab. Sharing `cancellingSubSessionIds` and `onCancelSubSession` with the composer task chips and environment fleet panel keeps pending state synchronized across all surfaces, deduplicates concurrent clicks per session without affecting siblings, triggers an immediate task snapshot refresh (`cancelRefreshNonce`) on success, reports failures through the unified `subSessionFleet.stopFailed` toast, leaves the transcript open, and permits retry.

`ChatPane` passes `cancelHint={!readOnly}` to `StreamingStatus`. The read-only child pane therefore omits the `esc to cancel` hint even when its session has an active prompt; the parent composer's hint and two-press Escape cancellation are unchanged.

After cancellation, `cancelRefreshNonce`, `sub_session_task_changed`, and the existing slow poll refresh the snapshot. A terminal or missing running task removes the button. No local terminal status is invented.

## Contract for queued follow-ups

`/send --session-id` and `create_sub_session` with a `sessionId` return once the follow-up is queued, and the task snapshot reports it as running from that moment even while it waits behind the target session's current turn. Stop is session-scoped: it ends the displayed child session's current turn through `POST /session/:id/cancel`. If the recorded task is still queued, that cancel does not withdraw it, and the follow-up runs afterwards.

The task snapshot carries no prompt id, so the pane cannot yet tell "this launch is the current turn" apart from "this launch is still queued". Prompt-scoped Stop (checking the current turn's prompt id before offering Stop, and withdrawing a queued prompt through the prompt-level delete route) needs a task-level prompt id in the launch response; that contract is a separate change. Until then this is the documented behavior: Stop stops what the session is running now, not necessarily the queued follow-up that opened the pane.

## Constraints and risks

- Cancellation is session-granular even though display snapshots contain task ids. Matching by session id is therefore required.
- The cancel route accepts a request before the child's terminal snapshot necessarily arrives. A short interval with a running snapshot is valid and must not be rewritten by the client.
- A failed request does not prove the child was not cancelled. The next authoritative snapshot decides the displayed state.
- Stop is session-scoped, so cancelling the current turn never withdraws a queued follow-up. The contract above documents this; the client does not fall back to prompt-level cancellation.
- Follow-up support means the existing `/send --session-id` and `create_sub_session` paths remain usable. This change does not add inline editing to `SessionPanel`.

## Validation

- Component regressions: target-only cancellation, sibling independence, per-session pending isolation in both orders, `waitingForInput`, duplicate-click prevention, terminal and missing snapshots, remote and linked-daemon exclusions, non-session tabs carrying a matching `sessionId`, failure reporting, retry availability, transcript preservation, and the read-only Escape hint suppression.
- App wiring: a real `subSessions` snapshot reaches the right panel and its chip opens `session:<child-id>` without invoking parent cancellation.
- Existing `ArtifactPanel` coverage remains intact. TypeScript, production build, and focused Web Shell checks run on the final tree.
- The manual browser plan is in `.qwen/e2e-tests/2026-12-01-web-shell-sub-session-stop.md`. It uses two children and checks that only the selected child stops.

## Acceptance criteria

- A local running child has a visible header Stop button; a terminal, unknown, remote, or linked-daemon child does not.
- The read-only child pane does not render the Esc cancel hint that belongs to the parent session.
- Stop requests only `POST /session/<displayed-child>/cancel` through the existing client.
- The parent and sibling children receive no cancel call.
- The child tab and transcript remain available after success or failure, and existing follow-up paths can target the same session.
- A later authoritative terminal snapshot removes the running control without a client-side fabricated state transition.

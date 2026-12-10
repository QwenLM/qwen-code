# Stop a sub-session from the Web Shell task pane

[English](2026-12-01-web-shell-sub-session-stop.md) | [简体中文](2026-12-01-web-shell-sub-session-stop.zh-CN.md)

Status: implemented and verified with focused unit tests and a mock-daemon Chromium acceptance test on 2026-12-01. Broader checks are recorded in the pull request validation section.

## Problem

The right-hand task pane can display a running child started by `create_sub_session`, but it has no visible stop control. Escape belongs to whichever session has keyboard focus, so it cannot reliably cancel the child displayed beside the parent conversation. Touch users have no equivalent key at all.

## Current state

- `useSubSessionTasks` already receives live `DaemonSessionSubSessionTaskStatus` snapshots, including `running`, terminal states, and `waitingForInput`.
- The right-hand `session` tab already keeps the target session id and mounts `SessionPanel` with its own provider and transcript.
- `DaemonClient.cancel(sessionId)` already calls `POST /session/:id/cancel`. The existing route cancels that session without deleting it.
- The App-level `sessionActions.cancel()` belongs to the parent session and must not be reused for the child.
- The pane is read-only. Existing `/send --session-id` and `create_sub_session` follow-ups target the same child session without adding a composer to the pane.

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

`App.tsx` passes the existing `subSessionTasks` snapshot through `artifactPanelSharedProps`. `ArtifactPanel.tsx` matches the active `session` tab by `sessionId`, not by completion task id, because one child session can have multiple follow-up task ids.

When a matching task has `status === 'running'`, the header shows the shared `Button` labeled with the existing `tasks.action.stop` text. Waiting for a permission or question does not hide the button because the task is still running.

Clicking Stop captures the active tab's `sessionId` and awaits `workspace.client.cancel(sessionId)`. The handler never calls the parent's `sessionActions.cancel()` and never closes the tab. A session-scoped pending value disables only that child's button while its request is in flight. Switching tabs does not cancel a different child or leak the pending disabled state to it. A failure is reported through the existing `onError` callback with `tasks.cancelFailed`, leaves the transcript open, and permits retry.

After cancellation, `sub_session_task_changed` and the existing slow poll refresh the snapshot. A terminal or missing running task removes the button. No local terminal status is invented.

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

- Component regressions: target-only cancellation, sibling independence, `waitingForInput`, duplicate-click prevention, terminal and missing snapshots, tab switching during an in-flight request, failure reporting, retry availability, and transcript preservation.
- App wiring: a real `subSessions` snapshot reaches the right panel and its chip opens `session:<child-id>` without invoking parent cancellation.
- Existing `ArtifactPanel` coverage remains intact. TypeScript, production build, and focused Web Shell checks run on the final tree.
- The manual browser plan is in `.qwen/e2e-tests/2026-12-01-web-shell-sub-session-stop.md`. It uses two children and checks that only the selected child stops.

## Acceptance criteria

- A running child has a visible header Stop button; a terminal or unknown child does not.
- Stop requests only `POST /session/<displayed-child>/cancel` through the existing client.
- The parent and sibling children receive no cancel call.
- The child tab and transcript remain available after success or failure, and existing follow-up paths can target the same session.
- A later authoritative terminal snapshot removes the running control without a client-side fabricated state transition.

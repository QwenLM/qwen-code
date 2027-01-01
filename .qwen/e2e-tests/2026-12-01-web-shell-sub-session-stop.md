# Web Shell sub-session Stop

## Scenario

In a Web Shell session with `session_sub_session_send`, start two children with `create_sub_session` in `completion: "sent"` mode. Open the first running child in the right-hand task pane. Keep the parent turn and the second child active.

## Checks

- The first child's panel header shows Stop while its task is running, including while `waitingForInput` is true. A terminal, unknown, remote, or linked-daemon task has no Stop button.
- The read-only child pane omits the `esc to cancel` hint while the parent composer keeps its Escape behavior.
- Click Stop once. The request goes only to `POST /session/child-1/cancel`; no cancel request goes to the parent or `child-2`.
- While the first request is pending, its button is disabled. Switch to `child-2`: its Stop remains independently available and targets only `child-2`.
- After the daemon publishes `cancelled` for `child-1`, its Stop disappears. The first tab stays open with the existing transcript, and the second child remains running.
- Send an existing `/send --session-id child-1 ...` follow-up. The same child accepts it without changing the parent transcript or creating a new session.
- If cancel fails, the panel surfaces the unified sub-session stop error toast, keeps the transcript open, and re-enables Stop for retry.

## Automated evidence

- `packages/web-shell/client/components/artifacts/ArtifactPanel.sub-session-stop.test.tsx`: focused sub-session cases covering target identity, sibling independence, per-session pending state, waiting state, terminal and missing snapshots, remote and linked-daemon exclusions, non-session tabs, running follow-ups, and transcript retention.
- `packages/web-shell/client/components/artifacts/SessionPanel.test.tsx`, `StreamingStatus.test.tsx`, and `ChatPane.test.tsx`: `SessionPanel` mounts `ChatPane` read-only, the read-only pane disables the cancel hint, and its status line omits the Esc cancel control.
- `packages/web-shell/client/AppSubSessions.stop-wiring.test.tsx`: the real `useEnvironmentSubSessions` snapshot, `onCancelSubSession` handler, and `cancellingSubSessionIds` reach `ArtifactPanel` and stay synchronized with composer fleet controls across reverse-order settlement, immediate refresh, and error retry without parent cancellation.
- `packages/web-shell/client/e2e/web-shell.sub-session-stop.spec.ts`: mock-daemon Chromium acceptance around two children in `running`, one with `waitingForInput`; the test clicks only `child-1`, verifies the actual cancel URL and 204 response, publishes the terminal snapshot, and checks the remaining sibling chip and retained tab. The mock gates sub-session fields on the same query flags as the daemon.

## Manual/browser boundary

A baseline dry-run against the global `qwen` CLI is not applicable: this is a Web Shell surface and the CLI TUI does not render the right-hand task pane. Do not claim a real two-model delegation unless that run actually occurred. A mock-daemon browser run and a live-model run are separate evidence categories.

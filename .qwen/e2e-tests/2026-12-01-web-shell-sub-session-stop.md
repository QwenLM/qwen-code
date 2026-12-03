# Web Shell sub-session Stop

## Scenario

In a Web Shell session with `session_sub_session_send`, start two children with `create_sub_session` in `completion: "sent"` mode. Open the first running child in the right-hand task pane. Keep the parent turn and the second child active.

## Checks

- The first child's panel header shows Stop while its task is running, including while `waitingForInput` is true. A terminal or unknown task has no Stop button.
- Click Stop once. The request goes only to `POST /session/child-1/cancel`; no cancel request goes to the parent or `child-2`.
- While the first request is pending, its button is disabled. Switch to `child-2`: its Stop remains independently available and targets only `child-2`.
- After the daemon publishes `cancelled` for `child-1`, its Stop disappears. The first tab stays open with the existing transcript, and the second child remains running.
- Send an existing `/send --session-id child-1 ...` follow-up. The same child accepts it without changing the parent transcript or creating a new session.
- If cancel fails, the panel reports the existing cancellation error, keeps the transcript open, and re-enables Stop for retry.

## Automated evidence

- `packages/web-shell/client/components/artifacts/ArtifactPanel.test.tsx`: five focused sub-session cases covering target identity, sibling independence, waiting state, duplicate clicks, terminal and missing snapshots, tab switching, errors, and transcript retention.
- `packages/web-shell/client/App.test.tsx`: the real `subSessions` snapshot reaches `ArtifactPanel` and opens the matching `session:<child-id>` tab without parent cancellation.
- `packages/web-shell/client/e2e/web-shell.sub-session-stop.spec.ts`: mock-daemon Chromium acceptance passed on 2026-12-01. Two children start in `running`, one with `waitingForInput`; the test clicks only `child-1`, verifies the actual cancel URL, publishes the terminal snapshot, and checks the remaining sibling chip and retained tab.

## Manual/browser boundary

A baseline dry-run against the global `qwen` CLI is not applicable: this is a Web Shell surface and the CLI TUI does not render the right-hand task pane. Do not claim a real two-model delegation unless that run actually occurred. A mock-daemon browser run and a live-model run are separate evidence categories.

# Web Shell side-task status

[English](web-shell-side-task-status.md) | [简体中文](web-shell-side-task-status.zh-CN.md)

## Problem and scope

The side-task menu shows titles and times. Every side-task tab uses the same icon. Neither tells users which child needs a decision. The main sidebar filters these children out of its default list. Its parent row and archive eligibility cannot stand in for child activity.

## Design

- `App.tsx` passes daemon availability. The sidebar can own live-state even when the App poll list is empty. `ArtifactPanel` reads the catalog store without starting a query. Join only the current parent's rows and tabs by workspace and child ID. Use the live map, not volatile fields cached by a one-shot list. Missing coverage or a missing child means no snapshot status.
- Reuse the sidebar resolver, glyphs and localized labels for approval, question, background work, retry, running and error. Include the status in the tab's display title because the shell hides the icon from assistive technology. Keep persisted titles unchanged.
- Only the mounted `SideTaskPanel` can report its connection's prompt, pending interaction and settlement, including a reconnect replay for that child. Ignore settlements for queued prompts that never became the active turn. Clear transient overrides on disconnect, a new turn or owner change. Cancellation shows no outcome while the panel is mounted and suppresses an inferred Finished state until new active work appears or the panel is destroyed. A completed turn is not inferred from a timestamp, archive permission or initial idle. For other children follow the sidebar's observed prompt-to-idle transition with explicit non-error evidence; finished means no longer running, not verified success.
- The observation map is workspace-scoped for the mounted panel, so switching parents does not discard Finished. Closing or remounting the panel starts without history.

## Constraints and risks

No extra polling, connections, persistence, sorting or changes to catalog requests, failure handling, creation, sending, references or archiving. Background updates have the existing live-state latency. An unsupported host can leave a row undecorated, and a missing field is not explicit non-error evidence. Do not retain disconnected panel observations as a second history across unmounts.

## Acceptance and open questions

Test status precedence, unknown and stale states, parent switches, accessible names and unchanged actions. Exercise the menu and tabs in Chromium at desktop and narrow widths in light and dark themes. No open protocol decisions.

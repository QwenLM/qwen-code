# Reading a recent session during a switch

[English](web-shell-session-snapshots.md) | [简体中文](web-shell-session-snapshots.zh-CN.md)

## Problem and scope

Switching sessions detaches the old stream and clears the transcript. Even a
warm daemon attachment leaves the reader looking at a skeleton until history
arrives. Opening the conversation again also loses the reading position.

Keep a small preview in the main Web Shell chat. Leave the daemon, SDK, page
size, session ownership, split panes and embedded transcript API unchanged.
A switch still performs its normal load and subscribes to one active stream.

## Design

- Keep up to five recent conversations in memory in the mounted app. Scope
  entries to the daemon and credentials, workspace and session. Drop the least
  recently used entries above an estimated 8 MiB total and skip previews
  larger than 2 MiB. Discard revoked, deleted or invalidated data.
- On departure, save the last 16 projected messages when following the tail.
  For a reader further up, keep up to 24 messages starting four before the
  first visible message, plus its offset. Save explicit turn folds in both
  cases. Small windows limit the rendering work on the first frame.
- During restoration, show only the target's preview in a read-only message
  list. Keep cached data out of the live store, host notifications, approval
  controls and MCP App runtimes. Draft editing remains available. Submission
  waits for the real session. Cold visits keep the existing loading UI.
- Replace the preview with authoritative history, including an empty history.
  Match the saved row by persisted identity across replay. If that record
  predates the restored window, keep the preview while requesting up to five
  older pages through normal pagination. Respect new scroll input during
  alignment. Show the latest output if the old anchor is unavailable.
  A transient load failure keeps the preview readable and offers retry.

In the Web Shell client, `App.tsx` owns the visit through `useRecentSession.ts`.
`MessageList.tsx` and `session-reading.ts` capture and restore positions.
`SessionPreview.tsx` isolates the temporary list from live callbacks.
The transcript build uses a stub to keep session switching out of exported
HTML documents.

## Verification

Delay a load and switch A → B → A in Chromium. A warm return should show
the right conversation before the response with no skeleton. Target a median
under 50 ms from click to visible reply on the local 120-turn fixture. Check
a scrolled reader, a growing conversation, rapid switches, a pending first
send and approval, retry, access loss, workspace isolation and eviction.

## Follow-up

Measure representative deployments before tuning the window and byte limits.
Conditional restoration and reducing the initial page are separate work.

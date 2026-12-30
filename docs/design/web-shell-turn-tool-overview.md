# Daemon turn tool overview (E2)

[English](web-shell-turn-tool-overview.md) | [简体中文](web-shell-turn-tool-overview.zh-CN.md)

## Problem and scope

The turn header already shows activities, usage and duration. Finding an unsuccessful call still requires expanding steps or searching the session trajectory. Add results to completed multi-call turns in Daemon chat only. Leave grouping, E1 details and focus, Managed, exports and the trajectory viewer unchanged.

## Design

Render `TurnToolOverview` beside the collapse control in `MessageList`, outside the button and behind interactive build guards. Use the existing turn projection, not a session scan. Count loaded top-level calls only, never descend into subtools, separate cancellations from failures and suppress unsettled turns. Label counts as loaded rather than inferring completeness. Do not combine independent background exchanges.

`LiveTranscriptSections` provides the existing `trajectoryOpenFromChat` callback only when the transcript, source and trajectory sessions agree and loading is over. Locate the first call or the first failure or cancellation by producer ID and occurrence records. Without records, show text. In `trajectory-links`, require a unique record match for these jumps only; preserve ID fallback for existing links. Do not retain selections, fetch data for the summary or introduce a panel. Opening Trajectory uses its normal loading behavior.

## Acceptance and risks

Verify adjacent turns, reused IDs, missing history, child calls, live states and session changes. Check keyboard and touch navigation without toggling steps, wrapping on narrow screens, light/dark contrast and unchanged export JS size. No open questions.

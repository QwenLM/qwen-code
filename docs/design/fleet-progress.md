# Sub-session task activity

[English](fleet-progress.md) | [简体中文](fleet-progress.zh-CN.md)

## Problem and scope

The environment panel labels every input wait as an answer and exposes tracking health only as an attribute. Show the latest evidenced event and the reason for waiting without opening a child. No new entry points, acknowledgements (#22958), batch sends, polling, model calls or managed-host dependencies. See the parent [sub-session environment panel](web-shell/web-shell-environment-sub-sessions.md) design for the surrounding listing and entry model.

## Decisions

In `sub-session-fleet-model.ts`, use only a local catalog match on session and workspace. Follow live summary updates for local workspaces without letting an older live watermark move a newer catalog time backwards. All task and summary timestamps come from the daemon clock; never clamp them against the browser clock, because clock skew on a remote daemon would hide valid evidence. For running tasks show finite `recencyAt` (latest turn start) not earlier than `startTime`, otherwise label `startTime` as start. For settled completed, failed or cancelled tasks use a finite `endTime` not earlier than `startTime`. `unknown` (lost contact) and `interrupted` may still be running: their recorded time is only when tracking stopped or recovery ran, so label `startTime` as start rather than claiming an end. A first-turn observer timeout, incomplete stream, or subscription failure is marked lost contact unless the foreground first-turn wait already confirmed the turn's outcome or a dispatch failure, and linked-daemon settled events carry that optional flag; genuine turn errors remain failed. Never turn runtime, maintenance writes or silence into progress. Catalog data can lag; it cannot override task state.

Share `SubSessionProgress.tsx` between `SubSessionFleetPanel.tsx` and the existing `ComposerTaskChips.tsx` popover. Keep the waiting status compact. Only refine `waitingForInput` for running tasks with explicit permission or question flags; show both if present. Show `trackingStatus: no-progress` only while running. Leave reconnecting (`lost-contact`) to #22958 so it is not repeated. Wrap details below controls. No transcript, interaction payload, goal or error text.

## Acceptance and open questions

Check desktop and phone layouts, both tracking states, absent or invalid times, remote and workspace collisions, stale flags after settlement, and that lost-contact/interrupted observation times never read as ends. Preserve stop, open and filter behavior. Verify the managed-host build. No open questions; per-tool activity would need separate evidence.

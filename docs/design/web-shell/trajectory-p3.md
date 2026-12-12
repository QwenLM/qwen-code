# Trajectory P3

[English](trajectory-p3.md) | [简体中文](trajectory-p3.zh-CN.md)

## Problem and scope

Chat and Trajectory independently project bounded history. A local block ordinal can point to a different record. Connect the active conversation only, on explicit clicks. Do not fetch extra pages, synchronize scrolling, change the protocol or redesign the summary.

## Design

- App scopes chat actions to the primary transcript and routes a one-shot target to the matching ArtifactPanel tab. TrajectoryPanel uses the existing virtual selection and reveal path. TrajectoryDetail returns through the chat list handle. Use call IDs or role and persistent source record IDs, never text or position. Report missing, ambiguous and foreign targets instead of guessing. A tool jump highlights its containing chat row.
- Reuse tool-call-content and DiffView, emphasize commands, diffs, paths and search patterns, and keep bounded, expandable raw JSON. Missing is not zero, null or empty output. Use the window message catalogs.
- In tool details show connected groups of positive recorded intervals within one turn and parent. Sort by start; touching endpoints do not overlap. Wall time is last end minus first start. Partial windows only describe loaded members.

## Acceptance and risks

Vitest checks identity, overlap and details. Chromium must open and select from chat and return to chat. Switching sessions must not replay a jump. Older sessions without durable IDs can remain unlocatable. No open questions.

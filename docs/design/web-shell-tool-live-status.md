# Web Shell live tool summary (A2)

[English](web-shell-tool-live-status.md) | [简体中文](web-shell-tool-live-status.zh-CN.md)

## Problem and scope

`ToolGroup.tsx` treats pending as running and lets streaming Thinking hide foreground work, including `LiveCommandSummary`. Change interactive collapsed summaries only. Preserve approval, host overrides, transcript, expanded and completed groups. No parallel detail (D2), exception treatment (B2) or long-running feedback (A3).

## Decision

Prefer foreground activity to Thinking; keep thoughts available on expansion. Reuse Shell and Agent presentations and the question prompt. For one ordinary foreground call, even among completed siblings, show a localized waiting or running label with its existing action. Keep multiple active actions together without attributing one timer to the group. Use independent live tool keys in the live catalog and a scoped style so long actions truncate before status or time.

Only running/in_progress with a finite positive A1 `startTime` no later than now can show elapsed seconds. This is live elapsed (possibly since observation), not terminal duration. Never infer execution from time, count pending time separately, or tick ended, cancelled or background calls. Isolate `useSharedNow` in the elapsed leaf; add no polling.

Guard live labels inside the summary as well as at its caller. The static build cannot eliminate a branch based on a React prop alone. Compare the built document renderer with A1: neither live label key may remain, and the JS size must not increase.

## Acceptance and open questions

Verify state transitions, invalid times, thought precedence, timer cleanup, special cases and localization with focused tests. Check desktop and narrow Chromium for readable status, advancing time and expansion. No open questions.

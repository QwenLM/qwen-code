# Background shell health above the composer

[English](running-commands-health.md) | [简体中文](running-commands-health.zh-CN.md)

## Problem and scope

A foreground `sleep` can dominate the transcript while the build is only a shell count. Keep current-session work visible without claiming that a wait belongs to it. Leave chip actions, lists and stop controls (#20454), transcript rendering, custom footers and other sessions alone.

## Design

- `App` places `RunningShellHealth` next to the existing composer task slot. Use the same session tasks as `ComposerTaskChips`, one line per running shell in snapshot order, with bounded scrolling for parallel work. Prefer the task description and show elapsed time from daemon `runtimeMs` plus local time since that `runtimeMs` value was accepted. Re-anchor only when `runtimeMs` changes, so conditional 304 snapshots that reuse the previous value do not reset the clock; never subtract client and server wall clocks.
- `useBackgroundTasks` records receipt on accepted snapshots only. Hide the summary on disconnect, owner change, terminal or missing tasks, or after 10 seconds without refresh (three missed 3-second intervals, including intentional pauses). The shared UI clock makes no requests.
- Reuse #20457: `ShellTaskDetail` shares only output age and cumulative CPU samples through an app-local channel. Match response session and task IDs, never descriptions, proximity or a foreground command. Use distinct process samples for CPU changes; an exact server probe-cache hit repeats both the probe and CPU, so it keeps the previous idle verdict instead of flipping. Suppress stale evidence after 10 seconds. An empty log is not an output event. Without an open detail there may be no evidence; never infer a hang. Use the existing interactive task catalog for all five languages.

## Acceptance and open questions

Check foreground waiting, parallel and terminal snapshots, session isolation, missing and stale data, no new runtime traffic, and readable desktop and narrow layouts with unit tests and Chromium. No open protocol questions; always-on telemetry would require a separate snapshot change.

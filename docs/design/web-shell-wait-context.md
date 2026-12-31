# Web Shell timed wait context

[English](web-shell-wait-context.md) | [简体中文](web-shell-wait-context.zh-CN.md)

## Problem and scope

A collapsed foreground `sleep` measures a delay, not completion of a concurrent build. Keep the bar, label the remaining wait explicitly and add context without changing execution, estimating completion or exposing output.

## Design

`LiveCommandSummary` uses `shellDetailsContext` in the current pane. A single explicit `bg_*` in the displayed reason selects that background shell, including terminal status. Never infer identity from time or names. Otherwise label concurrent activity as session background, summarizing multiple running shells by count. Suppress ambiguous or missing explicit targets. Use the existing command summary, not raw arguments.

Sample output age for one running shell on task snapshot updates, not on clock ticks. Ignore mismatched or stale replies, unavailable data and empty output. Do not render log text or infer failure from silence. Hide running activity after 10 seconds without a fresh snapshot, including when the tasks panel pauses polling. Skip context for truncated reasons. No new polling timer. The transcript build substitutes an empty `LiveCommandSummary` because static exports never show live commands. A task detail link inside the existing disclosure button is out of scope.

## Recursive builds

For `npm run build` and pnpm builds, reuse the runtime sample with a bounded tail. Require the first sample to include the output start, then align later windows by matching the confirmed text rather than byte offsets: the runtime trims trailing whitespace and strips control characters, so byte offsets do not stay aligned. A byte count snapshotted before the tail read can lag; correct the window end from the bytes that actually left the window, keeping a bounded end slack when stripped characters could hide part of that lag. Because the byte snapshot and tail read are not atomic, a large snapshot skew combined with periodic repeated lines can still mask a small gap; the text overlap remains the continuity check. Count distinct started packages with `build: Done` under one `Scope: 42 of 44 workspace projects` (42 selected, not 44). A fresh workspace may run pnpm's implicit install first and print `Scope: all N workspace projects`; accept it only when N matches the workspace count. A workspace without a root project prints `Scope: all N` for a build that selects every project and still emits per-package events; adopt it only when those events appear without an `X of Y` scope. Single-project selections use the plain `$ command` reporter and emit no per-package events, so an install preamble alone never yields a count. A trailing `build: Done` line counts once for a started package even when its final newline was trimmed, without entering the confirmed set until a newline follows. This measures selected packages, not duration or shell success. Counts rely on pnpm's per-package reporter lines; package output that imitates those lines is indistinguishable in the captured tail. Never display paths or log text. Drop progress on gaps, invalid counts, ambiguous scopes, failures or task changes.

Only an explicit match switches the bar to package completion. Keep the wait countdown and label the package count. For a single unlinked background shell show counts only on the session background line. Otherwise retain the original wait display.

## Acceptance

Check split lines, duplicate events, rolling tails, missing bytes, ID changes and fallback. Compare explicit and unlinked builds in Chromium.

Check the collapsed group with no tasks, one and multiple background shells, explicit IDs, terminal transitions and late responses. Check six locales, narrow layout and expansion. A wait without task data must still count down. No open decisions.

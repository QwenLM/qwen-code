# Web Shell timed wait context

[English](web-shell-wait-context.md) | [简体中文](web-shell-wait-context.zh-CN.md)

## Problem and scope

A collapsed foreground `sleep` measures a delay, not completion of a concurrent build. Keep the bar, label the remaining wait explicitly and add context without changing execution, estimating completion or exposing output.

## Design

`LiveCommandSummary` uses `shellDetailsContext` in the current pane. A single explicit `bg_*` in the displayed reason selects that background shell, including terminal status. Never infer identity from time or names. Otherwise label concurrent activity as session background, summarizing multiple running shells by count. Suppress ambiguous or missing explicit targets. Use the existing command summary, not raw arguments.

Sample output age for one running shell on task snapshot updates, not on clock ticks. Ignore mismatched or stale replies, unavailable data and empty output. Do not render log text or infer failure from silence. Hide running activity after 10 seconds without a fresh snapshot, including when the tasks panel pauses polling. Skip context for truncated reasons. No new polling timer. The transcript build substitutes an empty `LiveCommandSummary` because static exports never show live commands. A task detail link inside the existing disclosure button is out of scope.

## Recursive builds

For `npm run build` and pnpm builds, including common wrappers such as `timeout`, leading assignments, `cd … &&`, pnpm `--filter`, and trailing non-chaining arguments, reuse the bounded runtime tail. Reject chained or piped commands. The first sample must include the start of the output. The runtime strips control characters and trims trailing whitespace, so align later samples by matching confirmed text. Reject lines containing lone CR or Unicode line separators without regex backtracking. Require both the byte ranges and the text to overlap by at least 128 bytes, or all confirmed bytes if fewer are available.

The daemon can report a byte count that predates the tail read. Use the visible bytes that entered and left the window to establish a lower bound on its end. Exclude leading whitespace from the newly observed suffix because the previous sample may have trimmed it. Stripped bytes never extend the window on their own. Large snapshot skew combined with periodic logs can still mask a small gap.

Under one `Scope: 42 of 44 workspace projects`, count distinct started packages with `build: Done`. The scope count bounds how many packages may start and validates the log, while the displayed denominator is the number of started packages: filter-selected projects without a `build` script never emit events and must not keep the fraction below 100%. A fresh workspace may run pnpm's implicit install first and print `Scope: all N workspace projects`; accept it only when N matches the workspace count. A workspace without a root project prints `Scope: all N` for a build that selects every project and still emits per-package events; adopt it only when those events appear without an `X of Y` scope. Single-project selections use the plain `$ command` reporter and emit no per-package events, so an install preamble alone never yields a count. A trailing `build: Done` line counts once for a started package even when its final newline was trimmed, without entering the confirmed set until a newline follows. Count a valid trailing start once, including the first silent package (0/1). Apply the same checks to trailing and confirmed events. If a new start exceeds the scope, a finished package restarts or a completion has no matching start, hide progress immediately. Recheck the last line if it grows before a newline confirms it. This measures completed started packages, not duration or shell success. Counts rely on pnpm's per-package reporter lines; package output that imitates those lines is indistinguishable in the captured tail. Never display paths or log text. Drop progress on gaps, invalid counts, ambiguous scopes, failures or task changes.

Only an explicit match switches the bar to package completion. Keep the wait countdown and label the package count. For a single unlinked background shell show counts only on the session background line. Otherwise retain the original wait display.

## Acceptance

Check Unicode package directories, skipped projects without build scripts, wrapped or filtered build commands, untrusted line separators, split lines, duplicate events, rolling tails, missing bytes between repeated warnings, ID changes and fallback. Compare explicit and unlinked builds in Chromium.

Check the collapsed group with no tasks, one and multiple background shells, explicit IDs, terminal transitions and late responses. Check six locales, narrow layout and expansion. A wait without task data must still count down. No open decisions.

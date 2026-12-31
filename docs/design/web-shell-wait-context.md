# Web Shell timed wait context

[English](web-shell-wait-context.md) | [简体中文](web-shell-wait-context.zh-CN.md)

## Problem and scope

A collapsed foreground `sleep` measures a delay, not completion of a concurrent build. Keep the bar, label the remaining wait explicitly and add context without changing execution, estimating completion or exposing output.

## Design

`LiveCommandSummary` uses `shellDetailsContext` in the current pane. A single explicit `bg_*` in the displayed reason selects that background shell, including terminal status. Never infer identity from time or names. Otherwise label concurrent activity as session background, summarizing multiple running shells by count. Suppress ambiguous or missing explicit targets. Use the existing command summary, not raw arguments.

Sample output age for one running shell on task snapshot updates, not on clock ticks. Ignore mismatched or stale replies, unavailable data and empty output. Do not render log text or infer failure from silence. Hide running activity after 10 seconds without a fresh snapshot, including when the tasks panel pauses polling. Skip context for truncated reasons. No new polling timer. The transcript build substitutes an empty `LiveCommandSummary` because static exports never show live commands. A task detail link inside the existing disclosure button is out of scope.

## Recursive builds

For `npm run build` and pnpm builds, reuse the runtime sample with a bounded tail. Start only from complete output; advance across overlapping windows at a verified line boundary. Count distinct started packages with a complete `build: Done` under one `Scope: 42 of 44 workspace projects` (42 selected, not 44). This measures selected packages, not duration or shell success. The runtime trims trailing whitespace, so defer the last line until later output confirms a newline. Never display paths or log text. Drop progress on gaps, invalid counts, ambiguous scopes, failures or task changes.

Only an explicit match switches the bar to package completion. Keep the wait countdown and label the package count. For a single unlinked background shell show counts only on the session background line. Otherwise retain the original wait display.

## Acceptance

Check split lines, duplicate events, rolling tails, missing bytes, ID changes and fallback. Compare explicit and unlinked builds in Chromium.

Check the collapsed group with no tasks, one and multiple background shells, explicit IDs, terminal transitions and late responses. Check six locales, narrow layout and expansion. A wait without task data must still count down. No open decisions.

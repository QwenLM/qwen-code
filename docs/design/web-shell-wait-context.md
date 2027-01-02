# Web Shell timed wait context

[English](web-shell-wait-context.md) | [简体中文](web-shell-wait-context.zh-CN.md)

## Problem and scope

A collapsed foreground `sleep` measures a delay, not completion of a concurrent build. Keep the bar, label the remaining wait explicitly and add context without changing execution, estimating completion or exposing output.

## Design

`LiveCommandSummary` uses `shellDetailsContext` in the current pane. A single explicit `bg_*` in the displayed reason selects that background shell, including terminal status. Never infer identity from time or names. Otherwise label concurrent activity as session background, summarizing multiple running shells by count. Suppress ambiguous or missing explicit targets. Use the existing command summary, not raw arguments.

Sample output age for one running shell on task snapshot updates, not on clock ticks. Ignore mismatched or stale replies, unavailable data and empty output. Do not render log text or infer failure from silence. Hide running activity after 10 seconds without a fresh snapshot, including when the tasks panel pauses polling. Skip context for truncated reasons. No new polling timer. The transcript build substitutes an empty `LiveCommandSummary` because static exports never show live commands. A task detail link inside the existing disclosure button is out of scope.

## Acceptance

Check the collapsed group with no tasks, one and multiple background shells, explicit IDs, terminal transitions and late responses. Check six locales, narrow layout and expansion. A wait without task data must still count down. No open decisions.

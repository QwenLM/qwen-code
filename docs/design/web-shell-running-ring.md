# Web Shell running ring

[English](web-shell-running-ring.md) | [简体中文](web-shell-running-ring.zh-CN.md)

## Decision

Shell commands use different loaders when collapsed and expanded. Move the sidebar's `RunningRingIcon` into `components/ui` so `SessionStatusIcon`, `ChatEditor`, `ToolGroup` and `ShellToolOutput` share a 22% track and rounded arc without depending on sidebar code. Keep the current colors, command summary alignment and accessible labels. Static documents retain the captured output without a live animation so the HTML renderer can omit the ring. Do not change status selection, clocks, background activity or generic loaders.

## Acceptance

Check light and dark desktop and narrow layouts. Sidebar and Shell rings should measure 14px with a 1.7 stroke and a 1.15s period. The stop button retains its square, 1.5px stroke and 2.2s period; arming cancellation hides the ring. Reduced motion stops rotation. Expanding a command should preserve the ring; completion or cancellation removes it.

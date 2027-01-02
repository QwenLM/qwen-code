# Web Shell running ring

[English](web-shell-running-ring.md) | [简体中文](web-shell-running-ring.zh-CN.md)

## Decision

Shell commands use different loaders when collapsed and expanded. Move the sidebar's `RunningRingIcon` into `components/ui` so `SessionStatusIcon`, `SessionTreeControls`, `ChatEditor`, `ToolGroup` and `ShellToolOutput` share a 22% track and rounded arc without depending on sidebar code. The collapsed-tree running count badge keeps its existing 11px size and 2.2 stroke override. Keep the current colors, command summary alignment and accessible labels. Static documents retain the captured output without a live animation; the Shell detail ring is excluded from HTML export builds. Do not change status selection, clocks, background activity or generic loaders.

Component and end-to-end tests identify both decorative and labeled rings by `data-running-ring`, not by SVG track attributes. The running-ring component test owns the 22% track and rounded arc contract. Labeled rings keep `data-slot="spinner"` and `role="status"`. Workflow dispatch rings stay 9px square and do not animate in document mode, regardless of motion preferences.

## Acceptance

Check light and dark desktop and narrow layouts. The sidebar running-session and Shell rings should measure 14px with a 1.7 stroke and a 1.15s period. The collapsed-tree running badge keeps its 11px size and 2.2 stroke. The stop button retains its square, 1.5px stroke and 2.2s period; arming cancellation hides the ring. Reduced motion stops rotation. Expanding a command should preserve the ring; completion or cancellation removes it.

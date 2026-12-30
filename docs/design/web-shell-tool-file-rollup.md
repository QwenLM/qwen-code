# Web Shell: repeated file edits (C2)

[English](web-shell-tool-file-rollup.md) | [简体中文](web-shell-tool-file-rollup.zh-CN.md)

## Problem and scope

C1 covers single calls. Interleaved edits in an expanded group are hard to follow. Add an index only in expanded, completed interactive Daemon workspace groups without host header overrides. Leave collapsed statistics, rounds, exports, adapters and original rows unchanged.

## Design

Mount ToolFileRollup inside ToolGroup. Group successful edit/write calls in encounter order by exact structured path within one execution context. Wait for active calls and pending background results. Skip failed or cancelled calls, ambiguous paths and singletons without hiding other successful edits. Escape controls only in visible and accessible labels. Pause tail follow before revealing a call and center the focused row after expansion. Do not resolve aliases or infer identity from display text or a basename fallback.

Count calls only: overlapping edits can cancel, snapshots may be partial and the workspace can drift. Numbered actions reveal the original call (including its existing DiffView or fallback), not a synthetic net diff. ToolFilePreviewButton independently checks current availability. Use scoped styles and localized labels. Keep both labels out of static transcripts via the existing interactive catalog gates and locale stubs. Verify their absence in the built renderer without raising its budget.

## Acceptance

Test interleaving, conflicting evidence, missing patches and visibility gates. Replay on desktop and narrow Chromium, check keyboard access, wrapping, current file and original order. No protocol changes or open decisions.

# Web preview diagnostics

[English](web-preview-diagnostics.md) | [简体中文](web-preview-diagnostics.zh-CN.md)

## Problem and scope

Repeated console events crowd out distinct failures. The flat list mixes reloads and exports raw messages, stacks and URLs together. Keep diagnostics changes scoped to the preview diagnostics pipeline, drawer and their local bridge/UI tests, without changing navigation, iframe permissions, element inspection or toolbar layout; normalized diagnostic payloads and opt-in request-capture bridge messages are in scope.

## Design

- `preview-diagnostics.ts` groups by kind and sanitized message, retaining the latest stack and occurrence count for the 50 most recently seen groups per round. The badge counts current error occurrences, excluding warnings. Different causes with identical summaries can merge. Mask labeled values even when the label is plural or a separate console argument. Keep numeric token and session counts readable. Preserve compound labels when masking their values so that distinct fields stay in separate groups.
- The bridge keeps multiline Error messages in the summary. For older bridges that repeat a stack in the message, remove only the inline frames and keep surrounding console arguments. A draft requires a recognizable source location for its optional frame. Mask script queries while preserving the line and column.
- On a revision change, keep only the prior round and reset round and severity selection. A match means a similar issue was observed again, not proof of root cause. Silence is inconclusive. Clear, target change or stopping capture discards both rounds and resets round and severity selection. In-page navigation is not a revision, so it keeps diagnostics and round/severity selection.
- `PreviewDiagnosticsDrawer.tsx` and local translations expose round, severity, expandable stack and explicit repair drafts for one group or the latest 15 matching groups. Repair drafts are fail-closed: they contain a structured envelope with fixed kind, occurrence count, a short stable group id and at most the first sanitized stack frame location (trimmed to 120 characters), never page-authored message text; details stay in the local, best-effort-sanitized drawer for review. Bound each draft to 12000 characters. Use only the composer insertion callbacks, never submit. Treat logs as untrusted data; omit page URLs, mask common credentials and URL parameters before storage. Free text cannot be guaranteed secret-free: review before sending.

## Acceptance and open questions

Unit tests cover counts, eviction, masking and draft bounds. The bridge carries normalized diagnostic message/stack payloads and the opt-in `observe-requests` MessagePort for request diagnostics. Chromium should show filtered stacks, a reviewable draft without submission, separate rounds, recurrence, inconclusive silence and clear.

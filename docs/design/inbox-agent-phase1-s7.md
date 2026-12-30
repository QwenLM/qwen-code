# Inbox Agent phase one: operator workbench (S7)

[English](inbox-agent-phase1-s7.md) | [简体中文](inbox-agent-phase1-s7.zh-CN.md)

## Scope

The manual assistant cannot inspect or correct scheduled work. Implement the seven [S0](inbox-agent-phase1.md) operations in `packages/sdk-typescript` and extend `packages/web-shell` in place. No daemon, scheduler, permissions or persistence changes.

## Decisions

`DaemonClient` uses authenticated REST, optional abort signals and validated responses. Inside `InboxAgent.tsx`, discover scheduler support independently of manual model selection. Keep manual analysis, execution, undo and archive automation available on older daemons. Show awaiting decisions first, then offer state filters, paged cases, evidence, history and a return to raw events. Render server text as text. Bind corrections to the displayed revision and decision; redirect requests replanning, not execution. Discard stale requests and reload after conflicts without replay.

Edit the full settings snapshot with the server's project and model options. Keep preview separate from saving; use versioned event references only. Pause replaces only the persisted mode with `off`, never saving draft edits. Wrap compact controls on narrow screens.

## Acceptance and open integration

Use S0 fixtures to check response rejection, cancellation, pagination, correction, stale writes, preview, pause and legacy behavior. Check desktop and mobile Chromium. V1 must verify authorization, atomic revisions, model availability, real history and zero preview side effects against the integrated daemon. S0 does not provide session discovery or a catalog of policy values; IDs require operator input.

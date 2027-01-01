# Web Shell agent running rings

[English](web-shell-agent-rings.md) | [简体中文](web-shell-agent-rings.zh-CN.md)

## Problem and scope

Three agent indicators rotate Lucide loaders and workflow dispatches animate a CSS border. Use the existing `RunningRingIcon` for execution only. Do not change the primitive, request loaders, status derivation, graph edges or export budgets.

## Design

Under `packages/web-shell/client/components/`, update these views and their CSS modules. Remove only the superseded icon animations. The ring inherits color and handles reduced motion.

- `messages/agent-message-details.tsx`: show a labeled 12px ring only for unsettled running steps. Keep stopped steps and exported replies static.
- `artifacts/AgentWorkflow.tsx`: keep the decorative ring beside the status text in the existing 12px slot.
- `workspace-agents/session-agent-live-runs.tsx`: keep the working member's muted 12px image and accessible name without nesting another live region.
- `messages/WorkflowExecutionView.tsx`: replace the pseudo-element with a decorative 9px ring in the 18px cell. Keep approvals ahead of dispatch status and other glyphs unchanged.

## Risks and acceptance

Check for sizing overrides, duplicate announcements and export growth. Verify status transitions, names and data hooks in focused tests; run the production build and export checks without raising limits. Compare Chromium screenshots with synthetic daemon data in light, dark and narrow layouts. Reduced motion must stop rotation without hiding rings; terminal states must not spin.

## Open questions

None.

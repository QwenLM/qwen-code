# Inbox Agent phase one: daemon integration (V1-A)

[English](inbox-agent-phase1-v1-a.md) | [简体中文](inbox-agent-phase1-v1-a.zh-CN.md)

## Scope

[S0](inbox-agent-phase1.md) defines seven endpoints; [S6](inbox-agent-phase1-s6.md) provides hooks but no daemon owner. In `server.ts` start `inbox/daemon-agent.ts` only alongside the resident daemon collector, outside the sandbox and hosted harness. Wait for listener and host admission before opening either journal. Use strict origin checks, the primary credential and no-store. Share the manual executor for locking and undo, never its unrestricted dispatch path. Autopilot does not enable the agent.

## Scheduling and recovery

Read operator settings and resolve only the configured Inbox route using the boot environment. Limit cases and processing to explicitly selected trusted live workspaces. Preview evaluates a draft locally within the saved workspace selection; drafts cannot expand it. Refresh on changes and periodically for edits outside HTTP, receipt recovery, turn completion, cooldown and undo. Stop subscriptions and abort unaccepted work before draining.

Keep private runner and case journals per primary directory and port, single writer. Acknowledge individual versions only after durable ingestion. Without authoritative PR ownership retain the version in the runner; without a snapshot wait without spending model quota. Non-PR notifications are for human review only; use an exact turn binding when available, otherwise isolate by notification version. Never infer a PR from a summary. B supplies restricted operations, C supplies ownership, versioned facts and fresh snapshots. Without them no corresponding execution is possible.

## Acceptance

Use an isolated daemon and temporary settings. Check default off, stale writes, scope, local preview and unchanged manual routes. Exercise partial admission, restart, model selection, pause and reconciliation with injected dependencies. Real restricted delivery and remote PR evidence remain joint integration checks.

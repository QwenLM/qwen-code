# Inbox Agent phase one: daemon integration (V1-D)

[English](inbox-agent-phase1-v1-d.md) | [简体中文](inbox-agent-phase1-v1-d.zh-CN.md)

## Gap and scope

[V1-A](inbox-agent-phase1-v1-a.md) starts the runner without production adapters. In `daemon-agent.ts`, after opening the case store, use [V1-C](inbox-agent-phase1-v1-c.md) for PR attribution, local preview, refresh, snapshot, result and target checks. Use [V1-B](inbox-agent-phase1-v1-b.md) beside the private audit file. Explicit test adapters replace the entire set. No Web Shell, legacy API or autopilot changes.

## Timing and authority

Ingest before refresh; only schedule with a current phase snapshot. Wait out the 5 second planning debounce before spending a read: the sweep can still enrich the sidecar after notification, invalidating the sample for the rest of the 5 minute rate limit. Recheck settings on each wake before waiting for existing reads. Invalidate on revision change, unavailable scope, off or stop. Collector notifications and the 5 second tick cover trust loss and removal. Local preview accepts an omitted zero thread count only with a current comments observation; remote planning still requires complete pages. Keep the default watch checks and configured tool-free planner. No fallback to the primary workspace.

## Constraints and acceptance

Ordinary ACP cannot suppress SessionStart or enforce turn restrictions. Never offer create, resume or dispatch. Preserve explicit terminal `turnId` in `prompt-ledger.ts`; `pr-evidence-runtime.ts` must not infer it from `promptId`. A producer of real restricted turns remains outstanding. Test both distinct IDs and prompt-only rejection. Stale decisions may still be retried, rejected, deferred, redirected or cancelled after visibility and case-revision checks; visible non-terminal cases cancel by case revision, matching a decision id when a proposal exists, and only approval requires the current settings revision. Verify default wiring, cancellation and manual handling with isolated daemon HTTP, a loopback model, fixture `gh`, pause and restart. No remote writes.

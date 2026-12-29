# Decision-first Event Inbox

[English](inbox-ux-wave1.md) | [简体中文](inbox-ux-wave1.zh-CN.md)

## Proposal and scope

At `0566c6e11e41` raw events open first. Scheduler discovery can open cases inside Agent, but the sidebar counts other signals. Surface the decisions directly without starting analysis. Keep manual events, settings, previews, Agent and scoped batch actions accessible. No new execution powers, policy, model calls or protocol changes. See [phase one](inbox-agent-phase1.md).

## Composition contract

Within `packages/web-shell/client/components/event-inbox`, use SDK types (`Case` below means `DaemonInboxCase`). Each slice owns its tests and local messages. The integration branch wires separately tested leaves after assembly; do not ship placeholders.

- A (S1/S5): `EventInboxPanel`, `InboxAgent`, `InboxScheduler` and their styles. Show decisions, in progress, completed and all events. Collapse filters and history; distinguish no matches from no work. Keep raw access when disabled, unsupported or failing. Keep permissions, questions, errors and PR alerts reachable from decisions.
- B (S2): `inbox-case-groups.ts` exports `groupInboxCases(items: readonly Case[])` returning `{ key: string; items: Case[] }[]`. Group within a tab by workspace and exact nonempty correlation key, otherwise by workspace and case ID. Keep newest revision per identity. Never infer identity from a title or combine approvals.
- C (S3): `InboxDecisionCard` props `{ detail: DaemonInboxCaseDetail; busy: boolean; onDecide: (choice: DaemonInboxCaseChoice['choice'], sessionId?: string) => void; settingsRevision?: number; unconfirmed?: boolean }`. Show reason, target, outcome and evidence. Only a current awaiting case with a proposal can offer decisions; approval also requires a matching known settings revision and confirmed delivery. Preserve redirect, reject, defer and cancel. Parent retains revision and decision ID checks.
- D (S4): `InboxCaseProgress` props `{ item: Case; history?: DaemonInboxCaseDetail['history'] }`. Distinguish proposal, dispatch, running, verification and completion. Show only evidenced owner/time; uncertain delivery never offers replay.
- E (S6): `use-inbox-decision-snapshot.ts` exports `useInboxDecisionSnapshot(client: DaemonClient, scope: string | undefined)` returning `{ cases: readonly Case[]; available: boolean; reason?: 'off' | 'failed' | 'unsupported'; refresh: () => void; revalidate: () => void }` for awaiting cases. Share by client and trusted scope; undefined disables. `revalidate` refreshes an idle settled snapshot and reuses an in-flight cursor walk; opening the workbench revalidates. Follow cursors; partial pages are not totals. Use B for displayed counts at integration. Preserve existing attention signals once, with a separate actionable manual section for signals not reliably linked to a case. Never subtract on guessed identity. Invalidate on scope change and refresh after writes. Distinguish a successful empty list from failure or an off scheduler: failures offer retry, switching back to decisions revalidates a failed snapshot, and an auto-opened workbench returns to raw events when the scheduler is confirmed off.
- F (S9): `InboxCaseLayout` props `{ list: ReactNode; detail?: ReactNode; onBack: () => void }`. Container-based split; narrow detail replaces list visually, restoring scroll and focus on return. No hover-only action.

## Acceptance and risks

V tests 1360px and 390px, 500/1000/5000 events, collisions, stale writes, unavailable scheduler and manual fallback. At the same snapshot the badge equals unfiltered decisions including manual attention. One approval targets one current proposal; no replay after conflict or uncertain delivery. Test no overflow, keyboard return and no model request on open. Verify the assembled bundle separately against an isolated daemon. Where only aggregate PR counts are available, retain a labelled route to the source, not fabricated individual cases.

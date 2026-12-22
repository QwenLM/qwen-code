# Decision-first Event Inbox — Wave 2 (Wake, Contextual AI, Briefing)

[English](inbox-ux-wave2.md) | [简体中文](inbox-ux-wave2.zh-CN.md)

## Proposal and scope

Built on [wave one](inbox-ux-wave1.md) (`c72c386543c3`), Wave 2 reduces active user clicks across three client-side surfaces without changing backend protocols, adding execution powers, or duplicating raw-event snooze (`qwen-web-shell-event-inbox-snoozes-v1`). No model request may run on open; all new persistence is bounded, validated, and degrades safely when `localStorage` rejects writes.

## Composition contract

Within `packages/web-shell/client/components/event-inbox`, use SDK types (`Case` means `DaemonInboxCase`). Each slice owns its tests, CSS Module, and five-locale messages (`0..4` matching `schedulerMessages`). The parent integration commit registers messages and wires leaves into `EventInboxPanel`, `InboxAgent`, `InboxScheduler`, and `WebShellSidebar`; leaf slices must not edit shared files.

- G (S7 — case snooze and condition wake):
  - `inbox-case-wake.ts`: isolated storage key `qwen-web-shell-inbox-case-wakes-v1`, change event `qwen:inbox-case-wakes-changed`, key format `caseWakeKey(workspaceId, id)`. Supports `CaseWakeCondition`: `{ kind: 'until'; until: number }`, `{ kind: 'session_idle'; sessionId: string; workspaceId: string }`, `{ kind: 'case_updated'; updatedAt: number; eventVersions: string[] }`.
  - Exports `readCaseWakeMap`, `setCaseWake`, `clearCaseWake`, `clearResolvedCaseWakes`, `hasCaseWakeEntries`, `hasPendingCaseWakes`, `evaluateCaseWake(item: Case, entry: CaseWakeEntry, context: CaseWakeContext)`, `partitionSnoozedCases(items: readonly Case[], wakeMap: Readonly<CaseWakeMap>, context: CaseWakeContext)` returning `{ active: Case[]; snoozed: Array<{ item: Case; entry: CaseWakeEntry }>; resolvedWakes: CaseWakeEntry[] }`, and `useCaseWakeMap()`. Duplicate page rows collapse to their latest revision before wake evaluation; fulfilled entries are cleared only when still current so a newly replaced reminder survives.
  - Safety: always wakes early when `item.revision !== entry.revision`, `item.state !== 'awaiting_user'`, `until <= now`, target session becomes idle or disappears, or event versions change. Never suppresses manual blocking alerts (permissions, questions, unacked errors, daemon issues). Backend `defer` stays distinct and untouched. The shared decisions snapshot refreshes every 30 seconds while any pending wake reminder matches the loaded cases, covering updates while the inbox panel is closed.
  - `InboxCaseWakePicker.tsx`: props `{ item: Case; entry?: CaseWakeEntry; sessionBusy?: boolean; onSet: (condition: CaseWakeCondition) => void; onClear: () => void }`. Offers 30m, 2h, tomorrow morning, custom valid future time (max 30 days), when session is idle (only when an evidenced busy `item.sessionId` exists), and on next update; shows current active reminder with one-click wake.
- H (S8 — global contextual Ask AI drawer):
  - `inbox-ask-context.ts`: exports `InboxAskScope = 'all' | 'view' | 'selected'`, `InboxAskTarget`, and `buildInboxAskPrompt(question: string, scope: InboxAskScope, target?: InboxAskTarget): string` which labels scope metadata cleanly as read-only context and preserves empty/trimmed checks.
  - `InboxAskDrawer.tsx`: props `{ open: boolean; onClose: () => void; client: DaemonClient; initial: DaemonInboxAgentState; scopeDefault?: InboxAskScope; target?: InboxAskTarget; narrow: boolean; onInspectEvent?: (eventId: string) => void; onOpenManual?: () => void }`.
  - Renders an accessible drawer (`Escape` closes drawer without leaving inbox; full-width sheet on narrow containers; zero horizontal overflow at `390px` and `1360px`). Uses `client.analyzeInbox` only on explicit submit; zero requests on open. Renders `answer`, categorized `groups` (`human` / `watch` / `info`) with event inspection triggers, and read-only action summary with an optional handoff to `onOpenManual` when executable actions exist. Aborts in-flight requests on close, re-submit, or unmount.
- I (S10 — lightweight incremental briefing):
  - `inbox-briefing.ts`: isolated storage key `qwen-web-shell-inbox-briefing-watermark-v1` keyed by trusted scope (`resolveInboxDecisionScope`). Exports `readBriefingWatermark(scope: string | undefined)`, `writeBriefingWatermark(scope: string | undefined, items: readonly Case[], now?: number)`, `computeInboxBriefing(items: readonly Case[], watermark: InboxBriefingWatermark | undefined, meta?: { activeCount?: number; manualCount?: number })` returning `{ newCases: Case[]; activeCount?: number; manualCount: number; hasChanges: boolean }`.
  - Quiet by default: first visit without a watermark records baseline silently and produces `hasChanges: false`; zero new awaiting cases since last watermark renders `null` (`0px` height). Never fabricates unverified completed/auto-handled counts.
  - `InboxBriefingBar.tsx`: props `{ briefing: InboxBriefing; onSelectCase: (id: string) => void; onDismiss: () => void }`. Single compact collapsible bar when `briefing.hasChanges`; expands to at most 5 newly arrived cases plus overflow count, clickable to open the case, with one-click dismiss.

## Acceptance and risks

W verifies `1360px` and `390px` on isolated bundled `dist/cli.js serve` with zero model calls on open: S7 timed/condition/revision early wake, snoozed section and sidebar badge parity without suppressing manual alerts; S8 drawer open triggers 0 requests, explicit submit sends scoped question to `analyzeInbox` and renders structured groups without mutating cases; S10 stays hidden on first visit and empty delta, surfaces new cases on arrival, and collapses to `0px` on dismiss. All CSS Modules must comply with `--web-shell-font-scale` typography contracts.

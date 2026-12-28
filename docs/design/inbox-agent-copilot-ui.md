# Inbox Agent Copilot UI & SDK Contract (Slice C4)

[English](inbox-agent-copilot-ui.md) | [简体中文](inbox-agent-copilot-ui.zh-CN.md)

- **Status:** Implemented (Slice C4: SDK contract + Web Shell approval & audit UI; awaits daemon-side Copilot routes for end-to-end execution)
- **Date:** 2026-12-17
- **Builds on:** [Inbox Agent S4: read-only Web Shell triage](inbox-agent-s4.md)

## Problem Statement and Current State

In S4, the Event Inbox assistant (`GET` / `POST /daemon/inbox/agent`) was strictly read-only: users had to pick a model from a blank `<select>` on every open, read prose plus `human`/`watch`/`info` groups, and then manually leave the assistant or handle sessions one by one.

As the Event Inbox evolves into an AI Native Copilot capable of denoising events and proposing safe executable actions (`archive_session`, `dispatch_playbook`) alongside human-only escalations (`escalate_human`) and deferrals (`defer`), the TypeScript SDK and Web Shell need:

1. A backwards-compatible REST and type contract that accepts both older read-only daemons and newer Copilot daemons.
2. An explicit human-in-the-loop approval checklist that shows exact server-rendered playbook prompts before execution and separates executable actions from read-only escalations.
3. A compact executed-action audit trail with independent per-entry undo.

## Goals and Scope Boundaries

### Goals

- Pre-select the daemon-provided `defaultModelId` when it matches an available model in `models`, while preserving any manual switch by the user.
- Surface a single-line denoising summary strip (`stats`) without adding vertical bloat.
- Present `actions` as a structured approval plan: low-risk executable actions default-selected, medium/high-risk executable actions unchecked by default with plain-text `promptPreview` inspection, and `escalate_human`/`defer` strictly read-only.
- Execute only explicitly approved `actionIds` (`{ actionIds, confirmed: true }`) with synchronous double-submit protection and clear per-action outcome badges.
- Display a bounded, collapsible audit trail populated from `initial.audit` and execution results, supporting independent per-entry `Undo` (`POST /daemon/inbox/agent/undo`).
- Degrade gracefully on older daemons and older SDK mocks where optional fields or execution/undo methods are absent.

### Out of Scope (Non-Goals)

- Daemon HTTP route implementation, server-side playbook rendering, execution policy enforcement, and audit persistence (`packages/cli/**` belongs to sibling Copilot slices).
- Changes to the outer Event Inbox queue, filters, batch toolbar, or side session pane (`EventInboxPanel.tsx`, `EventInboxSidePane.tsx`, `event-inbox-model.ts`).
- Automatic execution without explicit user confirmation or background polling.

## Proposed Solution

### 1. Backwards-Compatible SDK Contract (`packages/sdk-typescript`)

Extend `packages/sdk-typescript/src/daemon/inbox-agent.ts` and re-export all new types from `packages/sdk-typescript/src/daemon/index.ts`:

- **New types:**
  - `DaemonInboxActionKind`: `'archive_session' | 'dispatch_playbook' | 'escalate_human' | 'defer'`
  - `DaemonInboxProposedAction`: `{ actionId, kind, risk, title, reason, workspaceId?, sessionId?, eventId, eventVersion, playbookId?, promptPreview?, executable }`
  - `DaemonInboxPlanStats`: `{ totalEvents, clusteredCount, autoCleanCandidates, suppressedActiveCount }`
  - `DaemonInboxAuditStatus`: `'succeeded' | 'skipped_stale' | 'skipped_busy' | 'skipped_watching' | 'failed' | 'undone'`
  - `DaemonInboxAuditEntry`: `{ executionId, actionId, kind: 'archive_session' | 'dispatch_playbook', workspaceId, sessionId, eventId, eventVersion, title, status, detail?, executedAt, undoneAt?, canUndo }`
  - `DaemonInboxExecuteResult`: `{ results: DaemonInboxAuditEntry[] }`
  - `DaemonInboxUndoResult`: `{ entry: DaemonInboxAuditEntry }`
- **Backwards-compatible extensions:**
  - `DaemonInboxAgentState` adds optional `defaultModelId?: string` and `audit?: DaemonInboxAuditEntry[]`.
  - `DaemonInboxAnalysis` adds optional `actions?: DaemonInboxProposedAction[]` and `stats?: DaemonInboxPlanStats`.
- **Strict runtime validation:**
  - `validateInboxState` and `validateInboxAnalysis` accept legacy payloads omitting optional fields, and strictly validate optional fields when present: non-empty `defaultModelId`, unique `actionId` across `actions`, unique `executionId` across `audit`, valid enum values, finite timestamps (`executedAt`, `undoneAt`), non-negative integer `stats` counts, and the invariant that `executable: true` is only valid for `'archive_session'` or `'dispatch_playbook'`.
  - `validateInboxExecuteResult` validates `{ results }` with unique `executionId`s.
  - `validateInboxUndoResult` validates `{ entry }`.
- **`DaemonClient` methods (`packages/sdk-typescript/src/daemon/DaemonClient.ts`):**
  - `executeInboxActions(request: { actionIds: string[]; confirmed: true }, signal?: AbortSignal): Promise<DaemonInboxExecuteResult>` (`POST /daemon/inbox/agent/execute`, `mode: 'rest'`, `timeoutMs: 60_000`, `validate: validateInboxExecuteResult`).
  - `undoInboxAction(request: { executionId: string }, signal?: AbortSignal): Promise<DaemonInboxUndoResult>` (`POST /daemon/inbox/agent/undo`, `mode: 'rest'`, `timeoutMs: 30_000`, `validate: validateInboxUndoResult`).

### 2. Web Shell Copilot Approval & Audit UI (`packages/web-shell`)

Update `packages/web-shell/client/components/event-inbox/InboxAgent.tsx` and `event-inbox-messages.ts` (all five locales: `en`, `zh-CN`, `zh-TW`, `ru`, `ar`):

- **Default model pre-selection:** Resolve `initial.defaultModelId` against `initial.models` on mount (and if `initial` later supplies a match before manual selection). Once the user manually selects a model, subsequent updates never overwrite it. If `defaultModelId` is absent or unmatched, keep the select blank and `Analyze` disabled (matching S4).
- **Compact denoising stats strip:** Render a single muted summary line (`totalEvents`, `clusteredCount`, `autoCleanCandidates`, `suppressedActiveCount`) only when `result?.stats` is present.
- **Copilot Action Plan Checklist:** Render only when `result?.actions?.length` is non-zero, split into:
  - **Executable proposed actions** (`action.executable && (kind === 'archive_session' || kind === 'dispatch_playbook')`): shadcn `Checkbox` per item (paginated at 20 visible rows with incremental step-bounded `Show N more` revealing up to 20 rows per click while keeping `Approve & run (N)` / `Select all executable` over the full runnable set), `Select all executable` / `Clear` inline controls, kind/risk badges, plain-text `promptPreview` block for `dispatch_playbook`, optional read-only source preview button for trusted workspaces, and primary `Approve & run (N)` button reflecting the exact runnable selection count.
  - **Human-only escalations** (`kind === 'escalate_human'`): collapsible section (default-collapsed when >10 items, paginated at 20 per page with step-bounded `Show N more`) with read-only cards, no checkbox, and a `SourcePreview` button gated by `canInspect(event)` (trusted workspace + valid session ID).
  - **Deferred / non-executable items** (`defer` or `executable: false`): collapsible section (default-collapsed when >10 items, paginated at 20 per page with step-bounded `Show N more`) with read-only cards and no checkbox.
  - Existing `human`/`watch`/`info` groups continue to render below: each group initially shows up to 10 events with a `Show N more` control that reveals the remaining events in that group (both with and without an action plan). When an action plan is present, the groups block renders inside a collapsible `Groups (N)` section (default-collapsed when the total grouped-event count summed across all groups exceeds 10); when `actions` is absent, that wrapper and toggle are omitted so older daemons retain the exact S4 per-disposition `<section>` DOM structure and heading sequence (`human`, `watch`, `info`).
- **Execution & outcome feedback:** Clicking `Approve & run (N)` acquires a synchronous ref lock (`AbortController`), calls `client.executeInboxActions({ actionIds, confirmed: true })` (chunking automatically at 100 `actionIds` per request to honor the server batch ceiling), merges returned entries into the audit trail (deduped by `executionId`), removes executed IDs from selection, disables checkboxes for settled (`succeeded` / `undone`) actions, and displays per-action status badges. RPC failure displays `role="alert"` and keeps remaining unexecuted selections intact for retry.
- **Executed audit trail & independent undo:** Render a collapsible, bounded (`max-h-48 overflow-y-auto`) section whenever `audit` is non-empty. Persist merged audit updates back into `useInboxAgent` (`mergeAudit`) so closing and reopening the assistant overlay retains recent executions and undo states without extra fetches. Each entry with `canUndo === true && status === 'succeeded'` displays an `Undo` button when `client.undoInboxAction` exists, protected by a per-`executionId` `AbortController` map so undoing one entry never blocks unrelated entries.

## Design Decisions and Rationale

- **Optional fields over versioned endpoints:** Adding optional fields to `GET`/`POST /daemon/inbox/agent` lets Web Shell work seamlessly against both older read-only daemons and newer Copilot daemons with zero extra capability round-trips.
- **Risk-tiered default selection:** Low-risk cleanups (`risk === 'low'`) are pre-checked to make batch cleanup one click, while medium/high-risk dispatches (`dispatch_playbook`) start unchecked so operators inspect `promptPreview` before approving.
- **Destructive color discipline:** Red/destructive badges and alert styling are reserved strictly for actionable failures (`status === 'failed'`, RPC errors). Skipped outcomes (`skipped_stale`, `skipped_busy`, `skipped_watching`), `undone`, and read-only high-risk escalations use neutral/muted variants (`outline`/`secondary`).
- **Dual audit state (`useInboxAgent.mergeAudit` + local `localAudit`):** Updating both preserves audit state across overlay close/reopen inside `EventInboxPanel` while keeping standalone component renders self-contained even if a caller passes a static `initial` snapshot.
- **No extra headings on legacy payloads:** Action plan and audit sections mount conditionally so older daemons retain the exact S4 DOM structure and heading sequence (`human`, `watch`, `info`).

## Constraints, Security, and Trust Boundaries

- **Untrusted text rendering:** All model/server strings (`answer`, `messages`, `groups`, `actions`, `promptPreview`, `audit` titles/details) are rendered strictly as plain React text nodes — never parsed as HTML/Markdown or injected into a live session composer.
- **No non-executable submission:** Both the SDK validator (`isProposedAction`) and the UI (`isExecutableAction` + `selectedExecutableIds` derivation) enforce that `escalate_human`, `defer`, and `executable: false` items can never be checked or submitted to `/daemon/inbox/agent/execute`.
- **Workspace trust boundary preserved:** Source previews continue to require a trusted workspace ID and valid `sessionId`, reading via `workspaceById().getSessionTranscriptPage()` in read-only mode without falling back to the primary workspace.
- **Zero polling & clean cancellation:** Discovery runs once per `(client, scope)`. Unmounting aborts in-flight analysis, execution, and undo client waits.
- **React 18 / 19 compatibility:** Uses shared `Button`, `Checkbox`, `Badge`, and `Input` primitives from `packages/web-shell/client/components/ui`.

## Risks and Mitigations

- **Double-submit on fast clicks or StrictMode:** Mitigated by synchronous `useRef` guards (`executingRef`, per-`executionId` `undoingRefs` map) checked before awaiting RPCs.
- **Stale execution response after plan change:** Mitigated by `planGenRef` generation counter so outcomes from a superseded plan never attach to a newer plan while audit entries still merge accurately.
- **Older SDK mocks missing new methods:** Mitigated by feature-checking `typeof client.executeInboxActions === 'function'` and `typeof client.undoInboxAction === 'function'`.

## Validation Plan and Acceptance Criteria

- **SDK unit tests (`packages/sdk-typescript/test/unit/DaemonClient.inbox-agent.test.ts`):**
  - Legacy `{ models, messages }` and `{ answer, groups, events, reset }` responses remain valid.
  - Copilot responses with `defaultModelId`, `audit`, `actions`, `stats` validate and round-trip.
  - `executeInboxActions` and `undoInboxAction` send authenticated POST requests to `/daemon/inbox/agent/execute` and `/daemon/inbox/agent/undo` with `AbortSignal` forwarding.
  - Malformed optional fields, duplicate `actionId`/`executionId`, non-finite timestamps/counts, and `executable: true` on `escalate_human`/`defer` are rejected.
- **Web Shell component & i18n tests (`InboxAgent.test.tsx`, `event-inbox-i18n.test.ts`, `EventInboxPanel.test.tsx`):**
  - Default model pre-selection, unmatched fallback, and manual switch preservation.
  - Compact denoising stats strip rendering and absence on legacy payloads.
  - Default low-risk selection, medium-risk `promptPreview` plain-text safety, `Select all executable` / `Clear`, read-only escalations/deferrals, double-submit guard, status badge variants (destructive only for `failed`), and RPC failure recovery.
  - Independent per-entry Undo locking, `undone` transition, undo failure alert, collapsible audit trail, and persistence across close/reopen via `useInboxAgent`.
  - Graceful degradation when `executeInboxActions`/`undoInboxAction` are unavailable, plus narrow-screen `SourcePreview` and Escape handling.
  - Full 5-locale (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) key parity, placeholder checks, and zero simplified-only glyphs in `zh-TW`.

## Follow-up and Integration Notes

- Daemon-side Copilot slices must return unique `actionId`s per analysis and unique `executionId`s per audit entry, enforce server-side authorization and `confirmed: true` validation on `POST /daemon/inbox/agent/execute`, and ensure `promptPreview` matches the exact prompt dispatched by `dispatch_playbook`.
- When integrating with server-side Copilot routes, add an end-to-end Playwright flow exercising analyze -> approve -> audit -> undo against a live/mock Copilot daemon.

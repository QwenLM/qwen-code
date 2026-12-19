# Session Supervisor: Web Shell UI

[English](session-supervisor-ui.md) | [简体中文](session-supervisor-ui.zh-CN.md)

## Problem and scope

Status filters in Session Overview cannot surface sessions whose replies ask for a human decision or stopped short of delivery. Meanwhile, rendering raw full paths, session IDs, opaque versions, and flat category lists crowds a 390px viewport and splits related parent/child or PR-linked sessions apart.

This design covers the Web Shell UI built on top of the [Session Supervisor backend, protocol, and SDK](session-supervisor.md):

- Tab integration inside `SessionOverviewPanel.tsx` and `OverviewSplitShell.tsx` (no new top-level page or permanent summary bar)
- Manual scoped triage workbench (`packages/web-shell/client/components/overview/SessionSupervisor.tsx`)
- Model discovery and local preference persistence (`packages/web-shell/client/components/overview/supervisor-model.ts`)
- Compact identity presentation and related-result grouping (`packages/web-shell/client/components/overview/SupervisorIdentity.tsx`, `SupervisorResults.tsx`)
- Confirmed human follow-up with optional local templates (`packages/web-shell/client/components/overview/SupervisorFollowUp.tsx`)
- Localized UI strings (`packages/web-shell/client/components/overview/overview-messages.ts`)

Out of scope: automatic inference, background polling, server-side persistence, automatic retry, and changes to composer defaults or target session permissions.

## Overview tab, workspace scope, and model selection

### Explicit scope and quick selection

- Add a Supervisor view tab inside `SessionOverviewPanel` operating on already-loaded filtered local cards before table pagination (a 50-row table page never caps a 100-session round).
- Require one explicitly selected trusted ordinary workspace. Exclude standalone sessions and removed worktrees so opening a result can never restore a removed tree.
- Offer quick selection presets replacing the current selection with up to 100 eligible loaded cards in overview order (last 24 hours, idle, or any bound open PR). Always display loaded coverage rather than claiming a workspace total. Never fetch additional pages or trigger automatic inference.

### Model discovery and persisted preference

- In `supervisor-model.ts`, list only non-runtime workspace provider models with `authType === 'openai'` or `authType === 'anthropic'`, an explicit environment key, an endpoint host, and a `registryRouteKey` matching the preference key.
- Persist the manually chosen model under a Supervisor-only `localStorage` key scoped by daemon origin and base path, trusted workspace ID, and `cwd`. Hash both the scope and the selected `(registryRouteKey, modelId, endpointHost)` with SHA-256. Never store raw URLs, credentials, labels, or conversation data.
- Write only on manual selection; clearing removes the entry; storage errors leave manual selection usable.
- On workspace catalog load, restore only a unique eligible route matching the stored fingerprint. If the route is unavailable or its endpoint drifted, leave the selection blank with a localized reselect prompt and never fall back silently.
- Switching models resets triage results and follow-up drafts through the existing reset path. The SDK exposes configuration status rather than channel health; do not probe or infer health.

## Scoped rounds, partial failures, and staleness

- Manual start (only after data-scope disclosure) freezes selected session IDs and observed card evidence. Send batches of at most 24 sessions serially via `DaemonClient.triageSessions`; omit `roundId` for a single batch (≤24 sessions), otherwise pass `roundId: 'new'` on the first batch and echo the returned server UUID on subsequent batches.
- Show explicit batch progress separate from follow-up delivery receipts. Retain completed results across batches and merge related items across the whole round.
- Cancel aborts the active request and keeps unfinished IDs distinct from failed IDs. Changing workspace, model, or scope (including the overview search filter) discards the active round and ignores late responses.
- On HTTP 429 (`rateLimited`), stop scheduling subsequent UI batches while keeping completed results. Never retry automatically or fall back to another route.
- Count final verdicts (`decision`, `followup`, `waiting`, `running`, `completed`, and `unknown` with `insufficient`/`uncertain`) once; allow manual retry only for retryable diagnostic items (`rateLimited`, `timeout`, `unavailable`, `invalid`) and replace retried results in place by session ID.
- Serialize triage inference, not follow-up delivery: retrying disjoint targets must not invalidate an in-flight confirmation recheck. Starting a new round still revokes prior credentials.
- Because catalog cards lack a comparable transcript version, mark results stale relative to submission whenever observed timestamps or activity change or a session disappears; stale evidence stays stale until re-triaged, hides stale reasons, and cannot supply follow-up eligibility.

## Compact identities, related grouping, and excerpts

- `SupervisorIdentity.tsx` displays distinguishing path suffixes and human-readable names, disambiguating duplicate names from session identity rather than list order. Keyboard- and touch-accessible disclosures reveal full paths, session IDs, and available versions without horizontal scrolling at 390px.
- Within the selected workspace, `SupervisorResults.tsx` groups only selected targets connected by parent/child links or a shared repository-qualified PR (taking the transitive closure so overlapping relationships and cycles never duplicate a row; missing or invalid PR identities never link by number alone).
- Order groups and members by category priority with `decision` first. Keep each member's status, plain-text reason (when fresh), and in-place session open action visible.
- Collapse standalone `completed` groups by default inside `<details data-supervisor-group="completed">`, keeping higher-priority related groups expanded. When `excerpted: true` is present, show an inline excerpt hint with access to the original session when expanded. Absence of `excerpted` keeps legacy presentation and never implies follow-up authority.
- Translate `diagnostic` codes into localized explanations in `SupervisorResults.tsx`. A visual group is never a follow-up recipient; per-target eligibility and confirmation remain authoritative.

## Confirmed follow-up and optional local templates

- `SupervisorFollowUp.tsx` starts unchecked. Only unique, fresh `followup` items in the selected workspace with `canFollowUp: true` and an opaque `version` are selectable; missing eligibility disables sending.
- Preview target identifiers, opaque versions, and an explicit warning that the target session retains its original tool permissions and is not read-only. Keep evidence in the results list only and never interpolate model reasons, evidence, or free-form model prose into the draft.
- Optional P4 follow-up templates: when exactly one eligible recipient carries `followUpIntent` (`clarify_blocker` | `check_delivery`), offer a local bilingual template. Adoption requires an explicit click while the editor is completely empty (including no whitespace) and sends nothing by itself. Multiple recipients always use manual entry only.
- Require human-entered plain text (1–4,000 trimmed characters) and separate explicit confirmation before calling `DaemonClient.followUpSession` per target with `{ sessionId, version, prompt, confirmed: true }`.
- Canceling or changing the selected recipient identity, version, reason, or `followUpIntent` discards the draft and invalidates the preview. Switching workspaces resets all drafts.
- Display `sent`, `stale` (including HTTP 409), or unknown for uncertain delivery. Lock attempted `(sessionId, version)` pairs while mounted and never retry automatically (local locks do not guarantee deduplication across tabs or remounts; server-side one-use consumption remains authoritative).

## Validation and acceptance criteria

- Component unit tests (`packages/web-shell/client/components/overview/`):
  - `SessionSupervisor.test.tsx`: zero automatic inference, explicit workspace/model/selection bounds, 49 (`24/24/1`) and 100 (`24/24/24/24/4`) multi-batch rounds, cancellation, 429 halt, partial-failure manual retry, scope reset, staleness, and cross-batch first-batch confirmation.
  - `SessionSupervisor.model.test.tsx`: OpenAI and Anthropic route discovery, SHA-256 preference restore, workspace/origin scope isolation, endpoint drift blanking with localized prompt, storage failure resilience, and model switch reset.
  - `SupervisorResults.test.tsx`: compact path/name disambiguation, identity disclosures, transitive parent/PR grouping without cross-repo collision, category ordering, default-collapsed `<details data-supervisor-group="completed">`, inline excerpt hints, diagnostic translation, and stale reason hiding.
  - `SupervisorFollowUp.test.tsx`: eligibility filtering, single-recipient template adoption (empty-editor gate, no send on adopt), multi-recipient manual-only entry, draft invalidation on target/intent/workspace change, permission warning, exact payloads, mixed `sent`/`stale`/unknown receipts, and mounted version locking.
- Playwright `@smoke` browser E2E (`packages/web-shell/client/e2e/web-shell.session-supervisor*.spec.ts`) and isolated packaged daemon visual verification at desktop (1440×900) and mobile (390×844): no horizontal overflow, Anthropic model selection, quick selection, grouped results with collapsed completed section and excerpt hint, identity disclosure, and confirmed follow-up preview.

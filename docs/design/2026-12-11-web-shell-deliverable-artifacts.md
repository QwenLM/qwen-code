# Web Shell Turn-Attributed Deliverable Artifacts & Host Extension Contract

[English](2026-12-11-web-shell-deliverable-artifacts.md) | [简体中文](2026-12-11-web-shell-deliverable-artifacts.zh-CN.md)

## Status

Proposed and implemented in `packages/web-shell` as Slice 3 of [#19819](https://github.com/QwenLM/qwen-code/issues/19819) (tracked in [#19918](https://github.com/QwenLM/qwen-code/issues/19918)), targeting `dev/managed-agent` (after [#19889](https://github.com/QwenLM/qwen-code/pull/19889)) while remaining strictly additive and backward-compatible with `qwen serve` (`main` and [#19872](https://github.com/QwenLM/qwen-code/pull/19872)).

Landed on `main` via [#20336](https://github.com/QwenLM/qwen-code/pull/20336): the backend-agnostic slice only — the artifact contract, turn-attribution precedence in `getArtifactsByTurn`, the optional `artifactsProvider` and pure-data host hooks, and their tests. The Managed Agent slices described below (`managed-deliverables-adapter.ts`, `use-managed-deliverables.ts`, `ManagedDeliverablePanel`, the `/deliverables/*` endpoints, and `artifact.*` event projection) remain on `dev/managed-agent` and are not on `main`.

## Problem Statement

Today `packages/web-shell` has three gaps across `qwen serve`, `ManagedAgentWebShell`, and embedded hosts:

1. **Indirect turn attribution**: `getArtifactsByTurn` infers turn ownership from `toolCallId` and `record_artifact` tool arguments. Editing an artifact in a later turn overwrites its single `toolCallId` (losing Turn 1's attribution), and artifacts created via hooks or APIs without a `toolCallId` cannot be attributed to a turn.
2. **Missing Managed Agent deliverable pipeline**: `ManagedSessionsPage` only surfaces raw tool stdout/stderr captures (`provider.toolResults` and `ManagedArtifactLibraryPage`). It does not query `/api/agent/web-shell/v1/deliverables/*`, react to `artifact.created` / `artifact.updated` / `artifact.removed` events, or render `TurnOutputs` and deliverable details.
3. **Daemon coupling & React-version-coupled extension hooks**: `useSessionArtifacts` is hardcoded to daemon `actions.loadArtifacts()`. Existing host customization hooks (`artifact.renderActions`, `artifact.renderImage`) return JSX (`ReactNode`), which is unsafe across React major versions in embedded/module-federated hosts. In addition, metadata-only (`storage: 'managed'`, `canReadContent: false`) and `contentStatus: 'oversized' | 'unavailable'` deliverables need graceful degradation without broken download actions.

## Goals

- Preserve **100% existing `qwen serve` / daemon behavior and logic** when no new fields or host providers are supplied.
- Prefer authoritative server `turnAttributions[]` and `turnId` matched against each turn's `promptId`, falling back cleanly to legacy `toolCallId` / `record_artifact` inference when absent.
- Decouple `useSessionArtifacts` via an optional, injectable `WebShellArtifactsProvider` so embedded hosts and Managed Agent can drive native `TurnOutputs` and panels.
- Add pure data host extension callbacks (`artifact.resolveMeta`, `artifact.onClick`) alongside existing hooks, plus a discoverable `WEB_SHELL_CAPABILITIES.supportsSessionArtifacts` capability flag.
- Wire Managed Agent deliverable APIs (`/api/agent/web-shell/v1/deliverables/query` and `/v1/agents/sessions/{sessionId}/deliverables/{deliverableId}/content`) and `artifact.*` SSE events into `ManagedAgentWebShell` and `ManagedSessionsPage`, completely isolated from existing stdout/stderr tool output capture.

## Non-Goals

- Modifying `packages/core`, `packages/acp-bridge`, `packages/cli`, or `packages/sdk-typescript` daemon implementations.
- Altering existing `ManagedToolResultPanel`, `ManagedArtifactLibraryPage`, or `/artifacts` raw stdout/stderr capture semantics.
- Embedding product-specific entity types, business routing rules, or cross-session reverse-lineage queries inside `packages/web-shell`.

## Proposed Architecture

### 1. Forward-Compatible Artifact Contract (`session-artifact-contract.ts`)

`packages/web-shell` defines a structural superset `WebShellSessionArtifact extends DaemonSessionArtifact` carrying optional fields aligned with both `#19872` (`qwen serve`) and `#19889` (Managed Agent):

- `sessionId?: string`
- `turnId?: string`
- `revision?: number`
- `turnAttributions?: readonly WebShellArtifactTurnAttribution[]`
- `contentStatus?: 'none' | 'available' | 'oversized' | 'unavailable'`
- `canReadContent?: boolean`
- `role?: 'deliverable' | 'reference'`

Because all added fields are optional, existing `DaemonSessionArtifact` values remain directly assignable with zero breaking changes.

### 2. Authoritative Turn Attribution with Legacy Fallback (`turnOutputSelectors.ts`)

`getArtifactsByTurn(messages, artifacts, workspaceCwd)` builds a lookup from each turn's authoritative `promptId` to its UI turn key (`user` / `user_shell` `message.id`):

1. **Authoritative `turnAttributions[]`**: When non-empty, each non-`removed` attribution maps `entry.turnId` to its matching UI turn key. Multi-turn edits keep earlier turns' cards intact, and hook/API artifacts without `toolCallId` attribute accurately.
2. **Authoritative `turnId`**: Used when `turnAttributions` is absent/empty and `artifact.turnId` is present.
3. **Legacy fallback**: Only when neither `turnAttributions` nor `turnId` is present does the selector fall back to `record_artifact` argument matching and `toolCallId` lookup. Existing daemon sessions without `#19872` behave identically.

In Managed Agent message projection (`managed-session-messages.ts`), `accepted` events stamp `promptId: event.turnId` onto the projected user message so Managed turns participate in the same `promptId` lookup.

### 3. Injectable `WebShellArtifactsProvider` (`useSessionArtifacts.ts`)

`WebShellArtifactsProvider` exposes:

- `listArtifacts({ sessionId, turnId?, turnIds?, signal? })` → `Promise<{ artifacts: readonly WebShellSessionArtifact[]; truncated?: boolean }>` (`turnId` and `turnIds` are optional public host-provider filter parameters reserved for per-turn queries; built-in hooks currently query session-wide). `truncated` is optional and is currently consumed by `use-managed-deliverables.ts` / `ManagedDeliverablePanel` to render the partial-list notice (so a host that never sets it reports every capped list as complete); `useSessionArtifacts` currently ignores `truncated` and `ArtifactsListPanel` does not render a truncation notice yet.
- optional `readArtifactContent?(artifact, { sessionId?, signal? })`
- optional `subscribe?(sessionId, onChange)`

When `artifactsProvider` is omitted (default daemon mode), `useSessionArtifacts()` executes the exact existing daemon path (`actions.loadArtifacts()`, `restoredSnapshot`, `artifactsVersion`, `artifactCountHint`, `ownerGuard`). When provided (via `WebShellProps.artifactsProvider`, `WebShellCustomization.artifactsProvider`, or explicit hook options), `useSessionArtifacts` loads from the provider with the same bounded session cache and request-generation race guard.

### 4. Data-Only Cross-React Host Contract & Graceful Degradation (`customization.tsx`, `TurnOutputs.tsx`, `ArtifactPanel.tsx`)

`WebShellArtifactCustomization` adds pure-data callbacks (safe across React 18 / 19 boundaries):

- `resolveMeta?: (artifact, context) => { title?: string; badge?: string; subtitle?: string; iconKey?: string; clickable?: boolean } | null | undefined` (`iconKey` resolves built-in icon keys in `ArtifactIcon` before falling back to mime/extension inference)
- `onClick?: (artifact, context) => boolean | void` — returning `true` signals that the host handled navigation/preview; returning `false` or `undefined` falls back to WebShell's built-in flow.

Graceful degradation rules:

- `storage: 'managed'` (no binary payload), `canReadContent === false`, or `contentStatus === 'none' | 'oversized' | 'unavailable'` suppress the download button and render clear status metadata instead of failing content fetches.
- Managed deliverable external URLs are validated strictly against `http:` / `https:` (`isHttpArtifactUrl`) and opened with `noopener,noreferrer`. Existing daemon `getArtifactExternalUrl` behavior (including `mailto:`) is preserved unchanged.
- `WEB_SHELL_CAPABILITIES = { supportsSessionArtifacts: true }` is exported from `@qwen-code/web-shell`.

### 5. Managed Agent Deliverable Integration (`components/managed/`)

- **Client & Provider**: `JavaManagedAgentClient` adds `queryDeliverables` and `fetchDeliverableContent` (`GET /v1/agents/sessions/{sessionId}/deliverables/{deliverableId}/content?revision=<n>`, pinned by `revision` on a single GET without requiring `ETag`/`If-Match` exposure across host proxies). `ManagedAgentProvider` exposes an optional `deliverables?: ManagedDeliverablesProvider` field separate from `toolResults`.
- **SSE Events**: `java-managed-agent-event-projector.ts` maps `artifact.created`, `artifact.updated`, and `artifact.removed` to `'artifact_changed'`. `managed-session-messages.ts` ignores `'artifact_changed'` for turn-boundary settlement so live assistant bubbles are never split. `use-managed-session.ts` increments a `deliverablesVersion` counter on `'artifact_changed'` and resyncs.
- **Adapter & Hook**: `managed-deliverables-adapter.ts` maps `PublicDeliverableArtifact` (snake_case) to `WebShellSessionArtifact` (camelCase), maps optional `metadata.role` (`'reference' | 'deliverable'`) when present, enforces `http:`/`https:` URL validation, and bounds pagination to 10 pages × 50 items while surfacing `truncated: true` when `hasMore` remains true. `use-managed-deliverables.ts` queries deliverables, refreshes on `deliverablesVersion`, degrades silently on 404/405/501 for older servers, and supports streaming download.
- **UI Wiring**: `ManagedAgentWebShell` forwards optional `filterArtifact`, `artifact`, `artifactsProvider`, and `onRightPanelOpen` into `WebShellCustomizationProvider`. `ManagedSessionsPage` passes `turnArtifacts`, `onTurnOutputOpen`, and `onDownloadArtifact` into `<ChatSurface transcriptProps={...} />`, exposes the deliverables trigger in both `home` (`ChatContextHeader`) and standalone session headers, and opens `ManagedDeliverablePanel` (showing a truncation notice when `truncated` is set and supporting opt-in lazy inline preview bounded to 256 KiB both before fetch via `sizeBytes` and at runtime via `blob.size`) without touching `ManagedToolResultPanel` or `ManagedArtifactLibraryPage`.

## Design Decisions & Rationale

- **Additive structural typing over breaking SDK edits**: Extending `DaemonSessionArtifact` in `packages/web-shell` keeps `packages/sdk-typescript` and daemon code untouched while matching `#19872` field-for-field when it lands.
- **Separate `provider.deliverables` from `provider.toolResults`**: Prevents any accidental mixing of raw stdout/stderr overflow logs with user-facing deliverables.
- **Data-only callbacks alongside JSX hooks**: Preserves backward compatibility with `#12586` (`renderActions`, `filterArtifact`, `onRightPanelOpen`) while unlocking React-version-isolated hosts.

## Constraints & Risks

- **Server compatibility**: Older Managed Agent servers without `#19889` return 404/405/501 on `/deliverables/query`; `use-managed-deliverables.ts` must treat unsupported endpoints as an empty deliverable list rather than surfacing a session error banner.
- **Daemon non-regression**: No changes to daemon connection, catch-up, `restoredSnapshot`, `artifactsVersion`, or legacy `toolCallId` attribution paths.
- **XSS / unsafe URL schemes**: All Managed deliverable URLs are restricted to `http:` and `https:` via `URL` parsing before rendering or opening.

## Validation Plan

Targeted unit tests in `packages/web-shell`:

1. `session-artifact-contract.test.tsx` & `turnOutputSelectors.test.ts`: Multi-turn `turnAttributions[]`, `turnId`-only without `toolCallId`, `removed` handling, `getDeliverableDetailFields`, and legacy `toolCallId` fallback unchanged.
2. `useSessionArtifacts.test.tsx` & `session-artifact-contract.test.tsx`: Default daemon path unchanged; custom `artifactsProvider` fetch, subscription refresh, caching, and error isolation.
3. `TurnOutputs.dom.test.tsx`, `ArtifactsListPanel.test.tsx` & `session-artifact-contract.test.tsx`: `resolveMeta`, `onClick` intercept vs. fallback, `clickable: false`, non-byte (`managed` / `canReadContent: false` / `oversized`) degradation, and daemon download/link behavior unchanged.
4. `managed-deliverables.test.tsx`: OpenAPI snake_case-to-camelCase mapping, `http/https` URL filtering, `artifact.created|updated|removed` event projection without splitting assistant messages, `accepted` `promptId` stamping, pagination truncation, runtime 256 KiB preview cap, and `ManagedDeliverablePanel` rendering/localization/download/fallback.
5. `packages/web-shell` TypeScript typecheck (`npm run typecheck`).

## Acceptance Criteria

- Existing daemon `useSessionArtifacts`, `turnOutputSelectors`, and `TurnOutputs` tests pass with zero behavioral regressions.
- Multi-turn deliverables attributed via `turnAttributions[]` appear under every attributed turn, including tool-only turns with empty assistant text.
- Embedded hosts can inject `artifactsProvider`, `artifact.resolveMeta`, and `artifact.onClick` without passing JSX across React versions.
- `ManagedAgentWebShell` / `ManagedSessionsPage` renders deliverables in `TurnOutputs` and `ManagedDeliverablePanel`, refreshes on `artifact.*` events, and keeps `ManagedToolResultPanel` / `ManagedArtifactLibraryPage` untouched.

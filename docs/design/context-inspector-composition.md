# Web Shell Context Inspector — Composition (P1)

[English](context-inspector-composition.md) | [简体中文](context-inspector-composition.zh-CN.md)

## Problem

The right-hand context panel (`ContextUsagePanel`) shows total capacity, compression headroom, and ranked category totals, but users cannot inspect what makes up the active context window across four operational surfaces:

1. How the system prompt is layered (cache-prefix order, active output style, and instruction-file layers) without exposing internal host instructions.
2. What startup context (environment snapshot, git snapshot, date reminders, MCP/deferred-tool prelude slots) entered the session.
3. Whether the active history is compressed and what user-visible compression summary currently stands in for earlier turns.
4. How active conversation turns distribute estimated message tokens across user prompts, assistant replies, tool exchanges, and media, plus client-side search across all user-visible inspected content.

## Stack Ownership Boundary (P0 / P1 / P2)

This feature is the **P1** layer of a three-layer Context Inspector stack:

- **P0 (upstream, untouched by P1)**: `ContextUsageMessage.tsx`, Skills/Tools/Memory row previews, shared preview drawer, and shared backend file-preview channel.
- **P1 (this design)**: Independent on-demand `ContextComposition` inspector mounted at the tail of `ContextUsagePanel.tsx`, backed by a dedicated read-only composition endpoint and independent i18n prefix (`contextComposition.*`).
- **P2 (downstream, untouched by P1)**: Actual serialized wire-request projection and request-to-request diff.

## Design

### Security, Privacy, and Honesty Guarantees

1. **Allowlist-only disclosure**: The backend only returns text from explicitly permitted, verifiable user-visible sources:
   - Environment startup snapshot (date, CLI version, OS, shell, workspace folder tree), stripped of `<system-reminder>` wrappers.
   - Workspace git startup snapshot fenced `git:` lines, stripped of internal framing instructions.
   - Standalone date reminder factual date value.
   - Active compression summary text after stripping `<analysis>` reasoning scratchpads (`stripAnalysisBlock`), compaction transcript hints (`stripCompactionTranscriptHint`), internal resume trailers (`RESUME_TRAILER`), and synthetic reminder tags.
   - Bounded user prompt and visible assistant text excerpts from active conversation turns (never `part.thought === true`, `thoughtSignature`, or `redacted_thinking`).
2. **Fail-closed withholding of internal instructions**:
   - Built-in core system prompt prose, distributor identity overrides (`QWEN_SYSTEM_IDENTITY_MD`), `QWEN_SYSTEM_MD`, omni media guidance, live/appended system instructions (`liveAppendSystemPrompt` / `appendSystemPrompt`), auto-memory prompt templates, MCP server instruction bodies, deferred-tool framing, and any unrecognized `<system-reminder>` prelude blocks are strictly `visibility: 'metadata_only'`. Only non-sensitive metadata and estimated token counts appear.
   - Inline `<system-reminder>`, `<qwen:...>`, `<task-notification>`, `<plan-mode-active>`, `<background-tasks>`, and `<analysis>` blocks inside turn entries are stripped before preview extraction.
   - Raw tool call arguments and tool outputs are never returned in P1 composition payloads; turns report tool counts, distinct tool names, estimated token breakdowns, and microcompaction flags.
3. **Secret redaction**: Every user-visible string returned by the collector passes through `redactCompositionSecrets` (reusing core's `redactUrlCredentials` plus Bearer/Authorization headers, provider/cloud/git/Slack API keys, PEM private-key blocks, and generic `token`/`secret`/`api_key`/`password` assignments) and records `redactionStats.secretsRedactedCount`.
4. **Cross-session and cross-workspace isolation**:
   - Route `GET /session/:id/context-composition` is **live-session-owner scoped** via `withOwnerReadSession` (HTTP) and `requireOwned` (ACP-HTTP), matching `GET /session/:id/context-usage`. Unknown, untrusted, ambiguous, bootstrapping, draining, or removed workspace states fail closed with zero fallback to the primary runtime.
   - The collector reads solely from the resolved session's `Config` and active `LlmChat` instance. It never reads the process-global `uiTelemetryService` singleton, eliminating cross-session token leakage in shared-process ACP workers.
5. **Accuracy labeling and non-deception**:
   - Every section and turn carries an explicit `accuracy` tag: `actual` (provider-reported prompt tokens from the active chat's last single request), `estimated` (local `estimateContextTextTokens` heuristic), `compressed` (compacted summary or microcompacted content), or `unavailable` (history not initialized or host does not provide composition).
   - Cumulative session billing tokens are never shown as active context.
6. **Zero model calls, zero polling, zero persistence**:
   - Collection is purely in-memory and read-only. It invokes no LLM, schedules no polling timer, and writes no raw request or cache artifact to disk.
   - `SERVE_STATUS_EXT_METHODS.sessionContextComposition` is registered in `HYDRATING_ACP_EXT_METHODS` so explicit user expansion transparently wakes a hibernated session while closed/collapsed panels never wake idle sessions.

### Backend Architecture

- **Types**: `packages/acp-bridge/src/context-composition-types.ts` (re-exported via `@qwen-code/acp-bridge/status`) and `packages/sdk-typescript/src/daemon/context-composition-types.ts` (re-exported via `@qwen-code/sdk/daemon` and `@qwen-code/web-shell/daemon-react-sdk`).
- **Collector**: `packages/cli/src/acp-integration/session/context-composition.ts` implements `redactCompositionSecrets` and `collectContextComposition(config)`.
- **ACP Extension Method**: `SERVE_STATUS_EXT_METHODS.sessionContextComposition` (`qwen/status/session/context_composition`) dispatched in `acpAgent.ts` and exposed through `AcpSessionBridge.getSessionContextComposition`.
- **HTTP & ACP-HTTP Routes**:
  - Dedicated route module `packages/cli/src/serve/routes/session-context-composition.ts` registers `GET /session/:id/context-composition` via `withOwnerReadSession` and is registered in `legacySessionTelemetryRoutes`.
  - `acpRouteTable.ts` and `acp-http/dispatch.ts` map `GET /session/:id/context-composition` to `_qwen/session/context_composition` under `requireOwned`.
- **Payload Bounds**:
  - Startup & summary previews are bounded (`6,000` / `8,000` chars); turn previews are bounded (`600` chars each); turns cap at the `100` most recent active turns with explicit `truncated` and `omittedEarlierTurns` counters.

### Frontend Architecture (`ContextComposition`)

- **Mounting & On-Demand Loading**:
  - Mounted at the tail of `ContextUsagePanel.tsx` as a collapsed-by-default disclosure (`Context composition`).
  - Opening the context panel triggers zero composition requests. Expanding `ContextComposition` triggers one read via optional neutral `compositionSource` or `sessionActions.getContextComposition({ silent: true })`, deduplicated across React StrictMode remounts and aborted on unmount or session switch.
  - Refreshing the panel or completing compression increments a `refreshRevision` prop; `ContextComposition` re-reads only while expanded and invalidates its cached snapshot while collapsed.
- **View Contract & Search**:
  - `context-composition-view.ts` defines the backend-neutral `ContextCompositionSource` / `ContextCompositionReading` interface and pure client-side search (`searchContextComposition`) across all loaded user-visible text (public prompt layer metadata, startup items, compression summary, and turn user/assistant previews and tool names).
  - Match highlights render safely as React text/`<mark>` fragments without `dangerouslySetInnerHTML`.
- **Information Density, Accessibility, and Touch**:
  - Four compact collapsible subsections: System prompt, Startup context, Compression summary, and Active turns.
  - Semantic headings/regions, `role="search"`, labeled search input, `aria-expanded` / `aria-controls`, `aria-live="polite"` match counts, and `:focus-visible` focus rings.
  - Desktop stays compact (`28-32px` disclosure rows); `@media (pointer: coarse)` enforces `>= 44px` interactive targets with zero horizontal overflow at `390px` viewport width.
- **Five-Locale i18n & Zero Export-Renderer Overhead**:
  - Dedicated `context-composition-messages.ts` (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) using exclusive prefix `contextComposition.*`, aliased to an empty `.transcript-stub.ts` in `vite.lib.config.ts` transcript mode so the export renderer bundle grows by `0` bytes.

## Verification & Acceptance Criteria

1. Unit tests verify:
   - Secret redaction (URL credentials, Bearer/Authorization, API keys, private keys, generic secrets).
   - Zero leakage of built-in system prompt text, `liveAppendSystemPrompt`, `part.thought === true`, `<analysis>` scratchpads, `<system-reminder>` / `<qwen:*>` / `<task-notification>` wrappers, and process-global `uiTelemetryService` counts.
   - Accurate classification of uncompressed vs compressed histories (with restored attachments and retained tail) and microcompacted tool results.
   - Route ownership isolation (`withOwnerReadSession`), ACP-HTTP dispatch, SDK client, and telemetry catalog parity.
   - Frontend on-demand loading (0 fetches while collapsed, 1 fetch on expand, no polling), search filtering & highlighting, provenance badges, Managed/unavailable fallback, keyboard accessibility, and 5-locale parity.
2. Static & bundle gates pass without relaxing any ceiling: `npm run build`, `npm run typecheck`, `npm run bundle`, `npm run lint`, TS file-size ratchet, and export-renderer size budget.
3. Live isolated daemon + stub OpenAI provider + Playwright WebKit verification on Desktop (`1440×960`), iPad (`820×1180`), and iPhone (`390×844`) confirms before/after screenshots, compression summary display, per-turn breakdown, search filtering, zero horizontal overflow, and `>= 44px` touch targets.

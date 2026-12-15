# Context Inspector Previews (P0: Generic Preview Transport, Skills, Tools, and Auto-Memory)

[中文](context-inspector-previews.zh-CN.md)

## Overview

The Web Shell context side panel ([`context-panel-overview.md`](context-panel-overview.md)) answers **how much** each category contributes to a session's context window. Users inspecting a session next ask **what** actually occupies those tokens: which skill bodies were loaded into the session versus only listed by description, what schemas the model sees for built-in and MCP tools, and which public auto-memory entries are available to the session.

This design defines **P0** of a three-layer stacked Context Inspector architecture on top of PR #20694 (`4c2106ee38`):

- **P0 (this document):** Generic session-scoped read-only preview transport, Skill grouping (loaded vs. description-only with counts and collapse) and Skill previews (description, loaded body snapshot, allowed current source), Built-in & MCP tool definition previews (description, parameter table, raw JSON Schema), Auto-memory public entry previews, and the unified read-only inspector UI with explicit evidence provenance.
- **P1 (subsequent stacked PR, out of scope here):** System prompt / startup context / instruction segment previews built on top of P0's preview transport and inspector UI.
- **P2 (subsequent stacked PR, out of scope here):** Per-turn / request history context previews built on top of P0/P1.

## Goals

1. **Progressive disclosure without baseline noise:** Opening the context panel still fetches counts and names only. Preview payloads are fetched **on demand** when the user clicks an inspectable item.
2. **Explicit evidence provenance:** Every preview section declares where its content came from (`loaded_snapshot`, `description_only`, `current_source`, `declared_schema`, `injected_catalog`, `current_memory_entry`, `unavailable`). The backend never substitutes a current on-disk file for what was loaded into the session.
3. **Grouped Skills list:** Group Skills into **Loaded** and **Description only** with group counts and disclosure folding so dozens or hundreds of unloaded skills do not bury loaded skill bodies.
4. **Strict authorization & safety:** Every preview request is authorized by live session ownership and workspace trust, validated against backend whitelists (never accepting arbitrary client paths), scanned for secrets before return, stripped of protected internal instructions, and isolated per session/workspace.
5. **No model calls, no polling, no snapshot/export bloat:** Previews never invoke an LLM, never poll, never enter model context, and never serialize preview bodies into `/context` transcript snapshots or exported HTML bundles (keeping the export-renderer size gate intact).
6. **Clean extension points for P1 and P2:** Expose stable protocol, SDK, collector, and UI interfaces so P1 and P2 add new preview kinds without duplicating transport or dialog infrastructure.

## Non-Goals

- System prompt segments, startup context breakdown, or per-turn / request history inspection (owned by P1 and P2).
- Editing skills, tool schemas, or memory files from the preview surface (strictly read-only).
- Inventing or inferring preview data for hosts or daemons that do not advertise `session_context_preview` (including Managed hosts without an equivalent route).

## Architecture

### 1. Transport & Capability Contract (Shared by P0 / P1 / P2)

- **Capability tag:** `session_context_preview: { since: 'v1' }` registered in `SERVE_CAPABILITY_REGISTRY` (`packages/sdk-typescript/src/daemon/capabilities.ts`). Recorded as legacy-only in `CAPABILITY_PARITY` (`packages/cli/src/serve/capability-parity.ts`) until a Managed equivalent exists.
- **HTTP route (live-session-owner scoped):**
  - `GET /session/:id/context-preview`
  - Mounted in `packages/cli/src/serve/routes/session.ts` via `withOwnerReadSession('GET /session/:id/context-preview', ...)`.
  - Unknown, untrusted, ambiguous, bootstrapping, draining, or removed workspace/session states follow `resolveOwnerSessionRuntime` fail-closed semantics and never fall back to the primary runtime.
  - Passes the resolved runtime trust bit (`trusted: runtime.trusted`) explicitly to the ACP bridge and agent.
  - Query parameters (strict whitelist; no file paths accepted):
    - `kind`: required enum (`skill` | `builtin_tool` | `mcp_tool` | `auto_memory`).
    - `name`: required non-empty identifier (<= 256 chars) for `skill`, `builtin_tool`, and `mcp_tool`.
    - `scope`: optional enum (`user` | `project` | `team`) for `auto_memory` single-entry drill-down.
    - `entry`: optional whitelisted relative entry ID (<= 256 chars) paired with `scope` for `auto_memory`.
- **ACP-HTTP / WebSocket route:** `_qwen/session/context_preview`, mapped 1:1 from `GET /session/:id/context-preview` in `packages/sdk-typescript/src/daemon/acpRouteTable.ts` and dispatched as a read-only method in `packages/cli/src/serve/acp-http/dispatch.ts` (enforcing `requireOwned` and forwarding `this.isWorkspaceTrusted()`).
- **Internal ACP extension method:** `SERVE_STATUS_EXT_METHODS.sessionContextPreview = 'qwen/status/session/context_preview'` (`packages/acp-bridge/src/status.ts`), added to `HYDRATING_ACP_EXT_METHODS` (`packages/cli/src/acp-integration/session/idle-session-hibernation.ts`) so inspecting a hibernated session hydrates its real session state instead of returning stale/empty fallbacks.
- **Telemetry route normalization:** Registered in `packages/cli/src/serve/server/telemetry.ts` as `GET /session/:id/context-preview`.

### 2. Collector & Security Boundaries

Implemented in a dedicated module `packages/cli/src/acp-integration/context-preview-collector.ts`, invoked from `acpAgent.ts` for the target session's `Config` only.

#### Skills (`kind: 'skill'`)

- **Loaded body (`loadedBody`):** Resolved **exclusively** from the session's `SkillTool.getLoadedSkillContentNames()` (and matching live session history function responses when present). Evidence is always `loaded_snapshot`. If a skill was not loaded in this session, `loadedBody` is omitted — on-disk content is never presented as loaded.
- **Description (`description`):** Resolved from the session's active skill listing / `SkillManager` description and `whenToUse` metadata visible to the model. Evidence is `description_only`.
- **Allowed current source (`currentSource`):**
  - Only eligible for `project`, `user`, and enabled `extension` skills discovered by `SkillManager` (never `bundled` skills, which return `allowed: false, reason: 'protected_instruction'`, and never model-invocable slash commands without a skill file, which return `reason: 'command_source_unavailable'`).
  - `project` skills additionally require `trusted === true`; untrusted workspaces return `allowed: false, reason: 'untrusted_workspace'`.
  - File reads verify realpath containment inside the allowed skill root (`project` workspace, user `~/.qwen/skills`, or the skill's installed extension directory), open without following symlinks (`openNoFollow`), cap bytes at 128 KiB, and run `scanForSecrets`. Any secret match redacts the body (`allowed: false, reason: 'secret_redacted'`).
  - Returns a safe logical `displayPath` (relative workspace path for project skills, `~/.qwen/skills/...` for user skills, `<extension>/...` for extension skills) rather than exposing raw host paths.
  - Compares the current disk content against `loadedBody` when both are available and sets `differsFromCurrentSource` / `differsFromLoaded` so stale loaded snapshots are flagged clearly.
- **Secret filtering on loaded bodies:** `loadedBody` is also checked via `scanForSecrets`; if secrets appear, the text is withheld rather than rendered verbatim.

#### Built-in and MCP Tools (`kind: 'builtin_tool' | 'mcp_tool'`)

- Looked up by exact registered tool name in `config.getToolRegistry()` and strictly partitioned by `tool instanceof DiscoveredMCPTool` so `builtin_tool` cannot query MCP tools and vice versa.
- Disabled or model-hidden tools are not exposed.
- Extracts what is declared to the model: `description`, structured `parameters` derived from `parametersJsonSchema ?? parameters`, and formatted `rawSchema` (capped at 128 KiB). Tool implementation source code is never read or returned.
- For MCP tools, attaches `serverName` and `serverToolName` from `DiscoveredMCPTool` identity.
- Evidence is `declared_schema`.

#### Auto-Memory Public Entries (`kind: 'auto_memory'`)

- **Protected instructions excluded:** `config.getAutoMemoryPrompt()` is **never** included in any preview payload. Every auto-memory response carries `protectedInstructionsOmitted: true`.
- **Catalog listing (no `scope`/`entry`):**
  - Resolves only the trusted roots belonging to this session's `config.getProjectRoot()` (`project`, `team` when `trusted === true`, and `user` when enabled for this session).
  - Scans markdown topic files using `listTrustedMemoryMarkdownFiles` / `readMemoryTopicFile` (using `openNoFollow` and root containment checks).
  - Parses public frontmatter metadata (`name`, `description`, `type`, `category`), cross-references against the session's `config.getAutoMemoryContext()` to mark `inInjectedCatalog`, and runs `scanForSecrets` on metadata and content. Entries matching secrets are omitted/redacted and counted in `redactedCount` without leaking their secret text.
  - Reports the session's `recallMode` (`legacy` | `structured` | `disabled` | `unknown`) and `catalogEvidence` (`injected_catalog` when entries match the session catalog, `current_memory_entry` when only on-disk trusted entries exist such as structured recall, or `unavailable`).
- **Single-entry drill-down (`scope` + `entry`):**
  - Requires exact membership in the enumerated whitelisted `relativePath` set for that `scope` root (never joins user input directly onto a path).
  - Rejects `team` reads when `trusted === false` (`untrusted_workspace`).
  - Reads via `openNoFollow`, caps at 128 KiB, scans with `scanForSecrets` (redacting if matched), and returns `evidence: 'current_memory_entry'`.

### 3. Web Shell UI & Progressive Disclosure

- **Skills grouping (`ContextUsageInspectorDetails.tsx`, delegated from `ContextUsageMessage.tsx`):**
  - Splits `skills` into **Loaded** (`loaded === true`) and **Description only** (`loaded === false`), displaying each group's count.
  - Hosts that omit `loaded` (such as Managed sessions where loading state is unknown) stay flat and are never misclassified as Description-only.
  - When loaded skills exist, the Loaded group starts expanded and the Description-only group starts collapsed; when only description-only skills exist, the group is collapsible (collapsed by default when there are more than 5 entries so long skill catalogs stay scannable).
  - Touch targets under `@media (pointer: coarse)` enforce a 44 px minimum height.
- **Inspect triggers (`ContextUsageMessage.tsx` / `SessionAnalyticsTabPanel.tsx` / `ContextUsagePanel.tsx`):**
  - `ContextUsagePanel.tsx` stays free of daemon value imports (preserving the `managed-host` boundary); `SessionAnalyticsTabPanel.tsx` checks `session_context_preview` on the daemon connection and passes `canInspectContextPreview` down.
  - Accepts an optional `onInspectTarget?: (target: ContextInspectorTarget) => void`.
  - When provided (live `ContextUsagePanel` with `session_context_preview` capability or explicit `inspectorReader`), Skill rows, Built-in tool rows, MCP tool rows (passing the canonical registered tool name, not the display-shortened name), and the Auto memory row (only when `breakdown.instructionFiles !== undefined`, never inferred in legacy ambiguous payloads) become read-only inspect buttons.
  - Static `/context` transcript cards and exported HTML snapshots omit `onInspectTarget`, and `ContextUsageInspectorDetails.tsx` is swapped to an empty `ContextUsageInspectorDetails.transcript-stub.tsx` in `--mode transcript`, so zero preview bodies or interactive inspector code enter snapshots or the export bundle.
- **Unified Read-Only Inspector Dialog (`ContextInspectorPreviewDialog.tsx`):**
  - Reuses Web Shell's `DialogShell` (`size="lg"`, `allowFullscreen`, portal via `useWebShellPortalRoot()`).
  - Displays item title, explicit evidence provenance badge(s), capture timestamp, structured body (Skill tabs/sections for Loaded Body / Description / Current Source with drift warning; Tool description + responsive parameter table + collapsible raw JSON Schema; Auto-memory scope-grouped public entries with on-demand per-entry drill-down and explicit notice that protected memory instructions are excluded).
  - Session isolation: switching `sessionId` closes the dialog, aborts any in-flight preview request, and clears per-session preview caches.
- **Internationalization & Export-Renderer Budget:**
  - All five shipped locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) receive complete translations.
  - Inspector dialog strings live in `packages/web-shell/client/components/artifacts/context-inspector-messages.ts` with an empty `context-inspector-messages.transcript-stub.ts` mapped in `packages/web-shell/vite.lib.config.ts` (`TRANSCRIPT_STUBS`), contributing **0 bytes** to the export renderer bundle.

## Interfaces Exposed for Subsequent Stacked PRs (P1 & P2)

1. **Protocol & Transport:**
   - `SERVE_STATUS_EXT_METHODS.sessionContextPreview` (`packages/acp-bridge/src/status.ts`)
   - `GET /session/:id/context-preview` & `_qwen/session/context_preview`
   - `SERVE_CAPABILITY_REGISTRY.session_context_preview` (`packages/sdk-typescript/src/daemon/capabilities.ts`)
   - `ServeSessionContextPreviewRequest` / `ServeSessionContextPreviewStatus` (`packages/acp-bridge/src/context-preview.ts`)
   - `DaemonSessionContextPreviewRequest` / `DaemonSessionContextPreviewStatus` (`packages/sdk-typescript/src/daemon/context-preview-types.ts`)
   - `DaemonClient.sessionContextPreview` & `DaemonSessionClient.contextPreview`
   - `DaemonSessionActions.getContextPreview` (`packages/web-shell/client/daemon/session/types.ts`)
2. **Backend Collector:**
   - `collectSessionContextPreview` and shared redaction/truncation/whitelist helpers in `packages/cli/src/acp-integration/context-preview-collector.ts` — P1/P2 add new `kind` branches to the request union and collector switch without modifying transport plumbing.
3. **Frontend Inspector:**
   - `ContextInspectorTarget` and `ContextInspectorReader` in `packages/web-shell/client/components/artifacts/contextInspectorTypes.ts`
   - `ContextUsageMessage` prop `onInspectTarget?: (target: ContextInspectorTarget) => void`
   - `ContextUsagePanel` prop `inspectorReader?: ContextInspectorReader`
   - `ContextInspectorPreviewDialog` in `packages/web-shell/client/components/artifacts/ContextInspectorPreviewDialog.tsx` — P1/P2 add new `ContextInspectorTarget` / payload renderers inside the same unified read-only dialog.

## Verification & Acceptance Criteria

- Unit tests across `packages/acp-bridge`, `packages/sdk-typescript`, `packages/cli`, and `packages/web-shell` covering:
  - Whitelist validation, arbitrary-path rejection, untrusted workspace blocking, secret redaction, protected instruction omission, and Skill loaded-snapshot vs. current-source separation.
  - Capability registry, parity matrix, ACP route table, HTTP dispatch, hibernation hydration, and telemetry normalization.
  - Skill loaded/description-only grouping & folding, lazy click-only fetching (no mount fetch, no polling), session switch cache isolation, unsupported-host non-inference, 5-locale i18n parity, and empty transcript stub.
- Full `npm run build`, `npm run typecheck`, `npm run bundle`, `npm run lint`, TS file-size ratchet, and `packages/web-templates` export-renderer size budget pass without relaxing any gate.
- Live verification against an isolated `qwen serve` daemon with a local stub OpenAI provider and Playwright WebKit across Desktop (1440×960), iPad (820×1180), and iPhone (390×844), verifying before/after visuals and real preview flows.

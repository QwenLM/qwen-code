# Web Shell Context Content Inspection (Phase 1 & Phase 2)

[English](web-shell-context-content-inspection.md) | [简体中文](web-shell-context-content-inspection.zh-CN.md)

Status: Phase 1 and Phase 2 implemented locally (Phase 2 stacked on Phase 1); verification in progress.

Implementation notes: The collector helpers live in `contextCommand.ts`; `context-inspector.ts` formats one requested item and delegates message-window projection/reads to `context-messages.ts`. Both ACP-HTTP methods on the wire use the `_qwen/` prefix (`_qwen/session/context_usage_item`, `_qwen/session/context_usage_messages`). The message index supports `messages` item reads with numeric `itemKey` and optional numeric `part`; `ContextMessageKind` includes `unknown` for unrecognized roles. The Web Shell opens message inspection in a session-owned `context_messages` tab (`ContextMessagesPanel`) that loads pages/filters/sorts on demand, fetches item/part bodies on click, and never persists preview bodies. Only trusted sessions may read content. Responses use `no-store`; preview tabs are transient and display inert text (including formatted JSON and Markdown source) rather than rendering active content. Legacy file rows without keys keep their existing file reader. Skills without a listing or body have no preview action.
Date: 2027-01-01
Baseline: `d31941359f294`

## 1. Problem & Motivation

Web Shell's context panel (`ContextUsagePanel` / `ContextUsageMessage`) already shows how a session's context window is composed across eight categories (`systemPrompt`, `builtinTools`, `mcpTools`, `instructionFiles`, `memoryFiles`/`autoMemory`, `skills`, `startupContext`, `messages`) together with per-item token counts for tools, instruction files, memory, and skills. However, users who want to understand _what is actually inside_ those categories have almost no way to inspect their contents:

- Only `instructionFiles` rows that carry an on-disk `absolutePath` inside the session's `workspaceRoot` or global memory directory can be opened in a read-only preview tab (`readContextInstructionFile`). Extension-owned context files and parent-directory instruction files do not expose an `absolutePath` and remain static text.
- `systemPrompt`, `builtinTools`, `mcpTools`, `memoryFiles`/`autoMemory`, `skills`, and `startupContext` only show names or aggregate token counts. Users cannot inspect which system rules, tool schemas, auto-memory catalog snapshots, loaded skill bodies, or startup reminders (environment tree, MCP server instructions, agent roster, git snapshot, deferred tools) are actually injected.
- `messages` only shows a single token figure. Once auto-compaction, manual `/compress`, tool-result slimming, or mid-session `<system-reminder>` / `<task-notification>` injections have occurred, the UI transcript no longer matches the effective history held in the model's context window.

Users debugging unexpected model behavior, investigating rapid context growth, auditing token-heavy MCP tools or skills, or verifying what survived compaction need an on-demand, read-only way to inspect the actual context contents without bloating default status payloads or cluttering the main summary panel.

## 2. Current State

- **Backend collection (`packages/cli/src/ui/commands/contextCommand.ts`)**: `collectContextData(config, showDetails)` already reads all underlying text in memory to estimate tokens (`getMainSessionBaseSystemPrompt(config)`, `toolRegistry.getFunctionDeclarations()`, `config.getUserMemory()`, `config.getAutoMemoryPrompt()` + history/pending `AUTO_MEMORY_SNAPSHOT_METADATA` parts, `prelude` parts outside skill listings, `skillListing` + `loadedContentNames`, and `conversationHistory = withoutAutoMemorySnapshots(history.slice(preludeLength))`), then discards the text and returns only counts and labels.
- **Note on `systemInstruction` layers (`packages/core/src/core/client.ts`, `packages/core/src/core/llm-chat.ts`)**: The live `systemInstruction` sent by `LlmClient` / `LlmChat` combines `getMainSessionBaseSystemPrompt(...)`, optional `buildOmniMediaGuidanceSection(config)`, `config.getUserMemory()`, optional `config.getAppendSystemPrompt()`, `config.getAutoMemoryPrompt()`, and optional `SessionStart` additional context (`buildSessionStartContextBlock`). Today `collectContextData()` only measures `getMainSessionBaseSystemPrompt(config)` for `systemPrompt`.
- **Daemon & ACP transport**:
  - ACP ext method: `SERVE_STATUS_EXT_METHODS.sessionContextUsage` (`qwen/status/session/context_usage`), registered in `HYDRATING_ACP_EXT_METHODS` (`packages/cli/src/acp-integration/session/idle-session-hibernation.ts`).
  - HTTP route: `GET /session/:id/context-usage` (`withOwnerReadSession`, `live-session-owner` scope) in `packages/serve/src/routes/session.ts`, mirrored in `packages/serve/src/acp-http/dispatch.ts` (`_qwen/session/context_usage`) and `packages/serve/src/server/telemetry.ts`.
  - Capability tag: `session_context_usage` in `packages/sdk-typescript/src/daemon/capabilities.ts`, mapped to `contextUsage` in `packages/web-shell/client/daemon/chat-capabilities.ts`.
- **Web Shell UI**:
  - `packages/web-shell/client/components/artifacts/contextUsageView.ts` defines the backend-neutral `ContextUsageReading` / `ContextUsageView` contract (zero daemon value imports, guarded by `packages/web-shell/client/chat-core/boundary.test.ts`).
  - `ContextUsagePanel` and `ContextUsageMessage` are shared between Daemon sessions and `ManagedContextUsagePanel`.
  - `App.tsx` (`openMemoryFilePreview`) opens clickable `instructionFiles` rows into `ArtifactPanel` as `kind: 'file'` tabs with `previewOnly: true` and `previewContent` (capped at `256 * 1024` bytes via `readContextInstructionFile`).
  - The earlier design (`docs/design/web-shell-context-tab.md`) explicitly excluded a raw prompt viewer to keep the initial panel lightweight.

## 3. Goals & Non-Goals

### Goals

1. **One unified read-only inspection contract across Phase 1 and Phase 2** so Phase 1 and Phase 2 share the same item-preview transport, truncation/redaction guarantees, capability gating, and backend-neutral UI callbacks.
2. **Phase 1 (Non-conversation context preview)**:
   - Allow on-demand read-only preview of every non-conversation category: `systemPrompt`, `instructionFiles` (including extension and parent-directory files), `memoryFiles`/`autoMemory`, `builtinTools`, `mcpTools`, `skills` (listing entry, loaded body, and Skill tool declaration), and `startupContext` (broken down into named sub-items).
   - Reuse `ArtifactPanel` read-only preview tabs without enlarging the main `ContextUsagePanel` layout or the `GET /session/:id/context-usage` response with full bodies.
3. **Phase 2 (Structured `messages` window inspector)**:
   - Provide a paginated, filterable, sortable read-only view of the effective conversation history currently in the session's context window (`conversationHistory`), distinguishing compressed summaries, post-compact attachments, `<system-reminder>` blocks, `<task-notification>` envelopes, tool calls/responses, and user/model turns.
   - Reuse Phase 1's single-item read endpoint to inspect full text of any selected message entry or individual part on demand.

### Non-Goals

- **No raw wire-HTTP / provider-converted request dump**: This feature inspects the session's in-memory context composition (the same source `collectContextData` measures), not provider-specific wire serialization (e.g., Anthropic/OpenAI adapter diffs or raw HTTP headers).
- **No in-place editing or context mutation**: All views are strictly read-only. Editing instruction files, disabling tools/skills, or deleting history entries stays in existing dedicated surfaces.
- **No Managed backend protocol changes or Java contract changes**: Managed diagnostics snapshots carry bounded token aggregates only and deliberately avoid exposing local files or raw session prompts (`docs/design/2026-12-12-managed-context-usage-panel-parity.md`). New capabilities are marked `NO_MANAGED_EQUIVALENT` and stay hidden in Managed UI.
- **No automatic background polling**: Content inspection runs only on explicit user click or manual refresh, matching `ContextUsagePanel`.
- **No changes to `/context` transcript persistence**: `/context` and `/context detail` cards stored in chat history remain metadata-only snapshots.

## 4. Unified Architecture & Protocol Contract

### 4.1 Design Principles

1. **Progressive disclosure & on-demand fetching**: Never embed full text bodies in `GET /session/:id/context-usage`. Summary metadata stays fast and small; content is fetched only when the user drills down into a specific item or opens the `messages` inspector.
2. **Single source of truth between counts and content**: Token counts in `collectContextData` and text returned by the content reader must be extracted by the same shared helper so every displayed row resolves to the exact text billed under it.
3. **Read from live session memory, not wider disk paths**: Serving `instructionFiles` from the session's loaded `userMemory` segments ensures the user sees the exact version injected into the session (no drift after later disk edits) and allows extension/parent instruction files to be inspected without widening workspace filesystem read routes.
4. **Honest semantics & strict capability gating**: Clearly label previews as read-only snapshots of current session context. Gate every drill-down affordance on daemon capabilities and optional UI callbacks so older daemons and Managed sessions never render dead buttons or trigger 404 requests.
5. **Bounded payloads & media safety**: Enforce server-side UTF-8 byte caps (default `256 KiB`, clamped to `[1 KiB, 256 KiB]`) and replace binary `inlineData` / `fileData` payloads with text placeholders instead of dumping base64 to the browser.

### 4.2 Route Ownership & Transport Surface

All new daemon endpoints belong strictly to the **`live-session-owner`** ownership scope and use `withOwnerReadSession` in `packages/serve/src/routes/session.ts` (matching `GET /session/:id/context-usage`). Unknown, untrusted, ambiguous, bootstrapping, draining, or removed runtime states must follow `withOwnerReadSession`'s declared failure semantics and must never fall back to the primary runtime.

| Phase    | ACP Ext Method (`SERVE_STATUS_EXT_METHODS`)  | Daemon HTTP Route                         | ACP-HTTP Method (`dispatch.ts`)        | Ownership Scope                           | Hibernation (`HYDRATING_ACP_EXT_METHODS`) | Capability Tag                   |
| -------- | -------------------------------------------- | ----------------------------------------- | -------------------------------------- | ----------------------------------------- | ----------------------------------------- | -------------------------------- |
| Existing | `qwen/status/session/context_usage`          | `GET /session/:id/context-usage`          | `_qwen/session/context_usage`          | `live-session-owner` (`ownerReadHandler`) | Hydrating                                 | `session_context_usage`          |
| Phase 1  | `qwen/status/session/context_usage_item`     | `GET /session/:id/context-usage/item`     | `_qwen/session/context_usage_item`     | `live-session-owner` (`ownerReadHandler`) | Hydrating                                 | `session_context_usage_content`  |
| Phase 2  | `qwen/status/session/context_usage_messages` | `GET /session/:id/context-usage/messages` | `_qwen/session/context_usage_messages` | `live-session-owner` (`ownerReadHandler`) | Hydrating                                 | `session_context_usage_messages` |

Notes:

- Both new ACP ext methods are included in `HYDRATING_ACP_EXT_METHODS` (`packages/cli/src/acp-integration/session/idle-session-hibernation.ts`) because reading live context content requires `activeChat.getHistoryShallow()` and session config. Since they are triggered strictly by explicit user clicks (never by background polling), they do not defeat idle hibernation.
- Both new HTTP routes must be registered in `packages/serve/src/server/telemetry.ts` and pinned in `packages/serve/src/routes/session-route-table.test.ts`.
- Secondary workspaces: `GET /session/:id/context-usage/item` and `GET /session/:id/context-usage/messages` resolve their owning runtime through `withOwnerReadSession` (identical to `GET /session/:id/context-usage`), so sessions owned by secondary workspaces stay strictly inside their owning runtime.
- Virtual subagent sessions: if a virtual subagent session ID is passed and not supported by live context inspection, return the same structured error behavior as `GET /session/:id/context-usage` rather than falling back to the parent or primary runtime.

### 4.3 Capability Gating & Backward Compatibility

1. **`packages/sdk-typescript/src/daemon/capabilities.ts`**:
   - Phase 1 adds `session_context_usage_content: { since: 'v1' }`.
   - Phase 2 adds `session_context_usage_messages: { since: 'v1' }`.
   - The 0.x CLI opts into both inspection methods (`supportsContextUsageItem` and `supportsContextUsageMessages`). Until the new child implements them, its daemon exposes only the usage summary. Startup, runtime discovery, and ACP initialization each consult the corresponding host capability flag.
2. **`packages/serve/src/capability-parity.ts`**:
   - Both tags are registered with `NO_MANAGED_EQUIVALENT('Managed diagnostics snapshots carry bounded token aggregates only and do not expose raw session prompt or history payloads')`.
3. **`packages/web-shell/client/daemon/chat-capabilities.ts`**:
   - `session_context_usage_messages` maps to no shared chat region; the Messages entry is gated by the `getContextUsageMessages` action.
4. **Backward compatibility**:
   - **Daemons without `session_context_usage_content`** include older versions, execution sandboxes and hosts whose ACP child lacks item reads. Web Shell still shows the summary and skips `GET /session/:id/context-usage/item`. Workspace instructions with an `absolutePath` keep the `onOpenMemoryFile` → `readContextInstructionFile` fallback. Other rows stay static.
   - **Older clients** ignore the optional `startupContextItems` and `skillToolDefinitionTokens` fields on `ServeSessionContextUsage` and keep rendering `breakdown.startupContext` unchanged.
   - **Managed sessions**: `ManagedContextUsagePanel` passes neither `onInspectContextItem` nor `onOpenContextMessages`, so the shared `ContextUsagePanel` / `ContextUsageMessage` renders zero drill-down affordances and preserves tenant isolation.

### 4.4 Shared Context Collector & Category Resolution

`packages/cli/src/ui/commands/contextCommand.ts` owns the shared read-only collector (`resolveContextSnapshot`), which captures one consistent in-memory snapshot per read from `config` and `activeChat` and performs `startupContext` classification. `packages/cli/src/ui/commands/context-inspector.ts` imports that collector to format one requested item and is called through `packages/cli/src/acp-integration/context-usage-item.ts` (used by `acpAgent.ts`):

1. **`systemPrompt`**:
   - **Source**: Resolve the effective non-memory system prompt layers used by `LlmClient` / `LlmChat`:
     - Base system prompt (`getMainSessionBaseSystemPrompt(config)`)
     - Optional omni media guidance (`buildOmniMediaGuidanceSection(config)` from `@qwen-code/qwen-code-core/omni/media-guidance.js`, when non-empty)
     - Optional appended system prompt (`config.getAppendSystemPrompt()`, when non-empty)
     - Optional `SessionStart` additional context (exposed via a small read-only getter `LlmChat.getSessionStartContext?.()`, when non-empty)
   - **Accounting consistency**: `collectContextData` uses the same resolved text for `breakdown.systemPrompt` (when optional layers are absent, output is byte-identical to today's `getMainSessionBaseSystemPrompt(config)`).
   - **Preview (`category=systemPrompt`, `itemKey` omitted or `'base'`)**: Returns Markdown/text content with clear section headers only when multiple layers are present, plus a brief `note` explaining that instruction files (`instructionFiles`) and auto-memory (`memoryFiles`) are billed and inspectable separately.

2. **`instructionFiles`**:
   - **Source**: Each matched block from `parseMemoryFiles(config.getUserMemory(), ...)` retains its exact injected `content` slice in the shared snapshot alongside `path`, `tokens`, optional `absolutePath`, and a deterministic `key` (e.g., `<index>:<path>` so duplicate display labels never collide). When `userMemory` has no `--- Context from: ... ---` markers, the single fallback `memory` entry likewise carries a deterministic `key` (`0:memory`) and the raw `userMemory` slice.
   - **Preview (`category=instructionFiles`, `itemKey=<key>`)**: Returns the exact injected content slice (`format: 'markdown'` or `'text'`). This works uniformly for workspace files, global memory files, parent-directory files, and extension context files without opening any new disk-read surface.
   - **Fallback**: When connected to a daemon without `session_context_usage_content`, `ContextUsagePanel` still falls back to `onOpenMemoryFile` for rows that carry `absolutePath`.

3. **`memoryFiles` (`autoMemory`)**:
   - **Source** includes the policy prompt (`config.getAutoMemoryPrompt()`), retained `AUTO_MEMORY_SNAPSHOT_METADATA` parts in the projected request and any pending part generated by `getAutoMemorySnapshot`.
   - **Breakdown compatibility**: Keep the single `memoryFiles` row (`path: t('auto memory')`, plus stable `key: 'auto-memory'`) so existing `/context` text formatting and tests stay compatible.
   - **Preview (`category=memoryFiles`, `itemKey='auto-memory'`)**: Returns a clearly sectioned Markdown document showing:
     - `## Auto-memory instructions` (`config.getAutoMemoryPrompt()`, when non-empty)
     - `## Memory catalog snapshot` for each full snapshot
     - `## Memory catalog update` for incremental changes. Preserve the original text and request order of snapshots and their updates.
     - `## Pending catalog snapshot (next turn)` or `## Pending catalog update (next turn)` when a part is pending

4. **`builtinTools` & `mcpTools`**:
   - **Source**: `toolRegistry.getFunctionDeclarations()` (matching `collectContextData`, including code-mode generated declarations and excluding hidden tools).
   - **Key mapping**:
     - `builtinTools`: `itemKey` = `declaration.name`.
     - `mcpTools`: `itemKey` = `${tool.serverName}__${tool.serverToolName || tool.name}` (the exact display key emitted by `collectContextData`, resolved via the same `DiscoveredMCPTool` lookup). Note: `McpDetails` in `ContextUsageMessage.tsx` currently strips the `server__` prefix for display; UI wiring must preserve the full `server__tool` key as `itemKey` when invoking `onInspectContextItem`.
   - **Preview**: Pretty-printed JSON (`JSON.stringify(declaration, null, 2)`, `format: 'json'`).

5. **`skills`**:
   - **Source**:
     - Per-skill listing snippet: exact `<skill>...</skill>` XML entry after any budget trimming extracted from `prelude.skillListing` + `tailSkillListings` (or `buildAvailableSkillsReminder(config)` before a chat exists). This covers both skills and model-invocable commands/workflows listed inside `<available_skills>` (the latter have listing entries only and return `404` for `part='body'`).
     - Loaded skill body: exact string(s) from `loadedContentNames` whose mapped name equals the requested skill.
     - Skill tool declaration: the `ToolNames.SKILL` entry from `toolRegistry.getFunctionDeclarations()` (which `collectContextData` bills under `skills` rather than `builtinTools`), exposed via `itemKey='__skill_tool__'` or a dedicated inspectable sub-row / summary so every token in `breakdown.skills` is accountable.
   - **Preview (`category=skills`, `itemKey=<skillName>`, `part='all' | 'listing' | 'body'`)**:
     - `part='listing'`: returns the `<skill>...</skill>` listing entry as sent to the model.
     - `part='body'`: returns the loaded skill body content (or `404` / not-loaded status if not currently loaded).
     - `part='all'` (default): renders a sectioned Markdown view containing the listing entry and, if loaded, the loaded body section with token counts.

6. **`startupContext`**:
   - **Source**: Every non-skill-listing text part in `withoutAutoMemorySnapshots(history.slice(0, preludeLength))`, classified deterministically into `startupContextItems: ServeContextStartupDetail[]`:
     - `mcp_instructions`: matches `buildMcpServerInstructionsReminder` output marker
     - `agent_roster`: starts with `Agent roster: available subagent_type values.` inside `<system-reminder>`
     - `environment`: matches `buildStartupContextReminder` / `getEnvironmentContext` (or legacy non-reminder env text + ack pair)
     - `git_snapshot`: matches the git snapshot reminder emitted by `getInitialChatHistory`
     - `deferred_tools`: matches `buildDeferredToolsReminder` output marker
     - `other`: fallback for any unrecognized startup prelude part (keyed `other:0`, `other:1`, ... so no tokens are ever dropped)
   - **Stable key**: `<kind>` when unique, or `<kind>:<ordinal>` when multiple parts share a kind (e.g., `environment`, `git_snapshot`, `other:0`).
   - **Summary payload update**: Add optional `startupContextItems?: ServeContextStartupDetail[]` to `HistoryItemContextUsage`, `ServeSessionContextUsage`, `DaemonSessionContextUsage`, and `ContextUsageView` (populated only when `showDetails === true`, mirroring `builtinTools`/`mcpTools`/`instructionFiles`/`memoryFiles`/`skills`). `breakdown.startupContext` equals the sum of `startupContextItems` tokens.
   - **Preview (`category=startupContext`, `itemKey=<key>`)**: Returns the exact prelude text for that part (`format: 'text'` or `'markdown'`).

7. **`messages` (Phase 2)**:
   - **Source**: `conversationHistory = withoutAutoMemorySnapshots(history.slice(preludeLength))`, indexed `0 .. conversationHistory.length - 1`.
   - **Index projection (`GET /session/:id/context-usage/messages`)**: Produces lightweight per-entry metadata without full bodies (see Section 6.2 for exact classification and billing attribution).
   - **Single-entry / single-part preview (`GET /session/:id/context-usage/item?category=messages&itemKey=<entryIndex>[&part=<partIndex>]`)**:
     - When `part` is omitted: formats all parts of entry `entryIndex` sequentially in a structured Markdown/text view (with per-part headers showing part type, tool name/id, and estimated tokens).
     - When `part=<partIndex>` is provided: returns only that single part's formatted text/JSON (e.g., one large `functionResponse` JSON or one `<system-reminder>` text block), maximizing useful bytes within the `256 KiB` cap.

### 4.5 Wire Schemas

#### Extension to existing `ServeSessionContextUsage` / `DaemonSessionContextUsage` / `ContextUsageView`

```ts
export type ContextStartupItemKind =
  | 'mcp_instructions'
  | 'agent_roster'
  | 'environment'
  | 'git_snapshot'
  | 'deferred_tools'
  | 'other';

export interface ContextStartupDetail {
  key: string;
  kind: ContextStartupItemKind;
  label: string;
  tokens: number;
}

// Existing detail interfaces gain an optional deterministic `key?: string`
// where display labels can collide (e.g., instructionFiles / memoryFiles).
// ContextUsageView adds:
//   startupContextItems?: ContextStartupDetail[];
//   skillToolDefinitionTokens?: number;
```

#### Phase 1: Single-item read (`GET /session/:id/context-usage/item`)

Request parameters:

```ts
export type ContextUsageInspectCategory =
  | 'systemPrompt'
  | 'builtinTools'
  | 'mcpTools'
  | 'instructionFiles'
  | 'memoryFiles'
  | 'skills'
  | 'startupContext'
  | 'messages';

export interface DaemonSessionContextUsageItemOptions {
  category: ContextUsageInspectCategory;
  itemKey?: string;
  part?: string;
  maxBytes?: number;
  /** Content digest fingerprint of the message window (messages category only); a mismatch is rejected as 404. */
  snapshotRevision?: string;
}
```

Response payload (`ServeSessionContextUsageItemStatus` / `DaemonSessionContextUsageItemStatus`):

```ts
export interface DaemonSessionContextUsageItemStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  workspaceRoot?: string;
  item: {
    category: ContextUsageInspectCategory;
    itemKey: string;
    part?: string;
    title: string;
    format: 'markdown' | 'json' | 'text';
    content: string;
    estimatedTokens: number;
    byteLength: number;
    /** Present for `truncation: 'bytes'`; omitted when the full size is unknown. */
    totalBytes?: number;
    truncated: boolean;
    /** `'bytes'` for the 256 KiB clamp; `'elided'` when the bounded serializer omitted content. */
    truncation?: 'bytes' | 'elided';
    /** Optional honesty note (e.g., pending next-turn injection, separate billing). */
    note?: string;
  };
}
```

When `truncation === 'elided'` the original full byte size is not walked or fabricated; clients treat `byteLength` as a lower bound and render `≥ <byteLength>` instead of a shown/total ratio.

HTTP parameter validation & error semantics for `/item`:

- `part` parameter rules:
  - `skills`: omitted, `'all'`, `'listing'`, or `'body'`.
  - `messages` (Phase 2): omitted or a non-negative base-10 integer string (`'0'`, `'1'`, ...) referencing `partIndex`.
  - All other categories: must be omitted (supplying `part` returns `400`).
- `400`: invalid/missing `category`, unsupported `category` (e.g., `messages` on a Phase-1-only daemon), invalid `itemKey`/`part`/`maxBytes`.
- `404`: requested `itemKey` no longer exists in the live session (e.g., session was compressed, tool/skill unloaded, or index moved out of range). Frontend shows a clean non-fatal notice and offers Refresh.
- Runtime/session ownership failures (`404`/`409`/`503` etc.): handled uniformly by `withOwnerReadSession`.

#### Phase 2: Messages index (`GET /session/:id/context-usage/messages`)

Request parameters:

```ts
export type ContextMessageSort = 'order' | 'tokens_desc';
export type ContextMessageFilter =
  | 'all'
  | 'compressed'
  | 'reminder'
  | 'tool'
  | 'user_model';

export interface DaemonSessionContextUsageMessagesOptions {
  offset?: number;
  limit?: number;
  sort?: ContextMessageSort;
  filter?: ContextMessageFilter;
}
```

Response payload (`ServeSessionContextUsageMessagesStatus` / `DaemonSessionContextUsageMessagesStatus`):

```ts
export type ContextMessageKind =
  | 'compressed_summary'
  | 'post_compact_attachment'
  | 'system_reminder'
  | 'task_notification'
  | 'tool_call'
  | 'tool_response'
  | 'user'
  | 'model'
  | 'unknown';

export interface ContextMessagePartSummary {
  partIndex: number;
  kind:
    | 'text'
    | 'system_reminder'
    | 'memory_recall'
    | 'task_notification'
    | 'function_call'
    | 'function_response'
    | 'media'
    | 'thought';
  label: string;
  estimatedTokens: number;
  /** Set when another category (e.g., `skills`) already bills this part. */
  billedCategory?: 'skills';
  previewText: string;
  mimeType?: string;
}

export interface ContextMessageIndexEntry {
  /** Zero-based index inside current `conversationHistory`. */
  index: number;
  role: 'user' | 'model' | 'unknown';
  kind: ContextMessageKind;
  estimatedTokens: number;
  /** Tokens billed to `messages` (excludes parts already billed to `skills`). */
  messagesBilledTokens: number;
  previewText: string;
  partCount: number;
  parts: ContextMessagePartSummary[];
  hasMedia: boolean;
  /** Present when the entry belongs to a compressed prefix block. */
  isCompressedPrefix?: boolean;
}

export interface DaemonSessionContextUsageMessagesStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  workspaceRoot?: string;
  /** Content digest fingerprint of the effective message window to detect staleness on pagination and drill-down. */
  snapshotRevision: string;
  totalEntries: number;
  filteredEntries: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  totalEstimatedTokens: number;
  compressedPrefixCount: number;
  entries: ContextMessageIndexEntry[];
}
```

#### Backend-Neutral UI Contract (`packages/web-shell/client/components/artifacts/contextUsageView.ts`)

Keep `contextUsageView.ts` strictly daemon-free (zero imports from `@qwen-code/sdk` or `client/daemon/`):

```ts
export interface ContextInspectRequest {
  category:
    | 'systemPrompt'
    | 'builtinTools'
    | 'mcpTools'
    | 'instructionFiles'
    | 'memoryFiles'
    | 'skills'
    | 'startupContext'
    | 'messages';
  itemKey: string;
  part?: string;
  /** Fallback display title before async fetch settles. */
  label: string;
}
```

`ContextUsagePanel` and `ContextUsageMessage` accept optional callbacks:

- `onInspectContextItem?: (request: ContextInspectRequest) => void` (Phase 1)
- `onOpenContextMessages?: () => void` (Phase 2)
- `onOpenMemoryFile?: (file: ContextUsageMemoryDetail) => void` (preserved for backward compatibility when `onInspectContextItem` is absent)

### 4.6 Size Limits, Truncation & Media/Binary Redaction

- **Byte cap**: Default `MAX_CONTEXT_INSPECT_BYTES = 256 * 1024` (256 KiB), matching `readContextInstructionFile`. Requests may pass a smaller `maxBytes` (clamped to `[1024, 262_144]`).
- **UTF-8 safe truncation**: Truncate on valid UTF-8 / UTF-16 code-point boundaries (never splitting a multi-byte sequence or surrogate pair), returning `byteLength`, `totalBytes`, `truncated: true`, and `truncation: 'bytes'` for the byte clamp. Bounded serializer elision (node/character/depth caps) also sets `truncated: true` with `truncation: 'elided'`, omitting `totalBytes` and treating `byteLength` as a lower bound (`≥ byteLength`) instead of re-walking unsanitized payloads.
- **Media / binary parts**:
  - Top-level `part.inlineData` / `part.fileData` and nested `functionResponse.parts` media entries are never serialized as base64.
  - Project them as readable placeholders: `[media: ${mimeType || 'binary'}, ~${imageTokenEstimate} tokens (estimated)]` (for `fileData`, include `fileUri` only if safe/non-data-URI).
- **Non-text opaque metadata**: `part.thoughtSignature` (opaque provider signature blobs) is omitted from displayed text and summarized as `(signature omitted)` if present.
- **No secret invention or disk expansion**: Because inspection only returns strings already present in the live session's context window (or tool/system declarations already sent to the model), it does not read any additional files, environment variables, or credentials beyond what the session already holds for LLM inference.

## 5. Phase 1: Non-Conversation Context Read-Only Preview

### 5.1 Scope & Affected Packages

- **`packages/core`**:
  - `packages/core/src/core/llm-chat.ts`: add a minimal read-only getter `getSessionStartContext(): string | undefined` so `context-inspector.ts` can inspect active `SessionStart` hook context without bypassing encapsulation.
- **`packages/cli`**:
  - `packages/cli/src/ui/commands/contextCommand.ts`: hosts the shared read-only collector (`resolveContextSnapshot`) and `startupContext` part classification, populates `startupContextItems` (when `showDetails` is true), attaches deterministic `key` to `instructionFiles`/`memoryFiles`, and shares `systemPrompt` resolution.
  - `packages/cli/src/ui/commands/context-inspector.ts` (kebab-case per repo convention): imports `resolveContextSnapshot` and formats one requested item with bounded single-item content reading for the 7 non-conversation categories.
  - `packages/cli/src/ui/types.ts`: add `ContextStartupDetail` and optional `startupContextItems` on `HistoryItemContextUsage` (plus optional `key` on `ContextMemoryDetail`).
  - `packages/cli/src/acp-integration/acpAgent.ts`: handle `SERVE_STATUS_EXT_METHODS.sessionContextUsageItem`.
  - `packages/cli/src/acp-integration/session/idle-session-hibernation.ts`: add `SERVE_STATUS_EXT_METHODS.sessionContextUsageItem` to `HYDRATING_ACP_EXT_METHODS`.
- **`packages/acp-protocol`** defines the child method, `ServeContextStartupDetail`, `ServeSessionContextUsageItemOptions`, `ServeSessionContextUsageItemStatus`, `parseContextUsageItemOptions`, and optional `startupContextItems`/`skillToolDefinitionTokens` on `ServeSessionContextUsage`; `packages/acp-bridge/src/status.ts` re-exports them and adds `sessionContextUsageItem` to `SERVE_STATUS_EXT_METHODS`.
- **`packages/qwen`** keeps the usage summary but omits the optional `startupContextItems` and `skillToolDefinitionTokens` fields. Its host does not advertise item reads until the child implements them.
- **`packages/serve`**
  - `packages/serve/src/routes/session.ts` binds the owner via `withOwnerReadSession`. The handler in `routes/context-usage-item.ts` validates query parameters and disables response caching.
  - `packages/serve/src/acp-http/dispatch.ts`: add `_qwen/session/context_usage_item` handler.
  - `packages/serve/src/server/telemetry.ts`, `packages/serve/src/capability-parity.ts`, `packages/serve/src/routes/session-route-table.test.ts`, and `packages/serve/src/__tests__/server-test-fixture.ts`.
- **`packages/acp-bridge`**:
  - `packages/acp-bridge/src/status.ts`: re-export the `packages/acp-protocol` context-status types (`ServeContextStartupDetail`, `ServeSessionContextUsageItemStatus`, optional `startupContextItems` on `ServeSessionContextUsage`) and add `sessionContextUsageItem` to `SERVE_STATUS_EXT_METHODS`.
  - `packages/acp-bridge/src/bridgeTypes.ts` & `packages/acp-bridge/src/session/session-control-plane.ts`: add `getSessionContextUsageItem(sessionId, opts)`.
- **`packages/sdk-typescript`**:
  - `packages/sdk-typescript/src/daemon/capabilities.ts`: add `session_context_usage_content`.
  - `packages/sdk-typescript/src/daemon/types.ts`: add `DaemonContextStartupDetail`, `DaemonSessionContextUsageItemOptions`, `DaemonSessionContextUsageItemStatus`, optional `startupContextItems`.
  - `packages/sdk-typescript/src/daemon/DaemonClient.ts` & `DaemonSessionClient.ts`: add `sessionContextUsageItem(...)` / `contextUsageItem(...)`.
- **`packages/web-shell`**:
  - `client/daemon/chat-capabilities.ts`, `client/daemon/session/types.ts`, `client/daemon/session/actions.ts`, `client/daemon/index.ts`, `client/daemon-react-sdk.ts`: wire `getContextUsageItem` on `DaemonSessionActions`; the independent accessor is the single inspection gate (no duplicate chat-capability flag).
  - `client/components/artifacts/contextUsageView.ts`: add neutral types (`ContextStartupDetail`, `ContextInspectRequest`).
  - `client/components/artifacts/context-inspector-messages.ts`: dedicated 6-locale (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`, `ja`) message table for context inspection labels/notices so new strings do not bloat the main `i18n` bundle pulled into `packages/web-templates`.
  - `client/components/messages/ContextUsageMessage.tsx`: render `startupContextItems` under `Startup context`; enable clickable detail rows for all non-conversation categories and a subtle inspect button for `System prompt` (and `Skill tool` schema under `Skills`) when `onInspectContextItem` is supplied.
  - `client/components/artifacts/ContextUsagePanel.tsx`, `SessionAnalyticsTabPanel.tsx`, `ArtifactPanel.tsx`, and `App.tsx`: wire `onInspectContextItem` to fetch `getContextUsageItem` and open/focus a read-only preview tab in `ArtifactPanel`.

### 5.2 UI Interaction & `ArtifactPanel` Reuse

- **Zero visual bloat on default view**: `ContextUsagePanel` keeps its existing compact layout and collapsed-by-default detail sections.
  - When a user expands `Built-in tools`, `MCP tools`, `Instruction files`, `Auto memory`, `Skills`, or `Startup context`, each item name renders as an interactive button (reusing `detailNameButton` styling) if `onInspectContextItem` is present.
  - Under `Skills`: clicking the skill name opens `part='all'` (listing + loaded body); if `bodyLoaded` sub-row is shown, clicking it opens `part='body'` directly.
  - For `System prompt` (which has no child list): display a compact icon/text button at the trailing edge of the row (`Inspect` / `查看`) when `onInspectContextItem` is present, stopping event propagation so it never conflicts with disclosure controls.
- **Preview Tab behavior**:
  - Reuse `ArtifactPanel`'s `previewOnly: true` read-only viewer (or a small read-only `context_item` preview banner inside the existing read-only preview renderer showing: read-only context snapshot notice, category, estimated tokens, truncation banner when `truncated === true`, manual Refresh button, and Copy button).
  - Deduplicate tabs by `context-item:${sessionId}:${category}:${itemKey}:${part ?? 'all'}` so clicking the same item focuses its tab rather than stacking duplicates.
  - Display a localized response `format` label (`json`, `markdown` or `text`) and a formatted token count alongside the original read-only text. Render the content literally without executing HTML or following links.
  - **Stale/404 handling**: If the item disappeared between summary load and click (e.g., after compression or tool unload), display a clear inline toast/state prompting the user to refresh/retry rather than a raw HTTP error. Failed reads are not cached: refreshing the preview or clicking Inspect again retries the failed read. Successful previews stay cached until refresh or close.

### 5.3 Multi-Workspace, Split-Pane & Secondary-Session Ownership

- Secondary sessions and split panes in `App.tsx` (including restored `context_usage` tabs) construct session-bound `sessionActions` pointing at `workspace.client.sessionContextUsage(sessionId, opts)`.
- Phase 1 must bind `getContextUsageItem` to that **same `tab.sessionId` and owning workspace client**, never reading from the active primary pane's `connection.sessionId`.
- Context preview tabs are tagged with `sourceSessionId: sessionId` so session switches / pane cleanup follow the same ownership lifecycle as `context_usage` tabs.

## 6. Phase 2: Structured `messages` Window Inspector

### 6.1 Scope & Entry Point

- Entry point: On the `Messages` category row in `ContextUsagePanel`, when `onOpenContextMessages` is present (gated on `session_context_usage_messages` + `session_context_usage_content`), render a compact `Inspect` / `查看` button matching `System prompt`.
- Clicking it opens or focuses a dedicated session-owned tab in `ArtifactPanel`: `kind: 'context_messages'`, id `context-messages:${sessionId}` (one tab per session, deduplicated and restored/cleaned up alongside `context_usage`).
- Managed sessions and daemons lacking `session_context_usage_messages` do not pass `onOpenContextMessages` and render `Messages` as a static row.

### 6.2 Message Classification & Billing Transparency

The backend projects `conversationHistory = withoutAutoMemorySnapshots(history.slice(preludeLength))` using the exact same helpers as `contextCommand.ts` and `environmentContext.ts`:

1. **Compressed prefix detection**: Compute `getStartupContextLength(conversationHistory, { includeCompressed: true })` (when `getStartupContextLength(conversationHistory) === 0`) on the already-filtered `conversationHistory` to mark leading compressed summary + model ack + post-compact attachment/bridge entries (`isCompressedPrefix: true`, `kind: 'compressed_summary'` or `'post_compact_attachment'`).
2. **Structural reminders & notifications**:
   - User entries matching `isSystemReminderContent(entry)` -> `kind: 'system_reminder'` (model responses quoting `<system-reminder>` keep `kind: 'model'`).
   - Classify a user entry as `task_notification` only when it contains complete notification envelopes and optional reminders. Mixed prompts keep their user or tool classification and remain discoverable by notification part. Quoting an opening tag alone has no effect.
   - Individual parts carrying `AUTO_MEMORY_RECALL_METADATA` -> part `kind: 'memory_recall'`.
3. **Tool calls & tool responses**:
   - Entries containing `functionCall` parts -> `kind: 'tool_call'` (part label: tool name).
   - Entries containing `functionResponse` parts -> `kind: 'tool_response'` (part label: tool name).
4. **Cross-category billing transparency (`skills`)**:
   - `collectContextData` excludes tail `<available_skills>` reminders (`measureTailSkillListings`) and tracked `skill` tool response bodies (`consumeBilledSkillBody`) from `breakdown.messages` because they are already billed under `breakdown.skills`.
   - Phase 2 preserves those entries in the chronological window (so users see the true order sent to the model) while tagging the corresponding parts with `billedCategory: 'skills'` and reporting both `estimatedTokens` (full entry size) and `messagesBilledTokens` (contribution to `breakdown.messages`). Thus the sum of `messagesBilledTokens` matches `breakdown.messages` exactly with zero mysterious discrepancy.
5. **Filtering & sorting**:
   - `filter`: `'all' | 'compressed' | 'reminder' | 'tool' | 'user_model'`.
   - `sort`: `'order'` (chronological window order, default) or `'tokens_desc'` (largest token consumers first, breaking ties by `index` ascending).
   - Pagination: `offset` + `limit` (default `50`, max `100`).

### 6.3 UI Layout, Pagination, Sorting & Drill-Down

- **Header & honesty notice**:
  - Shows total entries in the effective context window, total estimated tokens, compressed-prefix badge (when `compressedPrefixCount > 0`), and a manual Refresh button.
  - Displays a concise honesty banner: _"Read-only view of the session's current in-memory context window (reflects compaction, slimming, and injected reminders; not raw provider HTTP payloads)."_
- **Controls bar**:
  - Filter chips/select (`All`, `Compressed`, `Reminders`, `Tools`, `User & Model`).
  - Sort toggle (`Window order` / `Largest first`).
- **Entry list**:
  - Virtualized or bounded paginated list (50 per page + "Load more" / pagination controls) so even 500-entry windows stay responsive on desktop and mobile.
  - Each card shows `#index`, role badge, kind badge, `estimatedTokens` (plus a subtle _"billed under Skills"_ pill when `messagesBilledTokens !== estimatedTokens`), media placeholder badge when `hasMedia`, and a single-line `previewText` (≤ 240 chars).
- **On-demand full content drill-down**:
  - Clicking an entry expands an inline read-only detail drawer (or opens a read-only preview tab via a secondary "Open in tab" button) that fetches `GET /session/:id/context-usage/item?category=messages&itemKey=<index>` on demand.
  - Every message item/part request carries the `snapshotRevision` from the loaded index; if the content digest no longer matches, the server rejects the read as 404 and the panel shows an unavailable/refresh prompt instead of returning a possibly misaligned message.
  - For multi-part entries (e.g., a user turn with prepended reminders or a turn with multiple `functionResponse` parts), each part row can be fetched individually via `part=<partIndex>` so one large part does not consume the `256 KiB` budget for sibling parts.
  - Keep part controls mounted through loading, failure and retry so keyboard focus stays on the chosen control. REST, ACP HTTP and ACP WebSocket carry the same snapshot revision.
  - Includes a Copy button and truncation notice when `truncated === true`: `byteLength / totalBytes` for `truncation: 'bytes'`, and `≥ byteLength` for `truncation: 'elided'`.

## 7. Key Design Decisions & Rationale

| Decision                                         | Choice                                                                                                                                             | Rejected Alternative & Why                                                                                                                                                                                                     |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Summary vs. content transport                    | Separate on-demand `/context-usage/item` (+ Phase 2 `/context-usage/messages`) endpoints                                                           | Adding `?includeContent=true` to `/context-usage` would bloat every panel open, refresh, and compression reconciliation, and risk persisting megabytes into `/context` chat snapshots.                                         |
| Unified item endpoint across Phase 1 & Phase 2   | Single `GET /session/:id/context-usage/item` serves all 8 categories (Phase 1: 7 non-conversation categories; Phase 2 adds `category=messages`)    | Building a separate content endpoint for Phase 2 messages would duplicate truncation, media redaction, UTF-8 boundary handling, error semantics, and frontend preview plumbing.                                                |
| Instruction file content source                  | Read directly from session's loaded `userMemory` segments (with fallback to `readContextInstructionFile` on older daemons)                         | Expanding `/file` disk routes to extension or parent directories would widen filesystem sandbox boundaries and still show stale/drifted on-disk edits rather than what the session actually loaded.                            |
| `systemPrompt` additional layers                 | Share one resolver between `collectContextData` and item preview (base + optional media guidance + `appendSystemPrompt` + `SessionStart` context)  | Showing only `getMainSessionBaseSystemPrompt` while hiding `--append-system-prompt` or `SessionStart` hook context would mislead users debugging why the model behaves differently.                                            |
| `autoMemory` representation                      | Keep one `memoryFiles` row (`auto memory`) and present a sectioned preview (instructions + ordered catalog snapshots and updates)                  | Splitting `memoryFiles` into many synthetic rows would break existing `/context` formatting, CLI TUI layouts, and existing `contextCommand.test.ts` expectations without adding clear summary value.                           |
| Localization placement                           | Dedicated `context-inspector-messages.ts` module (6 locales) outside main `i18n` table                                                             | Adding new panel/inspector strings to main `packages/web-shell/client/i18n*.ts` inflates the `packages/web-templates` document export renderer bundle, which pulls the full main `i18n` table and enforces a strict size gate. |
| Frontend neutrality                              | Backend-neutral callbacks (`onInspectContextItem`, `onOpenContextMessages`) in `ContextUsagePanel` / `ContextUsageMessage` / `contextUsageView.ts` | Importing `@qwen-code/sdk` or `client/daemon/*` inside `ContextUsagePanel` would violate `chat-core/boundary.test.ts` and break Managed host isolation.                                                                        |
| Interactive controls inside `<details><summary>` | Put single-category `Inspect` buttons outside or stop propagation carefully with explicit ARIA labels                                              | Making the whole `<summary>` trigger preview would break collapsing/expanding categories on keyboard and touch devices.                                                                                                        |

## 8. Constraints & Guardrails

- **Module boundaries**:
  - `ContextUsagePanel.tsx`, `ContextUsageMessage.tsx`, and `contextUsageView.ts` must keep **zero daemon value imports** (`packages/web-shell/client/chat-core/boundary.test.ts` must stay green).
  - Production code in `packages/cli/src` must import `@qwen-code/qwen-code-core` from specific module paths, never the package barrel (`eslint.legacy-core-barrel-imports.mjs`).
  - File naming: `kebab-case.ts` for `.ts` files in `packages/cli`, `PascalCase.tsx` for React components.
- **Export bundle budget**:
  - Keep new context-inspection UI strings in dedicated `context-inspector-messages.ts` (not main `i18n` tables) and ensure `ContextUsageMessage.tsx` stays minimal so `packages/web-templates` export renderer budget stays within threshold.
- **Web Shell UI primitives & React 18/19**:
  - Reuse shared primitives under `packages/web-shell/client/components/ui`; any new portal/ref-forwarding wrapper must use `React.forwardRef` and `useWebShellPortalRoot()`.
- **Route ownership & tests**:
  - Every added daemon route must be classified (`live-session-owner`), use `withOwnerReadSession`, register in `telemetry.ts`, and update `session-route-table.test.ts`.
  - No fallback to primary runtime on any failure state.
- **No polling**:
  - Neither Phase 1 preview tabs nor Phase 2 `context_messages` tab may start interval timers; updates happen via explicit Refresh only.
- **Managed parity untouched**:
  - Both new capability tags are `NO_MANAGED_EQUIVALENT`; Managed UI renders identically to today with no dead controls.

## 9. Risks & Mitigations

| Risk                                                                                                | Impact                                                                                   | Mitigation                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live session mutates (compaction, tool/skill reload, new turn) between summary fetch and item click | Requested `itemKey` or `messages` `entryIndex` no longer matches (404 or shifted entry)  | Use stable semantic keys for Phase 1 (`declaration.name`, `server__tool`, `<kind>`, `<index>:<path>`) and include `snapshotRevision` in Phase 2; handle `404` gracefully with an inline "Context changed — Refresh" prompt instead of an error crash.                                                                  |
| Large tool schemas, system prompts, or tool outputs stall the daemon or browser DOM                 | Slow preview render or memory spike                                                      | Enforce strict server-side `256 KiB` default cap with UTF-8 safe truncation, serialize media as placeholders (never base64), paginate Phase 2 messages (`limit <= 100`), and fetch single message bodies strictly on demand.                                                                                           |
| Secondary-session or split-pane tab reads from the wrong (primary) session                          | Cross-session data leak in UI                                                            | Bind `getContextUsageItem` and `getContextUsageMessages` to each tab's owning `sessionId` and workspace client (matching `openContextUsagePanel` and restored tabs in `App.tsx`); verify `response.sessionId === requestedSessionId` before rendering.                                                                 |
| Clicking `Inspect` inside a `<details>` category row accidentally toggles disclosure                | Frustrating UX / broken keyboard navigation                                              | Keep `Inspect` on non-disclosure rows (`System prompt`, `Messages`) or stop event propagation cleanly on header actions; unit tests pin non-disclosure placement. Phase 1 validation in this PR is unit-coverage-only; automated Playwright desktop/mobile and Space/Enter keyboard tests are deferred to a follow-up. |
| Automated Playwright desktop/mobile browser verification is deferred for Phase 1                    | Keyboard/focus and visual regressions rely on unit tests in this PR                      | Recorded Phase 1 validation is unit-coverage-only; run the manual browser smoke flow when available and track the automated Playwright desktop + mobile suite (including Space/Enter keyboard checks) as a follow-up.                                                                                                  |
| `packages/qwen` child omits optional context detail fields                                          | Under serve + `qwen` child, Startup context sub-rows and the Skill tool row stay absent  | Recorded field-level parity gap: `packages/qwen` omits `startupContextItems` and `skillToolDefinitionTokens` and does not advertise `sessionContextUsageItem` until implemented; both wire fields remain optional with absent-field degradation preserved.                                                             |
| `systemPrompt` token delta when `appendSystemPrompt` or `SessionStart` context is present           | Existing `contextCommand.test.ts` expectations could shift if base-only behavior changes | Only include optional layers when non-empty; verify all existing `contextCommand.test.ts` cases remain unchanged and add dedicated tests for sessions with `appendSystemPrompt` / `SessionStart` context.                                                                                                              |
| Exporting HTML transcripts bundles new inspector code                                               | `packages/web-templates` size check fails                                                | Keep `ContextUsageMessage.tsx` changes tiny (just optional `startupContextItems` rendering and optional `onInspectContextItem` / `onOpenContextMessages` callbacks) and put all new inspector components and localization strings outside the transcript export entry graph.                                           |

## 10. Delivery Plan, Validation & Acceptance Criteria

### PR 1 — Phase 1: Non-Conversation Context Read-Only Preview

**Deliverables**:

- Shared `context-inspector.ts` + `startupContextItems` breakdown in `contextCommand.ts`.
- ACP ext method `qwen/status/session/context_usage_item` + `HYDRATING_ACP_EXT_METHODS` + `GET /session/:id/context-usage/item` + ACP-HTTP `_qwen/session/context_usage_item` + `telemetry.ts` + `session_context_usage_content` capability (`NO_MANAGED_EQUIVALENT`).
- `@qwen-code/acp-bridge`, `@qwen-code/sdk` (`DaemonClient` / `DaemonSessionClient`), and `web-shell` daemon SDK wiring.
- `ContextUsageMessage` / `ContextUsagePanel` / `ArtifactPanel` / `App.tsx` read-only preview tabs (including secondary-session binding and fallback to `readContextInstructionFile` on older daemons) + 6-locale `context-inspector-messages.ts`.

**Validation & Acceptance Criteria (Phase 1)**:

- Unit tests (`packages/cli`):
  - `context-inspector.test.ts` & `contextCommand.test.ts`: all 7 categories resolve exact content matching billed tokens; extension/parent instruction files resolve without disk access; `autoMemory` renders instructions, snapshots and incremental updates in request order; `startupContext` classifies all 6 kinds (`mcp_instructions`, `agent_roster`, `environment`, `git_snapshot`, `deferred_tools`, `other`); UTF-8 safe truncation at `maxBytes`; unknown keys resolve to `undefined`.
  - `acpAgent` / `idle-session-hibernation` / `serve` route tests (`session-route-table.test.ts`, owner-read isolation for secondary workspaces, ACP-HTTP dispatch); `packages/serve/src/server.context-usage-item.test.ts` owns the route-level `400` (invalid options including `category=messages` until Phase 2) and `404` (unknown key) assertions.
- Unit tests (`packages/sdk-typescript`, `packages/acp-bridge`):
  - Capability registry, `sessionContextUsageItem` query encoding, error propagation.
- Unit tests (`packages/web-shell`):
  - `ContextUsageMessage.test.tsx`, `ContextUsageMessage.neutral.test.tsx`, `ContextUsagePanel.test.tsx`, `ContextUsagePanel.source.test.tsx`, `ManagedContextUsagePanel.test.tsx`, `chat-core/boundary.test.ts`, `ArtifactPanel.test.tsx`, `ContextItemPreview.test.tsx`, `App.test.tsx`, `DaemonSessionProvider.open-scheduler.test.tsx`.
  - Verify: clicking each of the 7 categories opens a deduplicated read-only tab; Managed panel renders zero inspect buttons; a daemon without `session_context_usage_content` preserves `onOpenMemoryFile` fallback and hides unsupported inspect buttons; secondary-session tab calls its own session's reader and rejects mismatched `sessionId`. Supported controls must also appear when action binding precedes negotiation on cold start.
- Browser verification (Phase 1 validation in this PR is unit-coverage-only; automated Playwright desktop + mobile suite, including Space/Enter keyboard checks on `Inspect`, is deferred to a follow-up):
  - Manual smoke flow when run: open Context Usage panel, expand `Built-in tools`, `MCP tools`, `Instruction files` (including an extension/non-workspace item), `Auto memory`, `Skills`, `Startup context`, and click `System prompt`; verify read-only preview tab renders expected content, syntax format, truncation notice (when truncated), Copy, and Refresh without inserting transcript messages.
- Build & gates: `npm run build && npm run typecheck && npm run lint`, plus `packages/web-templates` export bundle check and two consecutive clean self-audit passes.

### PR 2 — Phase 2: Structured `messages` Window Inspector

**Deliverables**:

- Message-window projection & `category=messages` support in `context-inspector.ts`.
- ACP ext method `qwen/status/session/context_usage_messages` + `HYDRATING_ACP_EXT_METHODS` + `GET /session/:id/context-usage/messages` + ACP-HTTP `_qwen/session/context_usage_messages` + `telemetry.ts` + `session_context_usage_messages` capability (`NO_MANAGED_EQUIVALENT`).
- Bridge, SDK, and Web Shell daemon SDK wiring.
- `ContextMessagesPanel.tsx` (`kind: 'context_messages'` tab in `ArtifactPanel`), wired from the `Messages` row in `ContextUsagePanel` / `App.tsx`.

**Validation & Acceptance Criteria (Phase 2)**:

- Unit tests (`packages/cli`):
  - Classification of compressed prefix (`compressed_summary`, `post_compact_attachment`), `system_reminder`, `task_notification`, `tool_call`, `tool_response`, `user`, `model`, and `memory_recall` parts.
  - Exact accounting: sum of `messagesBilledTokens` across all entries equals `breakdown.messages`; tail skill listings and tracked skill bodies stay visible with `billedCategory: 'skills'`.
  - Media redaction (`inlineData` / `fileData` top-level and nested in `functionResponse.parts` emit placeholders, never base64) and `thoughtSignature` omission.
  - Filtering (`all` / `compressed` / `reminder` / `tool` / `user_model`), sorting (`order` / `tokens_desc`), pagination (`offset` / `limit`), and single-part drill-down (`category=messages&itemKey=<index>&part=<partIndex>`).
- Unit tests (`packages/web-shell`):
  - `ContextMessagesPanel.test.tsx`, `ContextUsagePanel.test.tsx`, `ArtifactPanel.test.tsx`, `ManagedContextUsagePanel.test.tsx`, `chat-core/boundary.test.ts`.
  - Verify capability gating (hidden without `session_context_usage_messages`), pagination, sort/filter toggles, stale `404` recovery, truncation banner, copy, and session-owned tab cleanup.
- E2E / Browser verification (Playwright, desktop + mobile):
  - Open `Messages` inspector from `ContextUsagePanel`, inspect a compressed session containing summary + reminders + tool call/response + media placeholder, switch between `Window order` and `Largest first`, filter by `Compressed` / `Tools`, expand a single part, verify read-only banner and zero base64 leaks.
- Build & gates: `npm run build && npm run typecheck && npm run lint`, plus `packages/web-templates` export bundle check and two consecutive clean self-audit passes.

## 11. Open Questions

1. **Preview tab deduplication granularity in Phase 1**:
   - _Options_: Deduplicate per item (`context-item:${sessionId}:${category}:${itemKey}:${part ?? 'all'}`), or reuse a single shared preview tab per session (`context-item:${sessionId}`).
   - _Default recommendation_: Start with per-item deduplication to match `openMemoryFilePreview` (`memory-file:${absolutePath}`) and allow side-by-side comparison of two MCP tool schemas or instruction files; consider a single-tab reuse mode only if users later report tab clutter.
2. **Skill tool schema entry point under `Skills`**:
   - _Default recommendation_: Include a synthetic inspectable detail row (e.g., `skill tool schema`) or header inspect action when `skillToolDefinitionTokens > 0` in the panel so users can account for the difference between `breakdown.skills` and the sum of individual skill rows without altering CLI `/context` text output.
3. **Should CLI `/context` also gain a subcommand (e.g., `/context inspect ...`) later?**
   - Out of scope for PR 1 and PR 2 to keep changes focused on Web Shell, but extracting `context-inspector.ts` in `packages/cli` makes a future CLI subcommand trivial if requested.

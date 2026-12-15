# Web Shell Context Request Inspector (P2)

[English](context-inspector-requests.md) | [简体中文](context-inspector-requests.zh-CN.md)

## Problem

The context usage panel shows how much of the context window is occupied and how each category estimates its share, but it cannot answer three follow-up questions grounded in real model traffic:

1. In what order did the safely displayable parts of an actual model request reach the provider adapter?
2. What changed between two actual model requests — specifically which entries were added, removed, or modified, and where do they sit?
3. When chat compression ran, what actually changed between the real model request before compression and the real model request after compression?

Using conversation transcripts to simulate request payloads is misleading because transcripts omit structural ordering, retain pre-compression history, and diverge from the live `GenerateContentParameters` sent to a model. At the same time, raw model requests contain sensitive internal prompts, hidden reasoning, credentials, headers, and arbitrary tool payloads that must never be recorded by default or exposed through a denylist.

## Goals & Non-Goals

### Goals

- Provide an opt-in, in-memory, session-scoped request inspector inside `packages/core` that records bounded, whitelist-projected views of actual main-session model requests.
- Expose ordered safe request inspection, request-to-request diffing, added/removed entry navigation, and evidence-backed before/after compression comparison in a dedicated `ContextRequestInspector` component wired minimally into `ContextUsagePanel.tsx`.
- Enforce strict security defaults: capture is off by default, never writes to disk, never enables OpenAI/provider raw logging, never triggers extra model calls, clears memory on disable/clear/session disposal, and isolates state per session and workspace.
- Clearly show unavailable or incomplete states when no live capture source or compression evidence exists instead of faking request views from transcripts.

### Non-Goals

- Do not alter `ContextUsageMessage.tsx`, P0 shared skill/tool/memory previews, or P1 composition/search panels.
- Do not expose system or developer instruction text, hidden reasoning (`thought` parts / signatures), HTTP headers, secrets, or raw tool call/response payloads.
- Do not capture or persist raw network HTTP frames, subagent requests, forked chat requests, or internal side-query prompts (such as title generation or compression summarizer calls).
- Do not add background polling or Managed Agent server API changes (Managed backends report `unavailable` honestly).

## Architecture & Security Model

### 1. Capture Point & Real Provider Boundary

All configured model providers in `packages/core` (`OpenAIContentGenerator`, `OpenAIResponsesContentGenerator`, `AnthropicContentGenerator`, Qwen Subscription/OAuth, and Google GenAI / Vertex AI `LlmContentGenerator`) are wrapped by `LoggingContentGenerator` (`packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts`).

`SessionRequestInspector` (`packages/core/src/core/request-inspector.ts`) hooks into `LoggingContentGenerator.generateContent` and `generateContentStream`:

- **Capture boundary**: pre-provider-adapter `GenerateContentParameters` right before dispatch to the concrete provider adapter, enriched with provider-reported `usageMetadata` (`promptTokenCount`, `cachedContentTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount`) and final outcome (`success` / `error` / `cancelled`) once the response completes.
- **Explicit boundary disclosure**: The UI states clearly that entries reflect the ordered request handed to the provider adapter, not raw wire HTTP frames. Provider adapters still perform wire serialization (header attachment, tool schema conversion, and provider-specific media caps such as image eviction) without exposing wire headers or credentials here.
- **Scope filtering**: Internal prompts (`isInternalPromptId`), all auxiliary `BaseLlmClient` / `runSideQuery` calls (`runWithRequestInspectorSuppressed` AsyncLocalStorage, covering cold and cache-sharing compression summarizers, next-speaker checks, title generation, and prompt suggestions even when reusing a turn's `promptId`), subagent runs (`subagentIdentityContext` / `subagentNameContext`), and suppressed/forked recordings (`isChatRecordingSuppressed`) are excluded so the timeline contains only the owning main session's actual conversation model requests.

### 2. Default-Off, Opt-In, Bounded Memory, and Clear-on-Close

- Every ACP `Session` instantiates a `SessionRequestInspector(config, sessionId)` stored in a `WeakMap<object, SessionRequestInspector>` keyed by `Config` and checked against `sessionId` (never inherited by derived subagent configs).
- Default state is `enabled = false`. When disabled, `LoggingContentGenerator` performs an O(1) boolean check with zero projection and zero allocation.
- Turning capture on requires an explicit user action (`POST /session/:id/context-requests/capture` with `{ action: 'enable' }`).
- Memory limits per session:
  - `MAX_CAPTURED_REQUESTS = 12` (oldest evicted first, `truncated: true` flagged)
  - `MAX_ENTRIES_PER_REQUEST = 80` (overflow summarized as omitted tail count)
  - `MAX_PREVIEW_CHARS = 240` per safe excerpt
  - `MAX_TOOL_NAMES = 20`, `MAX_TOOL_ARG_KEYS = 8`
  - `MAX_SESSION_BYTES = 256 KiB` serialized estimate hard cap (evicts oldest requests and trims excerpts if needed)
  - `MAX_COMPRESSION_EVENTS = 8`
- **Clear on close/disable**:
  - `action: 'disable'` sets `enabled = false`, clears all captured requests and compression records immediately, and rotates the per-session HMAC salt.
  - `action: 'clear'` empties captured requests and compression records while keeping the current enabled flag.
  - Session `/clear` (`rebindGoalRuntimeForNewSession`) and `Session.dispose()` call `inspector.dispose()`, wiping all buffers permanently.

### 3. Whitelist-Only Projection (Never Denylist Raw Text)

The projector constructs brand-new safe objects from scratch and never retains or clones raw request objects:

| Request Source                                                                                                           | Projected `kind`                           | `visibility`                                         | Exposed Fields                                                                                                                                         | Never Exposed                                                            |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `config.systemInstruction`                                                                                               | `system_instruction`                       | `omitted` (`internal_instruction`)                   | order, estimated tokens, salted fingerprint                                                                                                            | Instruction text                                                         |
| `config.tools`                                                                                                           | `tool_declarations`                        | `metadata_only`                                      | order, tool count, sanitized tool names (<=20), estimated tokens, salted fingerprint                                                                   | Parameter schemas, descriptions, MCP config                              |
| Startup context / `<system-reminder>` / `<task-notification>` / `<qwen:session-start-context>` / date & memory snapshots | `system_context`                           | `omitted` (`internal_instruction`)                   | order, estimated tokens, salted fingerprint                                                                                                            | Internal text or reminder payload                                        |
| Post-compression summary prefix & bridge                                                                                 | `compaction_summary` / `compaction_bridge` | `metadata_only` / `omitted` (`internal_instruction`) | order, estimated tokens, salted fingerprint                                                                                                            | Recovery prompt template, embedded post-compact files                    |
| `role === 'user'` plain visible text                                                                                     | `user_message`                             | `safe_excerpt`                                       | order, stripped-of-internal-blocks & secret-redacted excerpt (<=240 chars), char count, truncated/redacted flags, estimated tokens, salted fingerprint | Embedded `<system-reminder>` blocks, credentials/secrets, full long text |
| `role === 'model'` visible text (`!part.thought`)                                                                        | `assistant_message`                        | `safe_excerpt`                                       | order, secret-redacted excerpt (<=240 chars), char count, truncated/redacted flags, estimated tokens, salted fingerprint                               | Credentials/secrets, full long text                                      |
| `part.thought` or `thoughtSignature`                                                                                     | `hidden_reasoning`                         | `omitted` (`hidden_reasoning`)                       | order, estimated tokens, salted fingerprint                                                                                                            | Reasoning text, signature                                                |
| `part.functionCall`                                                                                                      | `tool_call`                                | `metadata_only` (`raw_tool_payload`)                 | order, sanitized tool name, top-level arg key names (<=8), estimated tokens, salted fingerprint                                                        | All argument values                                                      |
| `part.functionResponse`                                                                                                  | `tool_result`                              | `metadata_only` (`raw_tool_payload`)                 | order, sanitized tool name, coarse outcome (`ok` / `error` / `unknown`), estimated tokens, salted fingerprint                                          | Raw tool output, error text, file contents                               |
| `part.inlineData` / `part.fileData`                                                                                      | `media_attachment`                         | `metadata_only` (`binary_media`)                     | order, whitelisted MIME type, estimated tokens, salted fingerprint                                                                                     | Base64 bytes, raw file URIs                                              |
| Any unrecognized part shape                                                                                              | `other_omitted`                            | `omitted` (`unclassified_part`)                      | order, estimated tokens, salted fingerprint                                                                                                            | Any raw fields (fail-closed)                                             |

**Defense-in-depth secret redaction** runs on all `safe_excerpt` strings: strips C0/C1 control and bidi override characters; redacts PEM private keys, Bearer/Basic/Authorization tokens, JWTs, API keys (`sk-...`, GitHub/GitLab/Slack tokens, AWS `AKIA`/`ASIA`), secret key-value and JSON assignments, URL userinfo credentials (including whitespace-tolerant URL parsing), and exact runtime secret values (such as configured `apiKey`). Fingerprints use a per-session random 256-bit HMAC-SHA256 salt (truncated to 12 hex chars) so diffing detects changes on omitted slots without leaking plaintext or correlating across sessions.

### 4. Evidence-Backed Compression Comparison

When compression succeeds (`CompressionStatus.COMPRESSED`) in `recordChatCompressionFanout` (`packages/core/src/core/chat-compression-record.ts`) or fast microcompact (`packages/core/src/core/llm-chat.ts`), Core invokes `requestInspector(config)?.recordCompression(...)` (only when capture is already enabled):

- Records `id`, `timestamp`, `triggerReason` (`token_limit` / `image_overflow` / `payload_overflow` / `manual`), `originalTokenCount`, `newTokenCount`, estimation flags, and `beforeRequestSeq` (the latest captured main request before compression, or `null` if none was captured yet).
- When the next actual main-session model request is captured after that compression event, the inspector binds `afterRequestSeq = nextRequest.seq` onto any pending compression record lacking an after-request.
- Each compression record computes its honest evidence status on read:
  - `ready`: both `beforeRequestSeq` and `afterRequestSeq` exist in the current in-memory ring buffer.
  - `awaiting_after_request`: compression happened after `beforeRequestSeq`, waiting for the next actual model request.
  - `missing_before_request`: capture was enabled with no prior request captured before compression.
  - `before_evicted`: the pre-compression request was evicted by the ring/memory cap.

### 5. Transport, Route Ownership, and Isolation

| Surface                                                                                                 | Scope / Ownership                                 | Behavior                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /session/:id/context-requests`                                                                     | `live-session-owner`                              | Resolves live session owner via `requireSessionRuntime(..., allowPersistedPrimaryFallback: false)` plus `requireTrustedWorkspaceRuntime`. Returns 404 for unknown sessions, 403 for untrusted workspaces, 500 (`ambiguous_session_owner`) for ambiguous owners, 503 for draining/unavailable runtimes, and `Cache-Control: no-store`. Never falls back to primary. |
| `POST /session/:id/context-requests/capture`                                                            | `live-session-owner` + `mutate({ strict: true })` | Validates `action` strictly (`'enable' \| 'disable' \| 'clear'`; 400 otherwise) and applies the same strict session/workspace isolation, trust check, `Cache-Control: no-store`, and runtime generation guard.                                                                                                                                                     |
| ACP extMethods `qwen/status/session/context_requests` & `qwen/control/session/context_requests_capture` | Live ACP `Session`                                | Intentionally excluded from `HYDRATING_ACP_EXT_METHODS` so inspecting does not wake hibernated sessions.                                                                                                                                                                                                                                                           |
| ACP-HTTP `_qwen/session/context_requests` & `_qwen/session/context_requests_capture`                    | Connection-owned session (`requireOwned`)         | Parity across HTTP and ACP-HTTP transports.                                                                                                                                                                                                                                                                                                                        |

### 6. Web Shell UI & Progressive Disclosure

- `ContextUsagePanel.tsx` reads the optional `getContextRequests` / `setContextRequestsCapture` actions from its existing `sessionActions` prop, requiring zero changes to `App.tsx`, `SessionAnalyticsTabPanel.tsx`, `useContextUsageControls.ts`, or `ContextUsageMessage.tsx`.
- `ContextRequestInspector` renders at the bottom of `ContextUsagePanel` as a **collapsed-by-default** progressive-disclosure section (`1` compact row when collapsed, `>= 44px` touch target under `pointer: coarse`).
- Opening the section fetches `GET /session/:id/context-requests` on demand (zero background polling).
- Supports three views once requests exist:
  1. **Ordered view**: Select any captured request and inspect its ordered entries with safety badges, omitted-reason labels, token estimates, and expandable redacted excerpts.
  2. **Diff view**: Compare any two captured requests (defaulting to previous -> selected) using an LCS matcher over `(kind, fingerprint)` with filter pills (All / Changed / Added / Removed) and Previous/Next change locators that highlight and scroll to the target item.
  3. **Compression comparison**: Lists compression events with honest evidence state; for `ready` events, offers one-click jump into the exact `before -> after` actual request diff alongside compression metadata and real prompt-token delta.
- All copy uses the dedicated `contextRequests.*` prefix in `context-request-messages.ts` across all five locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with a `.transcript-stub.ts` registered in `vite.lib.config.ts` so the export HTML document renderer grows by **0 bytes**.

## Verification & Acceptance Criteria

1. **Default-off & opt-in**: A fresh live session has `enabled: false`, `requests: []`; sending turns while disabled captures zero requests; enabling capture records subsequent main requests only and never backfills from transcript.
2. **Strict security projection**: System instructions, `<system-reminder>` blocks, hidden `thought` parts, HTTP headers, API keys/tokens/URL credentials, and raw `functionCall.args` / `functionResponse.response` payloads never appear in API JSON or rendered DOM.
3. **Clear on close & isolation**: Disabling capture, clearing, `/clear`, or closing a session immediately empties buffers; cross-session and cross-workspace reads never leak data.
4. **Diff & locator**: Two sequential requests show accurate added/removed/unchanged counts, prompt token delta, filtering, and next/prev locator navigation.
5. **Compression evidence**: Triggering compression while capture is enabled records `awaiting_after_request` until the next actual model request lands, then transitions to `ready` and shows the real `before -> after` request diff (removed older entries + added `compaction_summary`).
6. **Unavailable honesty**: Managed backend or unsupported sessions display an explicit unavailable message without presenting transcript messages as requests.
7. **Responsive & gates**: Verified in Desktop (1440x960), iPad (820x1180), and iPhone (390x844 WebKit) with real isolated daemon + stub provider; unit tests, build, bundle, typecheck, lint, TS ratchet, and export renderer size budget all pass.

## Known Limitations

- Capture starts from the moment the user enables it; requests sent before enabling cannot be reconstructed retroactively.
- Capture sits at the pre-provider-adapter boundary (`LoggingContentGenerator`), so provider-specific wire-only transformations (such as HTTP headers or post-adapter image cap eviction) are not captured as raw HTTP frames.
- Managed Agent sessions do not expose live request capture and explicitly show as unavailable.
- Memory is bounded (12 requests / 80 entries / 256 KiB per session); long sessions evict older snapshots and mark `truncated: true`.

# Managed Agent ACP P0 Alignment with Daemon

[English](2026-12-07-managed-agent-acp-p0-alignment.md) | [简体中文](2026-12-07-managed-agent-acp-p0-alignment.zh-CN.md)

Tracked by: [QwenLM/qwen-code#19386](https://github.com/QwenLM/qwen-code/issues/19386) · Builds on: [ACP v1 for Managed Agent](2026-12-01-managed-agent-acp-v1.md)

## 1. Problem and Scope

Managed Agent Server's `/acp` endpoint currently ships only the initial v1 subset (`initialize`, `session/new`, `session/load`, `session/prompt` with text only, notification-only `session/cancel`, and `session/request_permission` for `permission` actions). Meanwhile, Daemon `/acp` (`packages/cli/src/serve/acp-http/`) supports standard ACP lifecycle/configuration methods, multimodal prompts, richer `session/update` notifications, and structured `AskUserQuestion` exchanges.

P0 closes the standard ACP protocol gaps that are already backed by existing Managed Agent Server control-plane services without changing the stateless multi-replica SQL architecture or relaxing MA tenant/actor/workspace authorization boundaries.

### In scope (P0)

1. **Handshake capability advertisement (`initialize`)**: advertise `loadSession: true`, `configOptions: true`, `promptCapabilities: { image: true, embeddedContext: true }`, and `sessionCapabilities: { list: {}, resume: {} }`.
2. **Standard ACP methods**:
   - Control-stream routed: `authenticate`, `session/list`, `session/resume`, `session/close` (in addition to `session/new`, `session/load`).
   - Session-stream routed: `session/set_config_option` (`model`, `mode`), `session/set_mode`, `session/set_model`, and request-form `session/cancel` (in addition to `session/prompt` and notification-form `session/cancel`).
   - Optional `approvalMode` and `modelId` on `session/new`, and `configOptions`/`models`/`modes` on `session/new`, `session/load`, and `session/resume` responses when supported by the Session.
3. **Multimodal `session/prompt` content blocks**: map ACP `image` -> MA `input_image` and text `resource` -> MA `input_file` alongside `text` -> `input_text`, reusing MA's `ManagedInputAttachments` validation.
4. **Enriched `session/update` notifications**:
   - `tool_call` / `tool_call_update`: include derived ACP `kind`, updated `title`, `_meta.toolName`, and safe text output previews from `item.tool_result.updated` (`result.preview.text`). Preserve `HarnessEventProjector`'s strict allowlist (never leak raw private tool outputs).
   - `plan`: emit ACP `plan` updates from committed `todoSnapshot` payloads on `item.tool_call.updated` and replayed `tool_call` items.
   - Session-level `ma_public_event`s (`turnId == null`, delivered on the Session SSE stream even while idle): `session.model.changed` -> `config_option_update`, `session.approval.changed` -> `current_mode_update` + `config_option_update`, `session.updated` (title change) -> `session_info_update`.
5. **Structured user questions (`kind = "question"` Actions) and permission metadata**:
   - Include `_meta.qwen.requestId` on `session/request_permission` and preserve `allow_once` / `allow_always` / `reject_once` / `reject_always` option kinds.
   - Surface `kind = "question"` Actions (with non-empty `questions`) as `session/request_permission` with Daemon-compatible `toolCall._meta.qwenInteractionKind = "user_question"`, `toolCall._meta.qwenQuestions`, and `proceed_once`/`cancel` options instead of cancelling the Turn with `409 acp_action_unsupported`.
   - Accept client `answers` in either Daemon's `Record<string, string>` map shape or MA's structured `[{ questionId, optionIds?, text? }]` array shape and dispatch via `ManagedActionService.respond`.

### Out of scope (deferred to P1 / P2)

- P1: Unified JSON-RPC error envelopes on HTTP validation/state failures, pre-attach buffering, WebSocket `/acp` upgrade, `session/permission` helper RPC, `usage_update` and `available_commands_update` (pending MA public projection support).
- P2: `_qwen/*` vendor extension methods, Client-MCP over WebSocket, and WebShell `ManagedAcpConversation` UI enablement.

## 2. Architecture and Storage Changes

### 2.1 Extending `ma_acp_control_request` in `V1__managed_schema.sql`

Per `packages/managed-agent-server/AGENTS.md`, the V1 schema baseline is edited in place before the first formal release. Rather than introducing a fourth table, `ma_acp_control_request` is generalized to carry both control-stream and session-stream non-prompt RPCs across replicas:

- Add `stream_scope VARCHAR(16) NOT NULL DEFAULT 'CONTROL'` (`CHECK` allows `'CONTROL'` or `'SESSION'`).
- Add `emitted_event_id BIGINT UNSIGNED` (nullable) to pin the deterministic Session SSE `id:` assigned to `SESSION`-scoped replies so `Last-Event-ID` reconnects across replicas replay them monotonically without duplication.
- Make `workspace_id` and `cwd_relative` nullable (`authenticate`, `session/list`, `session/close`, and session-stream config/cancel RPCs do not require a workspace path).
- Expand `ck_ma_acp_control_request_method` to permit `authenticate`, `session/new`, `session/load`, `session/resume`, `session/list`, `session/close`, `session/cancel`, `session/set_config_option`, `session/set_mode`, and `session/set_model`.
- Add `idx_ma_acp_control_request_session (connection_hash, stream_scope, session_id, id)` for indexed Session SSE drains.

### 2.2 Stream Routing and Deterministic SSE IDs

- **Control stream (`GET /acp` with `Acp-Connection-Id` only)**: drains `stream_scope = 'CONTROL'` rows in `id` order using `row.id * 1_000_000 + slot` (terminal reply at `+ 999_999`), unchanged from v1.
- **Session stream (`GET /acp` with `Acp-Connection-Id` + `Acp-Session-Id`)**:
  - Public events (`ma_public_event`) occupy `sequence * 100 + slot` where `slot 0` is the primary frame (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`/`tool_call_update`, `current_mode_update`, `config_option_update`, or `session_info_update`; the terminal prompt reply uses `slot 2`) and `slot 1` is the secondary frame emitted for the same event (`session/request_permission` after initial `tool_call`, `plan` after `todo_write` `tool_call_update`, or `config_option_update` after `current_mode_update`).
  - Adopted Turn pre-existing actions occupy `[2..65]`; adopted Turn terminal fallback occupies `[66]`.
  - Synthetic session-stream RPC replies (prompt errors and `stream_scope = 'SESSION'` replies for `session/set_config_option`, `session/set_mode`, `session/set_model`, and request-form `session/cancel`) allocate strictly increasing IDs within `[67..99]` of `max(lastSentId / 100, eventCursor, streamFloorSeq) * 100`, with a uniqueness guard on `emitted_event_id`. If more than 33 synthetic frames accumulate before the next committed event advances `eventCursor`, the Session stream fails closed rather than emitting a colliding ID (clients recover cleanly via `session/resume`).
  - Once a `SESSION`-scoped row receives its CAS-persisted `emitted_event_id`, reconnects with `Last-Event-ID` replay all rows with `emitted_event_id > lastSentId` before advancing into later events. Closing or reopening a Session binding reclaims its `SESSION`-scoped rows so closed sessions cannot consume the shared `MAX_CONTROL_REQUESTS = 256` budget.
  - Because `SESSION`-scoped requests live in `ma_acp_control_request` rather than the single `ma_acp_session_binding.prompt_*` slot, `session/set_config_option`, `session/set_mode`, `session/set_model`, and request-form `session/cancel` never collide with an in-flight `session/prompt` (and still enforce MA's `AgentSessionPolicies` live-change rules).

## 3. Method and Mapping Details

### 3.1 Mode and Model Mapping (`configOptions`, `modes`, `models`)

- MA stores `approvalMode` (`default`, `auto`, `auto-edit`, `yolo`) separately from `planMode` (`boolean`).
- ACP exposes a unified `mode` config option (category `mode`):
  - When `planMode == true`, the current ACP mode is `"plan"`; otherwise it is `approvalMode`.
  - Available modes prepend `"plan"` when `planModeSupported == true`, followed by `availableApprovalModes`.
  - Setting ACP mode to `"plan"` calls `changeWebShellSessionApproval(..., currentApprovalMode, expectedRevision, Boolean.TRUE)`.
  - Setting ACP mode to `default`/`auto`/`auto-edit`/`yolo` calls `changeWebShellSessionApproval(..., mode, expectedRevision, currentPlanMode ? Boolean.FALSE : null)`. Passing `null` when `planMode` is already `false` preserves live approval changes while a Turn is active (`AgentSessionPolicies.requirePolicyChange`).
- ACP exposes `mode` (category `mode`) only when `approval.supported() == true`, and exposes `model` (category `model`) only when `models.supported() == true` (leaving `currentValue`/`currentModelId` unset until a model is actually selected rather than inventing catalog entry 0).
- `session/new`, `session/load`, and `session/resume` include `configOptions`, `models` (`{ currentModelId?, availableModels: [{ id }] }`), and `modes` (`{ currentModeId, availableModes: [{ id }] }`) whenever supported and queryable for the Session.

### 3.2 `session/list`, `session/resume`, and `session/close`

- `session/list`: validates optional `cwd` (`/workspaces/<workspaceId>[/rel]`), `cursor`, `archiveState` (`active`/`archived`/`all`), `titleQuery`, and `_meta.size` (`1..100`, default `20`); calls `ManagedAgentService.listPublicSessions`. When `cwd` is supplied, scans up to 4 backend pages per call (so callers must continue following a non-null `nextCursor` even if `sessions` is empty for that window). Returns `{ sessions: [{ sessionId, cwd, workspaceCwd, title?, displayName?, createdAt, updatedAt, hasActivePrompt, isArchived }], nextCursor? }` with ISO-8601 timestamps.
- `session/resume`: validates `sessionId`, `cwd`, and `mcpServers: []`, checks Session readability and workspace match, binds the Session from its current `lastEventId` without calling `listPublicItems`, adopts any active Turn, and returns `{ sessionId, configOptions?, models?, modes?, _meta?: { qwen: { activeTurn: true } } }`.
- `session/close`: requires `sessionId` bound to the current connection, admits `OperationKind.CLOSE` via `SessionLifecycleService.admitPublic` using the control reservation's deterministic `requestKey`, marks the binding terminally closed in SQL so any active Session SSE writer exits, and replies `{}`.

### 3.3 Multimodal `session/prompt`

- `text`: `{ type: "text", text }` -> `InputBlock("input_text", text)`.
- `image`: `{ type: "image", data, mimeType }` -> `InputBlock("input_image", null, mimeType, data, null)`.
- `resource`: `{ type: "resource", resource: { uri, text, mimeType? } }` -> `InputBlock("input_file", text, mimeType ?? "text/plain", null, derivedName)` where `derivedName` is the sanitized last decoded URI path segment (default `"context.txt"` for blank/opaque URIs). Note: `embeddedContext: true` covers text resources supported by `ManagedInputAttachments` (binary blob resources remain rejected with `400`).
- All attachment limits, UTF-8/NUL checks, MIME allowlists, and image magic-byte checks remain owned by MA's `ManagedInputAttachments`.

### 3.4 `question` Actions over `session/request_permission`

- A requested Action belongs to ACP when `kind` is `"permission"`, or `kind` is `"question"` with a non-empty `questions` array.
- `ManagedAcpFrames.permission` emits:
  - `_meta.qwen.requestId = actionId` for both kinds.
  - For `"question"`: `toolCall._meta.qwenInteractionKind = "user_question"`, `toolCall._meta.qwenQuestions` (preserving `id`, optional `header` when present on the stored question, `question`, `multiSelect`, and `options: [{ id, label, description }]`), and `options = [{ optionId: "proceed_once", name: "Submit", kind: "allow_once" }, { optionId: "cancel", name: "Cancel", kind: "reject_once" }]`.
- On client reply:
  - `error`, `outcome: "cancelled"`, or `optionId: "cancel"` cancels the active Turn.
  - `outcome: "selected"` with `optionId: "proceed_once"` extracts `result.answers`:
    - Array shape (`[{ questionId, optionIds?, text? }]` or snake_case `question_id`/`option_ids`) is forwarded to `ManagedActionService.respond(..., "question", ..., answers, false)`.
    - Map shape (`{ "<0-based answerKey index, questionId, or prompt>": "<label(s) or custom text>" }`, matching Daemon) is mapped against `action.questions` into canonical `[{ questionId, optionIds?, text? }]` (with comma-safe multi-select option matching) before calling `ManagedActionService.respond`.
- Deduplication across replicas reuses `prompt_answered_actions_json` CAS and rolls back if `actions.respond` rejects.

## 4. Risks and Constraints

- **Authorization & tenant isolation**: Every new method runs under the authenticated `TenantContext` (`tenantId`, `actorId`) bound to the ACP connection; `session/close` and `session/set_*` additionally require an active Session binding on that connection.
- **Public event privacy**: `HarnessEventProjector` is NOT weakened; `tool_call_update.content` only carries committed `item.tool_result.updated` previews already published on the MA public event stream.
- **Backwards compatibility**: Existing v1 `session/new`, `session/load`, `session/prompt`, `session/cancel`, and `permission` flows remain compatible; existing `ManagedAcpStore.reserveControlPending` 6-arg signature is preserved as an overload.
- **Multi-replica statelessness**: All control and session RPC replies remain SQL-backed (`ma_acp_control_request`), with zero sticky-session requirement.

## 5. Validation Plan and Acceptance Criteria

- Update `ManagedAcpStoreTest` for `stream_scope` (`CONTROL` vs `SESSION`), `emitted_event_id` CAS assignment, pruning of delivered session requests, and `closeSessionBinding`.
- Update `ManagedAgentAcpIntegrationTest` to cover:
  - `initialize` capability advertisement (`configOptions`, `promptCapabilities`, `sessionCapabilities`).
  - `authenticate`, `session/list` (including `cwd` filtering and pagination), `session/resume` (no history replay + active Turn adoption), and `session/close`.
  - `session/set_config_option` (`model`, `mode` including `"plan"` enter/exit), `session/set_mode`, `session/set_model`, and request-form `session/cancel`, including `Last-Event-ID` resume of session-stream RPC replies.
  - Multimodal `session/prompt` (`text`, `image`, `resource`) and rejection of unsupported block types.
  - Enriched `session/update` frames: `tool_call`/`tool_call_update` (`kind`, `title`, `_meta.toolName`, `item.tool_result.updated` preview `content`), `plan` (live & replayed `todoSnapshot`), `config_option_update`, `current_mode_update`, and `session_info_update`.
  - `question` Action live delivery, adoption, Daemon map-format and MA array-format answer submission, and cancellation.
- Run `ManagedSchemaTest`, `ManagedSchemaTimeContractTest`, `ManagedAcpStoreTest`, `ManagedAgentAcpIntegrationTest`, `ManagedAgentAcpMultiNodeTest`, `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`, and `checkstyle:check`.
- Real MySQL (`ManagedAcpStoreMySqlIT`) and Hosted Harness (`HostedAcpIT`) remain gated in CI if a local MySQL instance is unavailable within the local verification budget.

# Web Shell Settings → Model: In-Place Provider Editing, On-Demand Connection Test, and Provider Warnings

[English](web-shell-model-settings-provider-edit.md) | [简体中文](web-shell-model-settings-provider-edit.zh-CN.md)

## Problem Statement

Prior to Slice S4, managing saved provider entries in Web Shell Settings → Model had three usability and observability gaps:

1. **Read-only provider metadata**: Inside the **Provider configuration** dialog, every field except `contextWindowSize` (`PATCH /workspace/models` and `PATCH /workspaces/:workspace/models`) was read-only. Fixing a typo in `baseUrl`, updating `envKey`, renaming a model's display `name`, switching OpenAI `wireApi` (`chat-completions` vs `responses`), or changing `purpose` required deleting and re-adding the model — which also scrubbed `modelFallbacks` and auxiliary model references.
2. **No on-demand reachability/auth verification**: Users had no way to test whether a saved provider's endpoint and configured environment variable actually authenticate until starting a session and hitting a runtime error.
3. **Dropped provider diagnostics**: `GET /workspace/providers` and `GET /workspaces/:workspace/providers` already return `errors` cells (`status: 'warning' | 'error'`) for invalid or duplicate provider entries, but `buildSettingsModelManagementProps` dropped them before reaching `ModelManagementSection`.

## Design Decisions

### 1. In-Place Provider Configuration Editing (`PATCH /workspace/models` & `PATCH /workspaces/:workspace/models`)

Editing logic is extracted into `packages/serve/src/model-configuration-edit.ts` and wired into both primary and workspace-qualified PATCH routes in `packages/serve/src/routes/workspace-models.ts`, remaining 100% backwards-compatible with existing `{ key, contextWindowSize }` callers:

- **Editable fields** (at least one required):
  - `modelId?: string`: trimmed non-empty upstream model identifier (`1..256` chars, no ASCII control characters); cannot be cleared to empty/`null` and is rejected for `qwen-subscription` server-catalog entries (`400 invalid_model_id`).
  - `name?: string | null`: trimmed display name (`<= 256` chars, no ASCII control characters); `null` or `''` clears custom name.
  - `baseUrl?: string | null`: validated with the same `http(s)` and `allowPrivateAuthBaseUrl` rules as `workspace-auth.ts`, plus strict rejection of userinfo, query parameters, and fragments; trailing slash normalized; `null` or `''` clears custom URL.
  - `envKey?: string | null`: validated against `/^[A-Za-z_][A-Za-z0-9_]*$/` (`<= 128` chars); `null` or `''` clears.
  - `wireApi?: 'chat-completions' | 'responses' | null`: accepted only for OpenAI-compatible provider protocols (`openai` / `openai-responses`); rejected with HTTP `400` (`invalid_wire_api`) for other protocols. Pairing `purpose: 'voice'` with `wireApi: 'responses'` is rejected with HTTP `400` (`invalid_voice_model`).
  - `purpose?: 'chat' | 'fast' | 'vision' | 'image' | 'video' | 'voice'`: maps to mutually exclusive flags on `ProviderModelConfig` (`fastOnly`, `visionOnly`, `imageOnly` + `supportsImageGeneration`, `videoOnly` + `videoProtocol`, `voiceOnly`, or none for `'chat'`). Clearing `imageOnly` preserves an existing `supportsImageGeneration` capability flag, dropping it only when the image-only entry did not have it. Omitting `purpose` preserves `realtimeOnly` on existing realtime routes.
  - `videoProtocol?: 'dashscope-video' | 'openai-videos'`: accepted alongside an existing or patched `video` purpose; invalid literals return HTTP `400` (`invalid_video_protocol`), and setting it on a non-video entry or leaving a `video` entry without a valid video protocol, HTTPS base URL, and credential environment variable returns HTTP `400` (`invalid_video_model`).
  - `contextWindowSize?: number | null`: existing integer range `[1, 10_000_000]` validation preserved.
- **Collision & concurrency safety**:
  - Stale or ambiguous keys return HTTP `409` (`stale_or_ambiguous`) without writes.
  - Changing `modelId`, `baseUrl`, or `wireApi` to match another configured entry's `(authType, modelId, baseUrl)` route returns HTTP `409` (`duplicate_model_route`).
  - Optimistic concurrency checks every touched scope's `originalSettings` inside `persistSettings` before committing.
- **Atomic migration & non-destructive guarantees**:
  - Untouched fields preserve raw `${VAR}` placeholders and sibling properties (`apiKey`, `customHeaders`, `samplingParams`, etc.).
  - The `modelId` validator rejects values that cannot round-trip as a bare selector (`fast`, `inherit`, any `<AuthType>:`-qualified string) and the `modelFallbacks` delimiter `,`; slashes/colons with a non-AuthType prefix (`gpt-4o:online`, `openrouter/qwen3-coder:free`) stay legal. The client mirrors this rule.
  - When `modelId`, `baseUrl`, or `authType` changes, matching `model.preferences` keys (computed via `getModelPreferenceKey`) are migrated to the new key unless the target key already exists or another entry in that scope's **own** provider list still serves the old route (judged per-scope, not against the cross-scope deduplicated catalog, so a workspace shadow cannot delete a User preference). Preference keys use the endpoint the runtime actually resolves (declared URL, ambient env/auth override, then the registry default — only `openai` carries one); legacy probe-default keys written by earlier builds are still discovered and migrated.
  - Update the selected `model.name` and `model.baseUrl` in one `setValues` call. The selection matches any endpoint a picker may have persisted for the old route: its declared URL, an ambient env/auth override, or the registry default. If a workspace inherits the User name but pins a different route with that ID, retain the old ID locally. A workspace declaring only a name continues to inherit the User endpoint. Workspace-owned edits leave User selections, auxiliary bindings, fallbacks and session policies unchanged; route-keyed `model.preferences` still migrate across scopes when the same route is edited.
  - Match auxiliary selectors and each `modelFallbacks` item by protocol, ID and registry endpoint (declared URL, or the registry default — only `openai` carries one; ambient env/auth overrides apply to the active selection but are not valid aux pins). For an undeclared endpoint, recognize both the daemon’s empty suffix and the CLI’s default URL. Advisor always uses the empty suffix for undeclared endpoints. Move unpinned selectors only when no remaining route matches them (a sibling under a different protocol does not block a protocol-qualified selector). Update protocol prefixes on a wire change and deduplicate fallback items in order. Scope-local remaining-route checks resolve provider protocols from the effective merged map so per-scope reference ownership agrees with actual routing.
  - Determine preference ownership using resolved URLs and preserve raw placeholders on write. Existing workspace auxiliary/selector pins and `batch.baseUrl` pins are never rewritten to a newly declared User endpoint; such an edit returns HTTP `409` (`workspace_endpoint_required`). An empty-suffix (previously unpinned) workspace selector keeps its empty suffix instead of adopting the new endpoint (or returns HTTP `409` when a new-ID sibling requires an explicit pin). Return HTTP `409` before writing if the startup resolver cannot uniquely select the renamed model by its declared URL or if disambiguation would require adding a User endpoint to shared workspace settings. A patch that changes `purpose` without changing `modelId` keeps the pre-existing rule of leaving auxiliary and selector references untouched, so complete the route change first or include the rename in the same patch.
  - Move `batch.model` with `batch.baseUrl`, adding a pin when necessary. Return HTTP `409` if the edit would remove the chat-completions endpoint required by Batch. Live Voice follows only User `realtimeOnly` routes and recognizes custom provider names in `provider:modelId`.
  - Migrate matching `tools.webSearch.model`, `agents.builtin.exploreModel`, `agents.modelGrades` values, `omni.memory.recall.sideQuery.model`, and prompt-hook `model` entries with the same protocol/ID/endpoint rules; keyword selectors (`fast`, `inherit`) and non-prompt hooks are left untouched. Replace keys in `agents.maxParallelAgentsByModel` and `modelPricing` only when no sibling retains the old ID and the new key is unused; those maps and `hooks` are replaced as whole records so retired entries cannot linger.
  - `serve.newSessionModel` and `serve.subSessionModel` migrate matching channel hashes (`computeSessionModelPolicyChannel`, pinned by tests to the live `policyOptions` catalog hash across auth families and endpoint-resolution branches; subscription entries are separately asserted to normalize to the fixed subscription endpoint/envKey) computed against the effective merged settings snapshot when `modelId`, `baseUrl`, `authType`, or `envKey` changes on models that remain selectable as session chat models; image/video/voice/vision/fast/realtime-only routes are left untouched.
  - In-place edits **never** scrub `modelFallbacks` or auxiliary model pointers.
- **Response & metadata**:
  - PATCH returns `{ updated: true, key: nextKey, requiresRestart: true, runtimeSync? }` so callers track the refreshed route hash when `modelId`, `baseUrl`, or `wireApi` changes.
  - `listModelConfigurations` also exposes `wireApi` (for OpenAI-compatible entries), `scope` (`'user' | 'workspace'`), and accurate `purpose` (`'chat' | 'fast' | 'vision' | 'image' | 'video' | 'voice' | 'realtime'`).

### 2. On-Demand Connection Test (`POST /workspace/models/test` & `POST /workspaces/:workspace/models/test`)

Implemented in `packages/serve/src/model-connection-probe.ts` and mounted on both primary and workspace-qualified routes:

| Route                                     | Ownership        | Failure Semantics & Isolation                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /workspace/models/test`             | legacy-primary   | Protected by `mutate({ strict: true })`; reads settings snapshot with primary `deps.env` and guards generation via `captureGenerationAssertion`.                                                                                                                                                                                                                                                   |
| `POST /workspaces/:workspace/models/test` | selected-runtime | Protected by `mutate({ strict: true })`; resolves runtime via `resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime`; enforces `runtime.generationGuard.assertOpen()` before and after the probe; reads credentials strictly from `runtime.env.effectiveEnv`. Unknown (`400`), untrusted (`403`), or draining/closed (`503`) workspaces fail closed and never fall back to primary. |

**Probe safety & protocol behavior**:

- **Strictly on-demand**: triggered only by explicit user action ("Test connection"); never called automatically on page mount or dialog open.
- **Credential short-circuit**: if `envKey` is configured and absent in the target runtime's `env` (or a public host has no resolved API key), immediately returns `{ ok: false, code: 'missing_credential', envKey, message }` with zero network requests. Private/local hosts explicitly allowed by `allowPrivateAuthBaseUrl` may probe keyless (for local inference servers such as Ollama/vLLM).
- **SSRF & redirect protection**: rejects invalid schemes, credentials, queries, or fragments (`invalid_base_url`). When `allowPrivateAuthBaseUrl` is false, blocks both literal private/loopback/link-local/metadata hosts and DNS hostnames resolving to blocked addresses (`blocked_host`) before issuing any HTTP request. Requests use `redirect: 'manual'` and an 8-second `AbortSignal.timeout`.
- **Non-destructive protocol probes**:
  - OpenAI / OpenAI Responses: `GET <baseUrl>/models` (or `/v1/models` on bare origin) with `Authorization: Bearer <key>`.
  - Anthropic: `GET <baseUrl>/v1/models` (or `/models` if path ends in `/v1`) with `x-api-key` and `anthropic-version: 2023-06-01`.
  - Gemini: `GET <baseUrl>/v1beta/models` (or `/models` if path ends in `/v1` or `/v1beta`) with `x-goog-api-key` header (never query string).
  - OAuth / subscription protocols return structured `{ ok: false, code: 'unsupported_protocol', message }`.
- **Secret-free structured output**: classifies 2xx (`ok` + `latencyMs`), 401/403 (`auth_failed`), 404 (`not_found`), 429 (`rate_limited`), 3xx/5xx (`http_error`), timeouts (`timeout`), and network/TLS errors (`network_error`) using sanitized endpoint paths (`origin + pathname`) and fixed error-code messages that never echo raw API keys, URLs with credentials, or upstream error bodies.

### 3. Provider Warnings & Web Shell UI Integration

- **SDK (`@qwen-code/sdk/daemon`)**: new model-configuration patch/probe types live in `model-configuration-types.ts`, request builders live in `model-configuration-requests.ts`, and `DaemonClient` + `WorkspaceDaemonClient` expose `updateModelConfiguration(key, patch, opts?)` and `testModelConnection(key, opts?)` while keeping `updateModelContextWindow` as a backwards-compatible wrapper.
- **Extracted `ModelProviderEditDialog.tsx`**: keeps `ModelManagementSection.tsx` lean and lifts the dialog above row keys so changing `modelId`, `baseUrl`, or `wireApi` keeps the dialog anchored on the refreshed `result.key` (and updated `modelId`) without closing abruptly. Supports inline validation (disabling `modelId` editing for `qwen-subscription`), minimal-diff PATCH payloads (preserving untouched `${VAR}` placeholders), draft preservation across reopen, and on-demand "Test connection" (disabled with a prompt to save first when connection fields including `modelId` have unsaved edits).
- Validate model IDs only when changed. After an external refresh, move a draft only to a unique new key with the same protocol family and scope and a matching ID or defined endpoint. Keep the dialog anchor (`configKey`, `modelId`, `baseUrl`, protocol, scope) synced to the resolved row. Once the target disappears or becomes ambiguous, stop re-anchoring so a later sibling rotation cannot receive the draft, keep the draft, and suspend saving and connection tests.
- **Provider Warnings Banner**: `buildSettingsModelManagementProps` forwards `providersState.data?.errors` as `providerWarnings`, and `ModelManagementSection` renders a deduplicated accessible `Alert` banner (`role="alert"`) when warnings or errors are present.
- **Localization**: all new UI strings are provided across all 6 locales (`en`, `ja`, `zh-CN`, `zh-TW`, `ru`, `ar`).

## Constraints & Non-Goals

- Does not touch sibling-owned files (`SettingsMessage.tsx`, `settings-search.ts`, `ModelDialog.tsx`, `ModelFallbacksDialog.tsx`).
- Does not auto-probe providers on Settings mount (passive health stats are handled separately).
- Keeps `App.tsx`, `DaemonClient.ts`, `types.ts`, and `server.ts` strictly within repository TS file-size ratchet limits (`<= +30` net lines; `App.tsx <= +15`).
- Uses `rem`-scaled typography tokens only (zero raw-`px` `font-size` rules in new/updated CSS).

## Acceptance Criteria

- Users can edit `modelId`, `name`, `baseUrl`, `envKey`, `wireApi` (OpenAI-compatible only), `purpose`, `videoProtocol`, and `contextWindowSize` in-place for both primary and secondary trusted workspaces without scrubbing `modelFallbacks` or auxiliary models, with atomic migration of `model.preferences`, active `model.name`/`model.baseUrl`, auxiliary selectors, `modelFallbacks`, `batch` and Live Voice bindings, `tools.webSearch.model`, `agents.builtin.exploreModel`, `agents.modelGrades`, `omni.memory.recall.sideQuery.model`, prompt-hook models, `agents.maxParallelAgentsByModel`/`modelPricing`, and `serve.newSessionModel`/`serve.subSessionModel` on route/ID/credential changes.
- Clicking "Test connection" triggers `POST /workspace/models/test` (or `/workspaces/:workspace/models/test` for secondary workspaces) strictly on demand, short-circuits missing credentials without network calls, enforces SSRF/private-host policy, never leaks secrets, and displays latency or actionable error feedback.
- Non-empty `providers.errors` warnings/errors render in an accessible banner inside `ModelManagementSection`.
- Multi-workspace isolation fails closed for unknown, untrusted, or closed runtimes without falling back to primary.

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
  - `purpose?: 'chat' | 'fast' | 'vision' | 'image' | 'video' | 'voice'`: maps to mutually exclusive flags on `ProviderModelConfig` (`fastOnly`, `visionOnly`, `imageOnly` + `supportsImageGeneration`, `videoOnly` + `videoProtocol`, `voiceOnly`, or none for `'chat'`). Clearing `imageOnly` also clears `supportsImageGeneration` when transitioning away from an image-only entry. Omitting `purpose` preserves `realtimeOnly` on existing realtime routes.
  - `contextWindowSize?: number | null`: existing integer range `[1, 10_000_000]` validation preserved.
- **Collision & concurrency safety**:
  - Stale or ambiguous keys return HTTP `409` (`stale_or_ambiguous`) without writes.
  - Changing `modelId`, `baseUrl`, or `wireApi` to match another configured entry's `(authType, modelId, baseUrl)` route returns HTTP `409` (`duplicate_model_route`).
  - Optimistic concurrency checks every touched scope's `originalSettings` inside `persistSettings` before committing.
- **Atomic migration & non-destructive guarantees**:
  - Untouched fields preserve raw `${VAR}` placeholders and sibling properties (`apiKey`, `customHeaders`, `samplingParams`, etc.).
  - The `modelId` validator rejects values that cannot round-trip as a bare selector (`fast`, `inherit`, any `<AuthType>:`-qualified string) and the `modelFallbacks` delimiter `,`; slashes/colons with a non-AuthType prefix (`gpt-4o:online`, `openrouter/qwen3-coder:free`) stay legal. The client mirrors this rule.
  - When `modelId`, `baseUrl`, or `authType` changes, matching `model.preferences` keys (computed via `getModelPreferenceKey`) are migrated to the new key unless the target key already exists or another entry in that scope's **own** provider list still serves the old route (judged per-scope, not against the cross-scope deduplicated catalog, so a workspace shadow cannot delete a User preference).
  - Pickers persist the **effective** endpoint (declared `baseUrl`, else the registry default) into `model.baseUrl` and aux `\0` pins, so selection and pin matching compare against that effective endpoint. When `modelId` or `baseUrl` changes and an eligible scope's active selection points to the edited route (matching auth family, including an unpinned or default-endpoint `model.baseUrl`), `model.name` and/or `model.baseUrl` are updated atomically in the same `setValues` batch; renaming onto an id a sibling already uses at another endpoint also pins `model.baseUrl` so the selection stays on the edited entry. A workspace that pins only the endpoint and inherits the User model name gets its inherited name updated locally while preserving its endpoint pin. Editing a Workspace-owned model never mutates User-scope active selection, auxiliary bindings, fallbacks, or session policies.
  - Auxiliary model selectors (`fastModel`, `compactionModel`, `visionModel`, `advisorModel`, `imageModel`, `videoModel`, `voiceModel`) migrate endpoint-pinned selectors (`authType:modelId\0<effective endpoint>`) on route changes — including when a rename is combined with a `purpose` change — and migrate auth-qualified (`authType:modelId`) or bare (`modelId`) selectors on `modelId`/`authType` changes only when no other surviving entry in that scope could satisfy the old selector; if a sibling already uses the new id at another endpoint, the migrated selector is endpoint-pinned to the edited entry. `modelFallbacks` rewrites the id in bare, auth-qualified, and endpoint-pinned items (deduplicating) when `modelId` changes and no sibling in that scope retains the old ID. `serve.newSessionModel` and `serve.subSessionModel` migrate matching channel hashes (`computeSessionModelPolicyChannel`, pinned by tests to the live `policyOptions` catalog hash across auth families and endpoint-resolution branches, with subscription entries normalized to the fixed subscription endpoint/envKey) computed against the effective merged settings snapshot when `modelId`, `baseUrl`, `authType`, or `envKey` changes on models that remain selectable as session chat models; image/video/voice/vision/fast/realtime-only routes are left untouched.
  - Other model-id reference stores are migrated on rename in each eligible scope unless a sibling there retains the old id: `batch.model`, `tools.webSearch.model`, `agents.builtin.exploreModel`, `experimental.liveVoice.model` (selector id rewritten, prefix preserved) and the per-model maps `agents.maxParallelAgentsByModel` and `modelPricing` (key renamed via whole-map replacement so the retired key does not linger).
  - In-place edits **never** scrub `modelFallbacks` or auxiliary model pointers.
- **Response & metadata**:
  - PATCH returns `{ updated: true, key: nextKey, requiresRestart: true, runtimeSync? }` so callers track the refreshed route hash when `modelId`, `baseUrl`, or `wireApi` changes.
  - `listModelConfigurations` also exposes `wireApi` (for OpenAI-compatible entries), `scope` (`'user' | 'workspace'`), and accurate `purpose` (`'chat' | 'fast' | 'vision' | 'image' | 'video' | 'voice' | 'realtime'`).

### 2. On-Demand Connection Test (`POST /workspace/models/test` & `POST /workspaces/:workspace/models/test`)

Implemented in `packages/cli/src/serve/model-connection-probe.ts` and mounted on both primary and workspace-qualified routes:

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
- **Provider Warnings Banner**: `buildSettingsModelManagementProps` forwards `providersState.data?.errors` as `providerWarnings`, and `ModelManagementSection` renders a deduplicated accessible `Alert` banner (`role="alert"`) when warnings or errors are present.
- **Localization**: all new UI strings are provided across all 6 locales (`en`, `ja`, `zh-CN`, `zh-TW`, `ru`, `ar`).

## Constraints & Non-Goals

- Does not touch sibling-owned files (`SettingsMessage.tsx`, `settings-search.ts`, `ModelDialog.tsx`, `ModelFallbacksDialog.tsx`).
- Does not auto-probe providers on Settings mount (passive health stats are handled separately).
- Keeps `App.tsx`, `DaemonClient.ts`, `types.ts`, and `server.ts` strictly within repository TS file-size ratchet limits (`<= +30` net lines; `App.tsx <= +15`).
- Uses `rem`-scaled typography tokens only (zero raw-`px` `font-size` rules in new/updated CSS).

## Acceptance Criteria

- Users can edit `modelId`, `name`, `baseUrl`, `envKey`, `wireApi` (OpenAI-compatible only), `purpose`, and `contextWindowSize` in-place for both primary and secondary trusted workspaces without scrubbing `modelFallbacks` or auxiliary models, with atomic migration of `model.preferences`, active `model.name`/`model.baseUrl`, auxiliary selectors, `modelFallbacks`, and `serve.newSessionModel`/`serve.subSessionModel` on route/ID/credential changes.
- Clicking "Test connection" triggers `POST /workspace/models/test` (or `/workspaces/:workspace/models/test` for secondary workspaces) strictly on demand, short-circuits missing credentials without network calls, enforces SSRF/private-host policy, never leaks secrets, and displays latency or actionable error feedback.
- Non-empty `providers.errors` warnings/errors render in an accessible banner inside `ModelManagementSection`.
- Multi-workspace isolation fails closed for unknown, untrusted, or closed runtimes without falling back to primary.

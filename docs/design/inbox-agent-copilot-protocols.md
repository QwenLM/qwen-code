# Inbox Agent Copilot: Multi-Protocol Model Transport and Default Fast-Model Resolution (Slice C1)

[English](inbox-agent-copilot-protocols.md) | [简体中文](inbox-agent-copilot-protocols.zh-CN.md)

**Status:** Implemented in Slice C1 (`packages/cli/src/serve/inbox/conversation-model.ts`). HTTP route wiring, SDK types, and Web Shell integration belong to follow-up slices.

## Problem Statement and Current State

The standalone Inbox Agent model layer in `packages/cli/src/serve/inbox/conversation-model.ts` (originally introduced in [Inbox Agent S2](inbox-agent-s2.md)) only discovers `AuthType.USE_OPENAI` models and only speaks the OpenAI `/chat/completions` wire protocol. It also has no helper to select a default model from a configured `fastModel` preference.

Daemons whose primary or fast models use Anthropic Messages (`AuthType.USE_ANTHROPIC`) or Gemini (`AuthType.USE_GEMINI`) therefore see an empty or incomplete Inbox Agent model list and cannot invoke those models from the restricted Inbox conversation engine.

## Goals and Scope Boundaries

### Goals

- Extend `InboxModelConfig` with optional `fastModel?: string` in a backwards-compatible way.
- Extend `inboxRoutes(config)` to discover registered text chat models across `AuthType.USE_OPENAI`, `AuthType.USE_ANTHROPIC`, and `AuthType.USE_GEMINI`, returning typed `InboxModelRoute` entries carrying `protocol: InboxModelProtocol`.
- Support OpenAI, Anthropic, and Gemini wire contracts in `complete(route, messages, signal)` while defaulting legacy route objects without `protocol` to `'openai'`.
- Export `resolveDefaultInboxModelId(routes, fastModel)` to deterministically resolve a configured `fastModel` to a discovered `InboxModelRoute['id']`.
- Preserve every existing security and isolation gate across all three protocols.

### Non-Goals (Out of Scope for Slice C1)

- Modifying `conversation.ts`, `triage.ts`, `events.ts`, `routes/inbox-agent.ts`, `server.ts`, `@qwen-code/sdk`, or `packages/web-shell`.
- Supporting `AuthType.QWEN_OAUTH`, `AuthType.QWEN_SUBSCRIPTION`, `AuthType.USE_VERTEX_AI`, or `AuthType.USE_OPENAI_RESPONSES` (`wireApi: 'responses'`).
- Adding tool calling, system prompts, streaming SSE responses, provider-specific extra body parameters, or automatic background inference.

## Proposed Solution

### 1. Public Types and Configuration

`packages/cli/src/serve/inbox/conversation-model.ts` exports:

- `InboxModelProtocol = 'openai' | 'anthropic' | 'gemini'`
- `InboxModelConfig`: `{ modelProviders?: ModelProvidersConfig; providerProtocol?: ProviderProtocolConfig; env: NodeJS.ProcessEnv; fastModel?: string }`
- `InboxModelRoute`: `{ id: string; label: string; model: string; protocol: InboxModelProtocol; endpoint: string; apiKey: string }`

### 2. Multi-Protocol Discovery and Endpoint Construction

`inboxRoutes(config)` builds `new ModelRegistry(modelProviders, providerProtocol)` and collects models from `AuthType.USE_OPENAI`, `AuthType.USE_ANTHROPIC`, and `AuthType.USE_GEMINI` in order, then passes the combined list through `buildAcpModelOptions(models)`.

- **ACP ID compatibility:** `buildAcpModelOptions` formats unique routes as `${modelId}(${authType})` (for example `demo(openai)`, `claude-haiku(anthropic)`, `gemini-flash(gemini)`) and assigns distinct `qwen-route:v1:<hash>` opaque IDs when duplicate `(modelId, authType)` entries exist. Models sharing the same name across different auth types remain distinct.
- **Safety gates (unchanged across all protocols):**
  - Skip non-chat modality models (`voiceOnly`/`imageOnly` filtered upstream by `buildAcpModelOptions`, `model.visionOnly`, and non-chat generation/audio/service model IDs matching `isGenerationModelId`-aligned families and task segments: `dall-e`, `gpt-image`, `imagen`, `flux`, `sdxl`, `stable-diffusion`, `midjourney`, `cogview`, `cogvideo`, `seedream`, `seedance`, `kolors`, `sora`, `veo`, `kling`, `hailuo`, `pika`, `runway`, `image`, `video`, `audio`, `voice`, `realtime`, `tts`, `asr`, `ocr`, `speech`, `transcribe`, `embedding`, `embeddings`, `rerank`, `reranker`, `moderation`, `whisper`, `sambert`, `gummy`, `t2v`/`i2v`/`t2i`/`i2i`, plus `sensevoice`/`cosyvoice`/`paraformer` prefixes and trailing `realtime` — intentionally fail-closed on multimodal `audio`/`image`/`video` chat variants such as `gpt-4o-audio-preview` because inbox triage exchanges text-only JSON), missing `registryBaseUrl` (no implicit default `baseUrl` fallback), missing `envKey`, `!Object.hasOwn(env, envKey)`, unparseable `baseUrl`, and empty/whitespace-only resolved `apiKey`.
  - Resolve `apiKey` through `resolveModelConfig` with only `{ [envKey]: env[envKey] }` so ambient `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` variables are never silently used when not declared by the model's `envKey`.
  - Reject any URL containing `username`, `password`, `search`, or `hash`.
  - Allow only `url.protocol === 'https:'` or (`url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)`). Reject external plaintext `http://` and `http://localhost`.
- **Protocol-specific endpoint construction** (stripping trailing `/` from `url.pathname` first to avoid duplicate prefixes):
  - `'openai'`: `${base}/chat/completions`
  - `'anthropic'`: `${base}/messages` if `base.endsWith('/v1')`, otherwise `${base}/v1/messages`
  - `'gemini'`: `${base}/models/${encodeURIComponent(id)}:generateContent` if `base.endsWith('/v1beta')`, otherwise `${base}/v1beta/models/${encodeURIComponent(id)}:generateContent`

### 3. Multi-Protocol `complete(route, messages, signal)`

Shared transport invariants across all protocols:

- Check `signal.throwIfAborted()` before building or sending requests; propagate `AbortSignal` aborts cleanly.
- Use `method: 'POST'` and `redirect: 'error'`.
- Enforce a `256 * 1024` byte (`256 KiB`) raw response body cap (`Oversized inbox response`).
- Enforce the exported `text` Zod validator on the final text reply (non-empty after `.trim()`, `Buffer.byteLength(value) <= 32 * 1024`).
- Enforce the exported `promptText` Zod validator on incoming planner prompts (non-empty after `.trim()`, `Buffer.byteLength(value) <= 96 * 1024`); the 32 KiB `text` cap still applies to replies and persisted assistant turns.
- Default `route.protocol` to `'openai'` when a legacy caller omits `protocol`.
- Emit only generic errors (`Invalid inbox messages`, `Inbox model failed`, `Oversized inbox response`, `Invalid inbox response`) so provider response bodies, redirect targets, Zod diagnostics, and API keys are never echoed.

Protocol wire contracts:

- **`'openai'`**:
  - Input validation before fetch: non-empty `messages` array strictly shaped as `{ role: 'user' | 'assistant', content: string }[]` (reject empty arrays and `system` / `tool` / unknown roles; strip unexpected keys).
  - Headers: `Content-Type: application/json`, `Authorization: Bearer ${route.apiKey}`.
  - Body: `{ model: route.model, messages, max_tokens: 4096 }`.
  - Response: single-element `choices` tuple; optional `finish_reason: 'stop'`; `message.role === 'assistant'`; `message.content` passes `text`; `tool_calls` and `function_call` must be `null` or `undefined`.
- **`'anthropic'`**:
  - Input validation before fetch: non-empty `messages` array strictly shaped as `{ role: 'user' | 'assistant', content: string }[]` (reject empty arrays and `system` / `tool` / unknown roles; strip unexpected keys).
  - Headers: `Content-Type: application/json`, `anthropic-version: 2023-06-01`, plus the same authentication and client identity as the main conversation. Native Anthropic hosts (`anthropic.com` and its subdomains, with or without a trailing dot) get `x-api-key: ${route.apiKey}` and the `QwenCode` `User-Agent`. Any other host gets `Authorization: Bearer ${route.apiKey}`, `x-app: cli`, and the `claude-cli/<version> (external, cli)` `User-Agent`.
  - Body: `{ model: route.model, max_tokens: 4096, messages }`.
  - Response: `type: 'message'` (optional if omitted by proxy, rejected if present with another value), `role: 'assistant'`, `stop_reason` nullable/optional string and never `'tool_use'`, non-empty `content` array where every block has `type: 'text'` and `text: string` (rejecting `tool_use`, `thinking`, or any non-text block), joined text satisfies `text`.
- **`'gemini'`**:
  - Input validation before fetch: non-empty `messages` array strictly shaped as `{ role: 'user' | 'assistant', content: string }[]` (reject empty arrays and non-user/assistant roles rather than silently coercing them).
  - Headers: `Content-Type: application/json`, `x-goog-api-key: ${route.apiKey}`.
  - Body: `{ contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })), generationConfig: { maxOutputTokens: 4096 } }`.
  - Response: single-element `candidates` tuple; `content.role` optional `'model'`; non-empty `content.parts` array parsed with `z.looseObject({ text: z.string() })` so every part must carry `text: string` and must NOT contain `functionCall` or `functionResponse` own keys (even when paired with `text` or set to `null`); joined text satisfies `text`.

### 4. Default Model Resolution (`resolveDefaultInboxModelId`)

`resolveDefaultInboxModelId(routes, fastModel)` trims `fastModel` and returns `undefined` if empty or undefined. Otherwise it resolves in strict deterministic order:

1. **Exact route ID:** `route.id === target` (matches standard `model(protocol)` IDs and opaque `qwen-route:v1:...` IDs).
2. **Protocol-prefixed selector (`<protocol>:<model>`):** when the substring before the first `:` is one of `'openai' | 'anthropic' | 'gemini'`, match `route.protocol === protocol && route.model === model` only when the match is unique (supporting model IDs containing additional colons such as `openai:qwen3:32b`). Returns `undefined` if empty, unmatched, or ambiguous.
3. **Unique bare model ID:** `route.model === target` only when exactly one route matches across all protocols (including bare colon-bearing model IDs such as `qwen3:32b`). Returns `undefined` if unmatched or ambiguous.

## Design Decisions and Rationale

- **Keep raw `fetch` + strict Zod validation instead of SDK clients:** Matches S2's minimal trusted surface (`redirect: 'error'`, strict byte cap, zero tool/hook/middleware inheritance, zero ambient env fallback).
- **Use `z.looseObject` for Gemini `Part` validation:** Standard `z.object` strips unknown keys before `.refine(...)`, which would silently discard `{ text: "ok", functionCall: { ... } }`. Using `z.looseObject` guarantees `Object.hasOwn(part, 'functionCall')` and `Object.hasOwn(part, 'functionResponse')` observe the raw wire object.
- **Sanitize JSON parse and Zod failures inside `complete()`:** Previously `conversation.ts` masked parse errors in its outer `catch`, leaving direct callers of `complete()` exposed to raw `SyntaxError` / `ZodError` messages that could echo provider bodies. Wrapping parse/validation failures in `Invalid inbox response` keeps `complete()` safe standalone.
- **Fail closed on ambiguous `fastModel` selectors:** Guessing the first route when two endpoints expose the same model name could send inbox context to the wrong provider or billing account. Returning `undefined` lets the caller or UI ask for an explicit selection.

## Constraints and Risks

- **`fastOnly` models:** `buildAcpModelOptions` excludes `fastOnly: true` entries by design to keep ACP model option IDs consistent with the rest of `qwen serve`. A `fastModel` pointing only to a `fastOnly: true` entry will not appear in `inboxRoutes` and `resolveDefaultInboxModelId` will return `undefined`.
- **Pinned-endpoint `\0<baseUrl>` selectors in `settings.json`:** The Web Shell settings picker persists `fastModel` via `resolveAcpFastModelSelector` as `${authType}:${id}\0${registryBaseUrl}` (for example `openai:deepseek-v4.1-flash-1214\0https://api.example.com/v1`). `resolveDefaultInboxModelId` intentionally does not strip `\0<baseUrl>` because stripping could silently redirect a removed pinned endpoint to another route. The HTTP route wiring slice should handle pinned-endpoint matching or normalization explicitly if it passes `loadLiveSettings().fastModel`.
- **Provider response variations:** Strict text-only validation rejects Anthropic `thinking` blocks or Gemini non-text parts by design; models configured with mandatory extended thinking blocks on Anthropic should not be selected for this text-only endpoint unless thinking blocks are disabled or stripped upstream.

## Validation Plan and Acceptance Criteria

- Run `cd packages/cli && npx vitest run src/serve/inbox/conversation-model.test.ts src/serve/inbox/conversation.test.ts src/serve/routes/inbox-agent.test.ts`.
- Verify all existing tests in `conversation.test.ts` and `routes/inbox-agent.test.ts` pass unchanged.
- Verify `conversation-model.test.ts` proves against real loopback HTTP servers:
  - Multi-protocol discovery, ACP ID formatting/disambiguation, endpoint prefix normalization, and all URL/env/visionOnly/authType safety gates.
  - All three priority tiers and ambiguity/edge cases of `resolveDefaultInboxModelId`.
  - Exact wire headers/bodies and strict adversarial response rejection (tools, non-text blocks, multi-candidate, redirects, oversized bodies, secret-free error messages, abort handling) for OpenAI, Anthropic, and Gemini.
- Run Prettier format check and TypeScript typecheck on affected files.

## Integration Notes and Follow-Up Work

- `packages/cli/src/serve/server.ts` currently passes `{ modelProviders, providerProtocol, env }` to `registerInboxAgentRoutes`; follow-up wiring can pass `fastModel` from `loadLiveSettings()` into `InboxModelConfig`.
- `packages/cli/src/serve/routes/inbox-agent.ts` can expose `defaultModelId: resolveDefaultInboxModelId(routes, config.fastModel)` on `GET /daemon/inbox/agent` and include `protocol` metadata only if the SDK/UI contract requires it.
- Because `conversation.ts` hashes `[key, id, route.model, route.endpoint, route.apiKey]` into its binding digest and passes `route` directly to `complete(route, messages, combined)`, `createInboxConversation` automatically supports Anthropic and Gemini routes without changes to `conversation.ts`.

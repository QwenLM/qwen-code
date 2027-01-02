# Dynamic Host Model Catalog and Session Context Synchronization

[English](2026-12-28-managed-dynamic-model-catalog.md) | [简体中文](2026-12-28-managed-dynamic-model-catalog.zh-CN.md)

## Problem and Current State

Managed Agent currently offers two model configuration paths for Hosted execution: an immutable per-Session connection supplied at creation (`model_config` / `modelConfig`), and a static server-configured catalog (`qwen.managed-agent.model-catalog`) for Workspace-bound Sessions. In Hosted platform integrations where a trusted host routes requests through a deployment model gateway and manages model entitlements dynamically, four gaps prevent runtime catalog updates and accurate Session context tracking:

1. **Startup-only static catalog without context window metadata**: `ManagedAgentProperties.ModelOption` and `WebShellModelOption` carry only `{modelId, label, reasoningEfforts}` without `contextWindowSize`. `ManagedStoreAssembly` evaluates `ManagedSessionModelConfigs.catalog(properties)` once at Spring startup and injects an immutable list into `AgentSessionQueries`, `AgentSessionPolicies`, and `AgentSessionAdmissions`. Furthermore, `POST /api/agent/web-shell/v1/session-options/query` (`WebShellSessionOptions`) returns `modelSelectionSupported` without `models`, leaving pre-creation callers without a live catalog discovery response.
2. **Duplicated Harness model configuration requirement**: `applyHostedModelPin` in `packages/serve/src/hosted-harness-model.ts` requires every selected `modelId` to exist uniquely in the Hosted Harness's local `modelProviders` settings. When a host changes downstream routing at its gateway instead of duplicating models across Java server and Harness configurations, the Harness continues preparing requests with its deployment default model ID and default window, causing `sessions/get.modelContext.modelId` and `session-context-usage/query.context.model` to report the deployment default rather than the model used for the Turn.
3. **Stale context window limits in automatic compaction**: `SubmitHarnessTurn.modelSelection` and `managed-admission` carry only `{modelId, revision, reasoningEffort?}`. Switching to a model with a smaller window (for example 128K to 32K) leaves `ContentGeneratorConfig.contextWindowSize` at the old or default limit, delaying automatic compaction until requests exceed the provider limit; switching back to a larger window can trigger unnecessary compaction.
4. **Heuristic reasoning-effort rejection on unlisted runtime models**: When a dynamically published model is absent from the Harness's local `modelProviders`, `isHostedReasoningEffortSupported` falls back to name-based heuristics that can reject tiers explicitly declared by the host catalog.

## Goals and Scope Boundaries

- Allow a trusted host to publish, query, refresh, and reset a tenant-scoped model catalog at runtime over the internal surface, specifying each model's `modelId`, `label`, optional `contextWindowSize`, optional `reasoningEfforts`, and optional `allowedActorIds`, without restarting either `managed-agent-server` or the Hosted Harness.
- Preserve existing static `qwen.managed-agent.model-catalog` deployments unchanged when no dynamic catalog is published for a tenant.
- Expose authorized runtime catalog models for both new Session creation (`session-options/query` and `sessions/create`) and subsequent Turn switches (`session-models/query`, `session-models/change`, and ACP `configOptions`), explicitly rejecting unauthorized, removed, or invalid selections.
- Freeze the selected model's ID, revision, reasoning effort, context window, declared reasoning efforts, and host-catalog provenance onto each newly admitted Turn so later Session switches or catalog edits never alter an already admitted Turn.
- Execute host-catalog models in the Hosted Harness over the deployment's configured gateway connection when no static `modelProviders` entry matches, applying the selected model's effective context window (respecting explicit operator limits and configured compaction thresholds) before preparing the next Turn or compression operation.
- Keep `modelSelection` (next-Turn selection) distinct from `modelContext` and `session-context-usage/query` (last observed main-model usage): never relabel Model A's token counts as Model B's while fresh usage is unavailable, and synchronize both context views to the observed model, window, and Turn once a main-model request commits.
- Out of scope: mutating explicit per-Session `model_config` credentials after creation, adding provider API keys or upstream URLs to the model catalog, or rewriting `packages/core` compaction algorithms.

## Proposed Solution

### 1. Catalog Metadata, SQL Persistence, and Internal Host API

- **Option metadata**:
  - Extend `ManagedAgentSettings.ModelOption`, `ManagedAgentProperties.ModelOption`, and `ApiModels.WebShellModelOption` with optional `Long contextWindowSize` (`1 .. 9_007_199_254_740_991`, omitted from JSON when `null`).
  - Extend `ApiModels.WebShellSessionOptions` (`POST /api/agent/web-shell/v1/session-options/query`) with `List<WebShellModelOption> models` (actor-filtered models when `modelSelectionSupported` is `true`, otherwise empty) so new Session creation discovers runtime-published models without relying on static boot presets.
- **Durable SQL catalog (`V16__dynamic_model_catalog.sql`)**:
  - Add table `ma_model_catalog` keyed uniquely by `tenant_id` (`VARCHAR(36)`), storing `revision` (`BIGINT UNSIGNED`, `1 .. MAX_SAFE_INTEGER`), `catalog_json` (`MEDIUMTEXT`), `gmt_create`, and `gmt_modified`.
  - Each stored entry contains validated `modelId` (`<= 128` UTF-16 units, unique per catalog), `label` (`<= 512` UTF-16 units, defaults to `modelId`), optional `contextWindowSize`, optional `reasoningEfforts` (canonical `low`, `medium`, `high`, `xhigh`, `max`), an optional [`reasoning` declaration](2026-12-28-managed-model-thinking-off.md#1-catalog-declaration), and optional `allowedActorIds` (`<= 256` non-blank actor IDs; never serialized into `WebShellModelOption`). Each catalog accepts at most 256 models and 256 KiB of request payload.
  - **Authority and static fallback**: When a tenant has no row in `ma_model_catalog`, `ManagedModelCatalogStore` returns the static `qwen.managed-agent.model-catalog`. Once a dynamic row exists for `tenant_id`, that row is authoritative for the tenant (publishing `models: []` withdraws all selectable models without falling back to static settings; deleting the dynamic row restores static fallback).
- **Internal host routes (`ManagedModelCatalogController` and `TenantContextFilter`)**:
  - Mount `GET`, `PUT`, and `DELETE` on `/internal/managed-model-catalog/v1/catalog` with `Cache-Control: no-store` and `TenantContextFilter` enforcement of `X-Qwen-Tenant-Id`.
  - Require `X-Qwen-Tenant-Id` and the loopback operator credential (`OperatorCredential.require`: constant-time `Authorization: Bearer <runtime-broker.token>` on a loopback listener, either the loopback `qwen.managed-agent.internal-server.port` or the loopback server listener); reject non-loopback or unauthenticated calls with `403 operator_credential_required`.
  - `PUT` accepts `{ expectedRevision, models }`: `expectedRevision` must be `null` (or `0`) when creating revision `1`, or equal to the current stored `revision` to advance to `revision + 1` (an identical retry at the current revision replays idempotently; stale revisions fail with `409 model_catalog_conflict`). `DELETE` accepts optional `expectedRevision` and removes the tenant's dynamic override.

### 2. Admission Validation and Immutable Per-Turn Snapshots

- **Authorization and removal checks**:
  - Filter catalog reads (`session-options/query`, `session-models/query`, ACP `configOptions`, and `webShellSessions` `modelChange` capability) by `allowedActorIds` (when present) and by `harness.supportsHostModelCatalog()` (omitting options that require `host-model-catalog/1` against an older Harness) in addition to existing Workspace RBAC (`READER` to read, `OPERATOR`/`OWNER` to select or switch).
  - Unlisted, removed, or actor-unauthorized models fail explicitly with `400 unsupported_model` at creation and `session-models/change`.
  - When admitting a new user Turn (`AgentSessionCommands.insertTurnCommand`) or manual `context_compression` operation (`AgentExecutionOperations`) on a Session with `ma_session.model_id != null`, re-resolve `model_id` against the tenant's current catalog for the submitting actor under the Session row lock:
    - If the previously selected model has been removed or the actor is not authorized to use it, reject new Turn/compression admission explicitly with `409 model_unavailable` rather than silently falling back to the deployment default.
    - Otherwise snapshot the catalog entry's current `contextWindowSize`, canonical `reasoningEfforts`, and `is_host_catalog_model` flag onto the new `ma_turn` row (and into `ma_operation.request_json` for `context_compression`).
- **Turn snapshot schema (`V16__dynamic_model_catalog.sql`)**:
  - Add nullable `model_context_window BIGINT UNSIGNED`, nullable `model_reasoning_efforts VARCHAR(64)`, and `is_host_catalog_model TINYINT UNSIGNED NOT NULL DEFAULT 0` to `ma_session` and `ma_turn` with `CHECK` constraints tying them to `model_id IS NOT NULL`.
  - Already admitted Turns execute, retry, and recover strictly from their frozen `ma_turn` and `managed-admission` snapshots; subsequent `session-models/change` calls or host catalog refreshes cannot mutate an admitted Turn.

### 3. Private Harness Capability Negotiation and Protocol

- Register `HarnessFeature.HOST_MODEL_CATALOG("host-model-catalog/1", MODEL_SELECTION)` in Java and advertise `'host-model-catalog/1'` in `packages/serve/src/hosted-harness-contract.ts`.
- Require `host-model-catalog/1` whenever a Session, Turn, or compression operation carries `hostCatalog == true` or `contextWindowSize != null` (including `QwenHostedHarnessConnector.serves`, `doSubmit`, `prepareContextCompression`, `HarnessPoolConnector`, and `HostedHarnessClient`), failing closed against older Harnesses while keeping plain static `model-selection/1` payloads byte-compatible when those fields are absent.
- Extend `SubmitHarnessTurn.modelSelection`, `HostedCompressionIntent.modelSelection`, and `HostedModelSelection` in `managed-admission` with optional `contextWindowSize`, `reasoningEfforts`, and `hostCatalog`. Verify deep equality on replay in `turn.ts` and `hosted-context-compression.ts`, returning `409 hosted_prompt_conflict` on mismatched replays and restoring the exact snapshot across takeover, approval continuation, and Harness reattachment.

### 4. Hosted Harness Execution, Effective Window Limits, and Compaction

- **Dynamic gateway model binding without duplicated Harness settings**:
  - In `runHostedHarnessTextTurn` (`hosted-harness-model.ts`) and `HostedContextCompression.createConfig` (`hosted-context-compression.ts`), keep `applyHostedModelPin` against `config.getAllConfiguredModels()` when an unambiguous static entry matches (`matches.length === 1`; ambiguous matches or unmatched `qwen-route:m1:*` IDs still fail closed with `HostedModelUnavailableError`).
  - When `modelSelection.hostCatalog === true` and `matches.length === 0` (the model is not listed in Harness `settings.json`), resolve the Harness's deployment default provider connection from operator settings/environment (requiring a valid key-based `authType`, credentials, and optional `baseUrl` / headers) and pass a synthesized per-Turn `hostPolicy.modelConfiguration` into `loadCliConfig` with `model: modelSelection.modelId`. This prevents `ModelsConfig.syncAfterAuthRefresh` from resetting an unlisted model back to the registry default while keeping global settings and other Sessions isolated.
  - Extend `resolveHostedCatalogModelConfiguration` so depth-1 public child Sessions inheriting a parent's host-catalog route on the same `(authType, endpointDigest)` bind the parent's model on the deployment gateway instead of failing registry lookup.
- **Effective context window and automatic compaction**:
  - Before `LlmChat` prepares the Turn or evaluates pre-send compaction, compute the effective `contextWindowSize`:
    - If a matched static provider/preference setting explicitly configured a positive `contextWindowSize` (`source.kind === 'modelProviders'` or `'settings'`), clamp with `Math.min(catalogWindow, configuredWindow)`;
    - Otherwise apply `modelSelection.contextWindowSize` directly and mark `sources['contextWindowSize']` as `{ kind: 'programmatic', detail: 'host model catalog' }` so local loopback server probing (`applyLocalServerContextWindowProbe`) treats it as authoritative.
  - `ChatCompressionService` and `LlmChat` automatically recompute `computeThresholds(effectiveWindow, config.getAutoCompactThreshold(), config.autoCompactTokenLimit)` and output token clamps before preparing the outbound request, respecting configured `autoCompactThreshold` and `autoCompactTokenLimit` ceilings.
- **Reasoning effort validation**:
  - When `modelSelection.reasoningEfforts` is supplied (or empty on a `hostCatalog` selection), `isHostedReasoningEffortSupported` validates the requested `reasoningEffort` against the host catalog's declared tiers rather than rejecting unlisted models through name heuristics, then applies protocol-specific mapping via `applyReasoningEffort`.

### 5. Context Attribution, Stale Handling, and View Synchronization

- On `session-models/change`, `AgentSessionPolicies` continues calling `ManagedModelDiagnosticProjection.clearLegacyModelContext` and `invalidateModelContext` (`settled_at = NULL` on `hosted_context_usage`):
  - `sessions/get` reports `modelSelection` as the newly selected model while omitting `modelContext` (`null`) until a main-model request on the new selection commits.
  - `session-context-usage/query` reports `stale: true` (`staleReasons: ["context_changed"]`) while keeping `context.model`, `context.turnId`, `context.inputTokens`, and `context.contextWindowSize` attributed to the previous model's Turn—never relabeling Model A's token counts as Model B's.
- In `resolveHostedResumeTokenCounts` (`hosted-turn-token-counts.ts`), drop resident anchors when `llmPreparedProviderPin` changes and mark `chat_compression` tail counts as estimated (`isEstimated: true`) whenever the active model differs from the model recorded on the compression record, ensuring cross-model switches re-estimate history tokens rather than reusing another model's authoritative count.
- Once a main-model request commits (`output_committed`), `captureManagedContext` and `ManagedSessionDiagnostics` publish `prepared.request.model` and the effective `contextWindowSize`, advancing `hosted_context_usage` (`settled_at = occurredAt`) so `sessions/get.modelContext` and `session-context-usage/query.context` agree on observed model, window, token counts, thresholds, and Turn.

## Design Decisions and Rationale

- **Dedicated `ManagedModelCatalogStore` for class-size ratchet compliance**: `AgentExecutionOperations`, `ManagedAgentStore`, and `AgentSessionAdmissions` sit at their exact `ClassSizeRatchetTest` line ceilings. Encapsulating SQL catalog reads, actor filtering, and admission resolution in a dedicated `persistence` collaborator keeps existing store classes within their ratchets without raising ceilings.
- **Non-compatible `V16` migration**: Because older Java writers would not populate or forward `ma_turn.model_context_window` and `is_host_catalog_model`, `V16__dynamic_model_catalog.sql` intentionally omits the `compat_` marker so mixed old/new Java writers cannot share an upgraded database; deploy upgraded Harnesses (`host-model-catalog/1`) before rolling upgraded Java servers.
- **Synthesized per-Turn `modelConfiguration` for unlisted host-catalog models**: Reusing `loadCliConfig`'s isolated `hostPolicy.modelConfiguration` seam avoids modifying `packages/core`'s `ModelsConfig` state machine and prevents `syncAfterAuthRefresh` from reverting unlisted dynamic model IDs to the default provider model.

## Constraints and Risks

- **Deployment gateway credentials**: Executing an unlisted host-catalog model requires the Hosted Harness to have a valid deployment default key-based provider connection (environment variables or default `modelProviders` entry with cached/resolvable credentials). Missing or ambiguous ambient credentials fail closed with `HostedModelUnavailableError` (`model_unavailable`).
- **Immutable `model_config` boundary**: Sessions created with explicit per-Session `model_config` remain immutable (`409 model_config_immutable`) and do not participate in host-catalog switching.
- **Rollout order**: Upgrade Hosted Harness instances to advertise `host-model-catalog/1` before publishing dynamic model catalogs or `contextWindowSize` entries in `managed-agent-server`.

## Validation Plan and Acceptance Criteria

- **Java unit, schema, and contract tests**:
  - Runtime `GET`/`PUT`/`DELETE` catalog lifecycle, optimistic revision conflicts, idempotent replay, tenant isolation, `allowedActorIds` filtering, static `qwen.managed-agent.model-catalog` fallback, and internal-surface credential enforcement.
  - Creation (`session-options/query`, `sessions/create`), mid-Session switching (`session-models/query`, `session-models/change`), explicit rejection of unauthorized/removed/invalid selections, and preservation of frozen `ma_turn` snapshots across switches and catalog edits.
  - `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`, `ModuleArchitectureTest`, `ClassSizeRatchetTest`, `ManagedLocalH2MigrationTest`, Checkstyle, and SpotBugs.
- **TypeScript unit tests (`packages/serve` and `packages/web-shell`)**:
  - Dynamic host-catalog execution without local `modelProviders` duplication, effective `contextWindowSize` clamping against explicit settings, declared `reasoningEfforts` validation, depth-1 child route inheritance, and cross-model `resolveHostedResumeTokenCounts` isolation.
  - WebShell generated OpenAPI types and `WorkspaceBindingCreator` live `session-options/query` catalog consumption.
- **Cross-language real-process integration (`HostedDynamicModelCatalogProcessIT`)**:
  1. Start a Session with Model A (128K window); publish Model B (32K window) at runtime through the internal host catalog API and verify it appears for the authorized user and is rejected for unauthorized users.
  2. Run Turn 1 on A, switch to B, verify `sessions/get.modelContext` is `null` and `session-context-usage/query` marks A's measurement `stale: true` before Turn 2, run Turn 2 on B, then switch back to A for Turn 3—verifying outbound HTTP `model`, `modelSelection`, `modelContext`, and `session-context-usage/query` match after each completed Turn.
  3. Construct controlled history (~40K estimated tokens) between B's (~27.2K) and A's (~95K) auto-compaction thresholds; verify A sends without compaction while switching to B triggers automatic compaction before the main request, both on a resident Harness and after reattaching a fresh Harness process.

## Open Questions

None.

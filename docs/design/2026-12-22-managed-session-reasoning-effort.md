# Per-session reasoning effort through the Hosted Harness

[English](2026-12-22-managed-session-reasoning-effort.md) | [简体中文](2026-12-22-managed-session-reasoning-effort.zh-CN.md)

## Problem and current behavior

Managed Agent clients can either supply an immutable explicit Session model
configuration (`model_config` / `modelConfig`) at creation or select a published
model ID from `qwen.managed-agent.model-catalog` for Workspace-bound Sessions.
Neither path can request a per-Session reasoning effort tier:

- `SessionModelConfig` and `parseHostedModelConfig` accept only seven numeric
  sampling fields in `generation_config` (`temperature`, `top_p`, `top_k`,
  `max_tokens`, `presence_penalty`, `frequency_penalty`, `seed`), so adding
  `reasoning_effort` fails with `400 invalid_model_config`.
- Catalog-backed model selection (`POST /api/agent/web-shell/v1/sessions/create`,
  `session-models/query`, and `session-models/change`) carries only `modelId`
  and `revision`.
- Meanwhile, `packages/core` already defines the canonical `ReasoningEffort`
  ladder (`low`, `medium`, `high`, `xhigh`, `max`) and provider-specific request
  mappings for OpenAI Chat Completions, OpenAI Responses, Anthropic Messages,
  and Gemini.

## Goals and scope boundaries

- Support optional canonical reasoning effort values (`low`, `medium`, `high`,
  `xhigh`, `max`) on both explicit Session `model_config` and catalog-backed
  Session model selection.
- Preserve existing defaults when reasoning effort is omitted on either path.
- Keep explicit `model_config` immutable after creation and keep credentials out
  of all public readbacks, events, receipts, and journal resources.
- Allow catalog-backed Sessions to read supported effort tiers per model, set an
  initial effort with `modelId` at creation, change effort for later Turns
  (including when `modelId` stays unchanged), and clear effort back to default
  by omitting `reasoningEffort` on a subsequent change or model switch.
- Reuse Core's provider-specific wire mapping and fail closed clearly on invalid
  values, unsupported models or tiers, and older Harness generations.
- Out of scope: changing global operator defaults, adding arbitrary provider
  escape hatches (`extra_body`, raw `thinking_budget`), disabling thinking via a
  new `"none"` tier, or adding a new browser UI picker beyond keeping WebShell's
  typed Managed client synchronized with OpenAPI.

## Proposed solution

### 1. Explicit Session model configuration (`model_config` / `modelConfig`)

- Extend `SessionModelConfig.generation_config` with optional
  `reasoning_effort`, accepting only exact lowercase canonical values
  (`low`, `medium`, `high`, `xhigh`, `max`). Reject any other type or string
  with `400 invalid_model_config`.
- Include `reasoning_effort` in `SessionModelConfig.wireValue()` when present so
  it participates in the canonical SHA-256 digest and creation idempotency checks,
  while omitting it produces byte-identical canonical JSON and digests for
  existing callers.
- Persist a non-secret boolean capability bit `is_model_config_reasoning` on
  `ma_session` alongside the encrypted ciphertext so Harness routing and claim
  eligibility can enforce `reasoning-effort/1` without decrypting credentials.
  Child Session inheritance copies and re-encrypts the full configuration and
  its capability bit.
- In `parseHostedModelConfig`, parse `generation_config.reasoning_effort` onto
  `HostedModelConfig.reasoning = { effort }` (never into `samplingParams`) so
  `loadCliConfig` and Core's provider adapters map it to each protocol's native
  wire fields (`reasoning_effort` / `reasoning`, `reasoning.effort` +
  `summary: 'auto'`, `output_config.effort` + adaptive/manual thinking, or
  `thinkingConfig.thinkingLevel`). Omitting `reasoning_effort` leaves
  `HostedModelConfig.reasoning` undefined, preserving prior defaults.

### 2. Catalog-backed model selection

- Extend `qwen.managed-agent.model-catalog` entries (`ModelOption` and
  `WebShellModelOption`) with optional `reasoningEfforts` (a deduplicated list
  of canonical tiers; omitted from JSON when empty). Populate it automatically
  from Core/CLI model reasoning capabilities in `managed-local-models.ts`.
- Extend `WebShellModelSelection` with optional `reasoningEffort` (omitted from
  JSON when null/default), `WebShellSessionModels` and `WebShellSessionOptions`
  with `reasoningEffortSupported`, `WebShellChangeModelRequest` with optional
  `reasoningEffort`, and `WebShellCreateRequest` with optional `reasoningEffort`
  (requiring `modelId` and mutually exclusive with `modelConfig`).
- Admission and change rules:
  - Syntactically invalid values fail with `400 invalid_reasoning_effort`.
  - Supplying `reasoningEffort` without `modelId` at creation fails with
    `400 invalid_reasoning_effort`; supplying it together with `modelConfig`
    fails with `400 invalid_model_config`.
  - When `reasoningEffort` is non-null, require Harness feature
    `reasoning-effort/1` (`409 unsupported_feature` otherwise) and require the
    selected catalog entry to list that tier in `reasoningEfforts`
    (`400 unsupported_reasoning_effort` otherwise).
  - Changing `reasoningEffort` with the same `modelId` increments
    `model_revision`, enforces `expectedRevision`, writes the new value to
    `ma_session`, records it in the receipt and `session.model.changed` event,
    and isolates Sessions from one another.
  - Omitting `reasoningEffort` on `session-models/change` clears the override
    (`reasoning_effort = NULL`), so switching from a reasoning model to a
    non-reasoning model or resetting to default never leaves a stale effort.
  - Include `reasoningEffort` in request idempotency digests only when non-null,
    so existing omitted-effort digests remain unchanged while same-key retries
    with different effort conflict (`409 idempotency_conflict`).

### 3. Persistence, Turn snapshots, and resume

- Add incremental Flyway migration `V10__session_reasoning_effort.sql` (without
  modifying shipped `V1`–`V9` migrations):
  - `ma_session.reasoning_effort VARCHAR(16)` with check constraint tying a
    non-null canonical tier to `model_id IS NOT NULL AND model_revision >= 1`.
  - `ma_session.is_model_config_reasoning TINYINT UNSIGNED NOT NULL DEFAULT 0`
    with check constraint tying `1` to `model_config_digest IS NOT NULL`.
  - `ma_turn.reasoning_effort VARCHAR(16)` with check constraint tying a
    non-null canonical tier to `model_id IS NOT NULL AND model_revision IS NOT NULL`.
- Update `ManagedSchemaProjection` (`SESSION`, `TURN`), `AgentSessionCommands`
  (`insertTurn` snapshots `ma_session.reasoning_effort` atomically into
  `ma_turn.reasoning_effort`), `AgentSessionQueries` (`findModelSelections`,
  `findTurnModelSelection`), and `AgentExecutionOperations`
  (`beginContextCompression` snapshots `reasoningEffort` in `modelSelection`).
- Already admitted Turns retain their immutable `ma_turn.reasoning_effort`
  snapshot across retries, resumes, and subsequent Session model changes.

### 4. Private Harness protocol and older Harness compatibility

- Advertise `'reasoning-effort/1'` in `hosted-harness-contract.ts` and register
  `HarnessFeature.REASONING_EFFORT("reasoning-effort/1", null)` in Server.
- Extend `SubmitHarnessTurn.Builder.modelSelection(modelId, revision, reasoningEffort)`
  and `HostedHarnessClient.submitTurn` so `reasoningEffort` is included on the
  wire only when non-null and rejected by the SDK if the Harness does not
  advertise `reasoning-effort/1`.
- Gate `QwenHostedHarnessConnector.serves(...)`, `modelConfigDigest(...)`,
  `requireAttachable(...)`, `doSubmit(...)`, `prepareContextCompression(...)`,
  and side-query admission on `supportsReasoningEffort()` whenever a Session or
  active Turn requires reasoning effort, ensuring mixed pools route only to
  capable Harnesses and older Harnesses fail closed.
- Extend `parseHostedModelSelection` to validate optional `reasoningEffort` and
  persist it inside the Turn's durable `managed-admission` resource, so wake
  takeover, approval continuation, and restart resume reload the Turn's exact
  `reasoningEffort` and reject conflicting prompt replays (`409 hosted_prompt_conflict`).

### 5. Hosted Harness execution and unsupported-model surfacing

- After `loadCliConfig`, model pinning, `initialize()`, and `refreshAuth()`, run
  a shared `applyHostedReasoningEffort(config, requestedEffort)` check across
  primary Turns, context compression, workflow Turns, and model-backed Hook
  runs (no-op when `requestedEffort` is omitted). Primary Turns and context
  compression resolve `requestedEffort` from explicit `model_config` or, when
  absent, from catalog `modelSelection.reasoningEffort`; workflow Turns and
  model-backed Hooks run their own pinned model rather than the Session's
  catalog selection, so they validate and apply explicit Session `model_config`
  reasoning effort only. Primary Turns and workflow Turns send the selected
  effort on the outgoing provider request, while cold context compression and
  prompt Hooks validate unsupported tiers fail-closed before calling the
  provider and preserve Core's intentional per-request thinking opt-out
  (`thinkingConfig.includeThoughts = false`).
- Reject explicitly disabled thinking (`reasoning: false`), toggle-only models,
  known non-reasoning Qwen/coder models, declared/built-in capability mismatches
  (GPT-5/6, DeepSeek V4, Gemini 4, Kimi K3, tiered Qwen), Anthropic versioned
  tier ceilings, Gemini `xhigh`/`max` limits, and generic OpenAI-compatible
  `max` ceilings by throwing `HostedReasoningEffortUnsupportedError` before any
  outbound model request is issued.
- Map `HostedReasoningEffortUnsupportedError` to Turn stop reason and error code
  `reasoning_effort_unsupported` with an actionable message, mirroring
  `image_input_unsupported`.
- When supported, clear conflicting static request overrides on the per-Turn
  config and apply the requested effort via Core's `applyReasoningEffort`,
  leaving global settings and other Sessions untouched.

## Design decisions and rationale

- **Reuse `ContentGeneratorConfig.reasoning.effort` instead of `samplingParams`**:
  Core's OpenAI, OpenAI Responses, Anthropic, and Gemini generators all read
  `reasoning.effort` as the single cross-provider abstraction. Putting
  `reasoning_effort` into `samplingParams` would bypass Anthropic, Gemini, and
  Responses translation.
- **Explicit catalog `reasoningEfforts` plus Harness execution guard**:
  Declaring `reasoningEfforts` on `qwen.managed-agent.model-catalog` lets the
  control plane advertise supported choices in `session-models/query` and reject
  unsupported catalog selections synchronously with `400 unsupported_reasoning_effort`.
  Keeping an execution-time preflight guard in the Hosted Harness protects both
  explicit `model_config` (which has no catalog entry) and misconfigured catalog
  routes before sending provider requests.
- **Single `reasoning-effort/1` capability token**:
  Both explicit `model_config.generation_config.reasoning_effort` and catalog
  `modelSelection.reasoningEffort` ship together in the Hosted Harness, so one
  feature token cleanly fences older Harnesses on both paths while keeping
  omitted-effort traffic 100% backwards-compatible.
- **Incremental `V10` migration and `is_model_config_reasoning` flag**:
  Preserves shipped `V1`–`V9` Flyway immutability and lets `serves()` filter
  older Harnesses in O(1) without decrypting `model_config_ciphertext`.

## Constraints and risks

- **Class-size ratchet**: `AgentSessionPolicies`, `AgentSessionCommands`,
  `AgentSessionAdmissions`, and `AgentExecutionOperations` sit at or near their
  ratchet ceilings; shared validation and wire-mapping helpers live in
  `ManagedSessionModelConfigs` so no pinned class grows past its limit.
- **Provider-side rejection for unknown custom models**: For arbitrary third-party
  model IDs supplied via `model_config` with no built-in capability entry,
  Core forwards the mapped wire field and any provider HTTP 400 still surfaces
  as `model_request_rejected`.
- **Upgrades and rollbacks**: Upgrade Hosted Harnesses before enabling client
  requests that set reasoning effort. Sessions with persisted `reasoning_effort`
  or `is_model_config_reasoning = 1` refuse attachment to older Harnesses rather
  than silently dropping the setting.

## Validation plan and acceptance criteria

- **TypeScript unit & endpoint-capture tests**:
  - `hosted-model-config.test.ts`: canonical tiers, omitted behavior, invalid
    values, `samplingParams` separation.
  - `hosted-model-selection.test.ts`: optional `reasoningEffort` parsing and
    rejection of invalid shapes.
  - `hosted-harness-model.reasoning-effort.test.ts`: verify real
    HTTP requests captured at local test endpoints across protocols (`openai`,
    `openai-responses`, `anthropic`, `gemini`) for two supported levels on the
    same model plus omitted default behavior, unsupported model/tier refusal
    before outbound call (`HostedReasoningEffortUnsupportedError`), session
    isolation, catalog-selection effort on context compression, and explicit
    `model_config` effort on workflow Turns and prompt Hooks.
  - `hosted-harness-session.model-and-memory.test.ts`: Turn admission,
    `reasoning_effort_unsupported` surfacing, resume/takeover snapshot retention,
    and replay conflict when `reasoningEffort` differs.
  - `managed-local-models.test.ts` and `java-managed-agent-provider.reasoning-effort.test.ts`:
    local catalog `reasoningEfforts` derivation and WebShell Managed provider parsing.
- **Java SDK & Managed Agent Server tests**:
  - `HostedHarnessClientTest`: `reasoning-effort/1` gating and wire serialization.
  - `ManagedSessionModelConfigTest`, `ManagedModelSelectionTest`, and
    `QwenHostedHarnessReasoningEffortTest`: `generation_config.reasoning_effort`
    validation, idempotency, immutability, redaction/no credential readback,
    child inheritance, catalog `reasoningEfforts` validation and readback,
    creation with `modelId` + `reasoningEffort`, same-model effort change, model
    switch clearing effort, revision conflict, active Turn snapshot preservation,
    unsupported model/tier refusal, older Harness refusal, and Session isolation.
  - `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`,
    `ManagedStoreDecompositionTest`, `ClassSizeRatchetTest`, `ModuleArchitectureTest`,
    `ManagedSchemaIncrementalDdlTest`, `ManagedLocalH2MigrationTest`, and
    Checkstyle / SpotBugs.
  - `HostedReasoningEffortProcessIT`: real-process cross-language test capturing
    provider HTTP requests from the Java Server through the real Hosted Harness
    (`dist/cli.js`) for both explicit `model_config` and catalog-backed
    `session-models/change`, including resume after Harness restart.
- **OpenAPI, configuration docs, and WebShell**:
  - Regenerate WebShell API types via
    `npm run generate:managed-agent-api --workspace=packages/web-shell`.
  - Regenerate Managed Agent configuration reference via
    `node scripts/generate-managed-agent-configuration-reference.mjs` and verify
    `--check`.
  - Run `npm run build && npm run typecheck`, affected TS tests, and `npm run test:scripts:unit`.

## Open questions

None.

# Inbox M9: Model Pool Execution Wiring, Model+Effort Routing, and Same-Pool Fallback

[English](inbox-m9-model-pool-execution.md) | [简体中文](inbox-m9-model-pool-execution.zh-CN.md)

## Problem Statement

M1–M5 introduced the `modelPools` settings contract, the deterministic same-pool
resolver (`packages/serve/src/inbox/model-pool.ts`), confirmed maintenance
preference recommendations, and quota/rate-limit health-key isolation rules.
However, real Event Inbox maintenance execution still routes through a single
`executionModelServiceId` or the legacy autofix repair router:

1. Configured `settings.modelPools` and live `ModelRouteHealthTracker` states
   are not mapped into real maintenance dispatches.
2. Selected `reasoningEffort` tiers are not transmitted to reused developer
   sessions or restricted maintenance turns.
3. Reusing an active developer session via `unstable_setSessionModel` /
   `setSessionConfigOption` mutates the session's in-memory model/effort and
   appends a `session_model` transcript record, overwriting the developer's
   manual selection.
4. Runtime `quota`, `rate-limit`, and `service-unavailable` failures do not
   trigger deterministic same-pool fallback or explicit pause-on-exhaustion
   with structured audit attribution.

## Goals

- Wire `settings.modelPools`, live `ModelRouteHealthTracker` snapshots, and
  confirmed maintenance preferences into both Inbox maintenance execution paths:
  - Action executor dispatch (`executor.ts` + `runtime-adapter.ts`) on reused
    developer sessions.
  - Autonomous case execution (`case-execution.ts` + `session-lifecycle.ts` +
    `restricted-runtime.ts` / `restricted-thread.ts` / `restricted-turn.ts`).
- Apply per-turn `modelServiceId` + `reasoningEffort` overrides transiently so
  reused developer sessions never lose their manual model, manual effort,
  transcript `session_model` record, or user/workspace `settings.json` defaults.
- Perform deterministic same-pool fallback on pre-delivery `quota`,
  `rate-limit`, `service-unavailable`, and `context-incompatible` failures when
  `allowFallback: true`, while stopping immediately on `config-invalid` and
  pausing cleanly when exhausted or when `allowFallback: false`.
- Never silently escalate across pools (for example, from a Flash maintenance
  pool to a high-capability pool or `pr_creation` pool).
- Record redacted, structured routing metadata (`poolId`, `modelServiceId`,
  `reasoningEffort`, `fallbackReason`, `pauseReason`, `skipped`) in execution
  audit entries and case intent records.
- Preserve 100% backward compatibility when `settings.modelPools` is omitted or
  has no matching pool for the task category.

## Non-Goals

- Changing the Web Shell pool editor UI.
- Adding cross-pool fallback or automatic escalation from `flash` to `high`.
- Retrying turns that have already produced model output or tool calls
  (strict duplicate-dispatch prevention).
- Modifying learning/optimizer/observation modules.

## Proposed Design

### 1. Trusted Per-Turn Model+Effort Override Channel

To avoid mutating a reused developer session's manual model or reasoning effort
(in memory, in transcript `session_model` records, or in `settings.json`), we
introduce a trusted per-turn override channel:

- **ACP protocol (`packages/acp-protocol`)**:
  - Add `DAEMON_TURN_MODEL_OVERRIDE_META_KEY = 'qwen.daemon.turnModelOverride'`
    carrying `{ modelServiceId: string; reasoningEffort?: ReasoningEffort }`.
  - Extend `RestrictedTurnParams` with optional `modelOverride`, optional
    `modelRoute` (the authorized provider route forwarded over private worker
    IPC), and `RestrictedTurnResult` with optional redacted `failureCode`
    (`'config_invalid' | 'quota' | 'rate_limit' | 'service_unavailable' | 'context_incompatible'`)
    and `sideEffectFree?: boolean`.
- **ACP bridge & prompt admission (`packages/acp-bridge`, `packages/serve`)**:
  - Strip any caller-supplied `DAEMON_TURN_MODEL_OVERRIDE_META_KEY` from
    untrusted HTTP/ACP `_meta` payloads, re-injecting it only from trusted
    daemon `SendPromptContext.turnModelOverride`.
- **ACP child (`packages/cli/src/acp-integration`)**:
  - Add `session/turn-model-override.ts` (`parseTurnModelOverride`,
    `withSessionTurnModelOverride`).
  - Only trusted parents (`privateParentState === 'trusted'` or
    `runRestrictedTurn`) may supply a per-turn override.
  - Before the turn starts: snapshot the session's active model route and
    in-memory reasoning config; switch `config` in memory without calling
    `recordDaemonSessionModel`, `settings.setValue`, or `notifyDaemon`; validate
    and apply `reasoningEffort` (or reset to the target model's default
    reasoning when omitted so a developer's high effort never leaks to a Flash
    member).
  - If the target model is invalid/unregistered/policy-blocked, throw
    `RequestError.invalidParams({ errorKind: 'model_config_invalid' })`.
  - If the target model does not support the requested `reasoningEffort`,
    restore immediately and throw
    `RequestError.invalidParams({ errorKind: 'model_context_incompatible' })`
    rather than silently ignoring effort.
  - Always restore the developer's exact prior model and reasoning state in
    `finally`, leaving transcript `session_model` records and settings
    untouched. Only restore the prior model's reasoning state once the prior
    model is active again (never write prior reasoning onto a still-active
    override model if `switchModel` fails), and surface any restore failure as a
    non-retriable `TurnModelOverrideRestoreError` carrying the session ID.
  - An overridden turn receives HTTP retry events even for the first backoff
    below two seconds. Ordinary turns keep the existing notification threshold.
    While a per-turn override is active, `createTurnModelFailFastGuard` aborts
    persistent backoff immediately on the first pre-output `LlmEventType.Retry`
    carrying a retriable/config failure (`quota`, `rate_limit`,
    `service_unavailable`, `config_invalid`, `context_incompatible`) without
    aborting the parent session signal, and preserves `{ errorKind }` on HTTP
    429 `RequestError`s so quota exhaustion is never flattened into a generic
    rate limit.

### 2. Model Pool Runtime, Health Mapping, and Failure Classification

Add `packages/serve/src/inbox/model-pool-runtime.ts`:

- **Health mapping (`buildInboxModelPoolModelStates`)**:
  - Maps `ModelRouteHealthTracker.snapshot()` entries by each authorized
    route's `registryRouteKey` into `modelStates` keyed strictly by full
    authorized `modelServiceId` (excluding `inbox-http:` routes, never bare
    model names or model+effort pairs), per M5.
  - Inspects the top-level `lastError` on `unhealthy` routes (never a stale
    local-bucket error when the provider result is authoritative) so hard
    auth/permission/not-found failures (`401`/`403`/`404`,
    `authentication_failed`, `permission_denied`, `not_found`) map to
    `config-invalid` (stopping fallback immediately), billing/quota faults
    (`402`, `quota_exceeded`, `payment_required`) map to `quota`, and
    `429`/`rate_limited` map to `rate-limit`.
  - Merges per-attempt runtime failures (`quota`, `rate-limit`,
    `service-unavailable`, `config-invalid`, `context-incompatible`) and
    per-service `incompatibleReasoningEfforts` so a service-level quota or rate
    limit skips all effort pairs for that service while an effort-only
    incompatibility can step to another compatible effort on the same service.
- **Target pool selection (`selectAuthorizedInboxModelPool`)**:
  - No `modelPools` or no pool matching `taskCategory` -> `{ mode: 'legacy' }`
    (100% existing behavior; never falls into another purpose such as
    `pr_creation`).
  - Checks confirmed maintenance preferences (distinguishing none, matched tier,
    and conflicting preferences). Conflicting preferences fail closed with
    `pause(config-invalid)`.
  - Confirmed `flash`/`low_cost` requires a unique `costTier: 'flash'`
    maintenance pool; if missing, fails closed (`pause(config-invalid)`) and
    never escalates to `high`.
  - Without a preference for `maintenance`, prefers a unique `costTier: 'flash'`
    pool (locking only that pool even if a `high` maintenance pool also
    exists); falls back to a unique `costTier: 'high'` maintenance pool only if
    no `flash` maintenance pool is configured. Ambiguous multiple pools in the
    selected tier fail closed (`pause(config-invalid)`).
  - Selection-time pauses carry a bounded `pauseCause` audit slug
    (`conflicting-preferences`, `missing-preferred-tier-pool`,
    `multiple-preferred-tier-pools`, `multiple-flash-pools`,
    `multiple-high-pools`, `multiple-purpose-pools`) so operators can
    distinguish misconfigurations in `modelRouting`.
  - Once selected, only `[selectedPool]` is ever passed to
    `resolveInboxModelPoolCandidate`, structurally preventing cross-pool
    escalation.
- **Failure classification (`classifyInboxModelPoolFailure`)**:
  - Aborts, queue-full, busy-session, and lifecycle closures return `undefined`
    (never retried).
  - Structured signals outrank provider prose: `402`, `insufficient_quota`,
    `quota_exceeded`, `billing_hard_limit_reached`, and
    `Throttling.AllocationQuota` classify as `'quota'`; quota prose (for
    example `insufficient quota` or `quota exceeded`, but not the guidance
    phrase `quota limitations`) still precedes generic `429` / rate-limit
    classification.
  - Invalid/unauthorized/unregistered model or auth failures (`401`, non-quota
    `403`, `404` model/route not found, `model_config_invalid`, `model_not_found`,
    `invalid_api_key`, `incorrect api key`, `forbidden`, `permission denied`,
    including errors serialized by ACP behind `data.details` or a leading HTTP
    status code) are classified as `'config-invalid'` and terminate immediately
    without fallback.
  - Unsupported effort or context-limit errors map to `'context-incompatible'`.
  - Generic `429` / throttling maps to `'rate-limit'`; `500`/`502`/`503`/`504`/
    `529` / network unreachable maps to `'service-unavailable'`.
- **Same-pool execution loop (`executeWithInboxModelPool`)**:
  - Re-reads current authorized model IDs and health snapshot on every attempt
    so revoked members are skipped immediately.
  - Each pool has an optional `allowFallback` boolean that defaults to true. Both manual dispatch and autonomous case execution recheck the locked pool snapshot against live settings before admission; any pool change or member disable pauses with `config-invalid`.
  - Retries only when `sideEffectFree === true`, `pool.allowFallback !== false`,
    and `reason` is not `'config-invalid'`.
  - Stops immediately without retry whenever output/tool execution has begun
    (`sideEffectFree === false`) to prevent duplicate dispatch. A cancelled
    terminal (`stopReason: 'cancelled'`) is non-retriable, is not treated as
    delivery, and does not record the member as `selected`.
  - Skipped-member audit arrays are capped at the newest 16 entries so the
    decisive failure that triggered a pause is retained.

### 3. Execution Wiring and Redacted Audit Attribution

- **Executor & Runtime Adapter (`executor.ts`, `runtime-adapter.ts`)**:
  - Wire `modelRouteHealthTracker`, `readInboxAgentSettings`,
    `readConfirmedPreferences`, and `listModelRoutes` into
    `createInboxRuntimeExecutorDeps`.
  - Match preferences against the actual PR signals observed for the planned event versions, including merged events. All attempts use the same operation key. Its receipt retains the successful member's routing for replays.
  - During `dispatchPlaybookWithModelPool`, subscribe to the session's live
    bridge event stream for the admitted `promptId`:
    - First non-empty `agent_message_chunk`, `agent_thought_chunk`, `tool_call`,
      `tool_call_update`, or non-cancelled `turn_complete` marks
      `delivered = true` and resolves immediately without waiting for long tool
      execution. Synthetic carrier frames — `_meta.executionLifecycle`,
      discrete-message metadata (`qwenDiscreteMessage`/`discreteMessage`) such
      as compression diagnostics, and `source` values starting with
      `background_` — are ignored even when they carry display text, and a
      cancelled `turn_complete` is never delivery, so pre-LLM carriers never
      mask a 429/quota failure or cancellation.
    - Rejection before any output/tool call (`delivered === false`) drains up
      to `endEventId` to prove zero side effects, releases the shared
      idempotency key (`releaseIdempotencyKey`) so post-exhaustion retries do
      not hit phantom deduplication, and feeds the same-pool fallback loop
      (allowing the internal `hasTurnError` produced by the failed attempt on
      `attemptIndex > 0` while still blocking pre-existing errors on
      `attemptIndex === 0`).
    - If 15 seconds elapse while still in flight with neither
      output nor error, treat as in-flight/delivered (never duplicate-dispatch).
  - Record redacted `modelRouting` (`outcome`, `poolId`, `modelServiceId`,
    `reasoningEffort`, `fallbackReason`, `pauseReason`, `pauseCause`, `skipped`)
    on `InboxAuditEntry` and `InboxExecutionResult`. A legacy attempt that runs
    without a pool clears any stale `modelRouting` left by an earlier pooled
    attempt.
- **Autonomous Case Execution (`case-execution.ts`, `case-store.ts`,
  `session-lifecycle.ts`, `restricted-runtime.ts`, `restricted-thread.ts`,
  `restricted-turn.ts`, `daemon-agent.ts`)**:
  - When `settings.modelPools` has an authorized maintenance pool, resolve the
    pool before reserving/admitting maintenance actions (`dispatch_playbook`,
    `resume_session`, `create_session`).
  - If pool selection or candidate resolution pauses (conflict, `config-invalid`,
    `allowFallback: false`, or pool exhausted), transition the case to
    `awaiting_user` via `store.hold` with a redacted `model_pool_paused:*`
    reason and persist the redacted `modelRouting` record.
  - Pass `modelOverride` through restricted turn execution; on a confirmed
    `sideEffectFree` retriable turn error, fail over inside the same pool
    before settling the case, and hold when exhausted or on `config-invalid`.
  - A private worker receives the exact authorized OpenAI-compatible provider route over private IPC for one turn. The daemon verifies its registry key, credentials and explicit context window using the restricted settings. Opening a thread does not run inference. Before opening a turn, the daemon also fails closed with `context_incompatible` when the selected provider's configured reasoning capability (`capabilities.reasoning.efforts` or a disabled `generationConfig.reasoning` without declared capabilities) does not support the requested effort. The worker applies the selected effort in a turn-local generator, attempts each request once and stops fallback on the first response, before any tool or transcript write.
  - Before each attempt, check membership and authorization against the same
    settings snapshot. A settings read failure pauses the case with
    `model_pool_paused:settings-unreadable` and sets the persisted routing's
    `pauseReason` to `settings-unreadable`; a preference-read failure or an
    unavailable learning preference source pauses with
    `model_pool_paused:preferences-unreadable` and routing `pauseReason:
'preferences-unreadable'`. Only the error type is logged.
  - For an overridden turn the worker sends provider health events over private
    IPC. The daemon accepts samples only for the active session, model, protocol
    and registry route key.
  - A confirmed failure or cancellation before the first response gets a ledger
    marker `inbox_not_delivered` without a turn ID. Cold restore excludes those
    entries from transcript matching. An unclassified error or cancellation
    retains its durable claim to prevent replay. Restore accepts the claim only
    when its prompt ID and terminal state match the marker.
  - Record redacted `modelRouting` on case intents and expose the same optional shape on SDK audit entries, case lists, details and decisions.

## Constraints & Security

- Zero secrets, API keys, endpoints, headers, or prompt contents in any
  `modelRouting` audit field or case note.
- External HTTP/ACP callers cannot forge `DAEMON_TURN_MODEL_OVERRIDE_META_KEY`;
  stripped at both prompt admission and bridge, and accepted only from trusted
  parents in `acpAgent`.
- `inbox-http:` routes remain strictly excluded from model pool routing.
- `validateToolCeiling` single-meta-key invariant remains preserved by carrying
  restricted-turn `modelOverride` on `RestrictedTurnParams` / capture rather
  than on `PromptRequest._meta`.

## Verification Plan & Acceptance Criteria

1. Unit tests in dedicated sibling files (`<1000` lines each):
   - `packages/acp-protocol/src/child/meta-keys.test.ts`
   - `packages/acp-bridge/src/session/turn-model-override.test.ts`
   - `packages/cli/src/acp-integration/session/turn-model-override.test.ts`
   - `packages/serve/src/inbox/model-pool-execution.test.ts`
   - `packages/serve/src/inbox/model-pool-execution.regressions.test.ts`
   - `packages/serve/src/inbox/restricted-runtime.model-override.test.ts`
   - `packages/serve/src/inbox/case-execution.model-pool.test.ts`
2. Full `npm run build && npm run typecheck`, Prettier, Oxlint, ESLint,
   `node scripts/ts-file-size-ratchet.mjs --base "$(git merge-base HEAD origin/main)" --head HEAD`, and
   `node .github/scripts/check-test-file-size.mjs --base "$(git merge-base HEAD origin/main)" --head HEAD`
   (offline mode requires `--base`; `BASE_SHA`/`HEAD_SHA` alone still require
   `GITHUB_TOKEN`).
3. Local real-environment verification using an isolated temporary directory
   with `HOME`, `QWEN_HOME`, and `QWEN_RUNTIME_DIR` all set to that directory
   plus a local loopback mock OpenAI provider returning HTTP 429 /
   `insufficient_quota` for member 1 and 200 for member 2:
   - Replay a successful fallback, revoke a member between attempts, and verify duplicate-free daemon restart and explicit worker restore after fallback.
   - Verify automatic same-pool fallback from member 1 to member 2 with
     selected `reasoningEffort` transmitted and recorded in audit entries.
   - Verify the reused session's manual model and effort (and transcript
     `session_model` record) remain untouched after dispatch.
   - Verify pool exhaustion (both members returning 429/quota) pauses cleanly
     without escalating to a configured `high` pool.

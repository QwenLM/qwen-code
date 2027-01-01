# Auto Mode per-stage classifier models and configuration diagnostics

[English](auto-classifier-models.md) | [简体中文](auto-classifier-models.zh-CN.md)

## Problem and current state

Today, both Stage 1 (fast `shouldBlock`-only gate) and Stage 2 (full `{ thinking, shouldBlock, reason }` review) of the Auto Mode classifier always inherit the session's shared side-query model (`config.getFastModel() ?? config.getModel()`). Operators cannot pair an ultra-fast, inexpensive Stage 1 model with a stronger Stage 2 review model, nor isolate classifier traffic to a dedicated provider or local endpoint independently from the general `fastModel` used for titles, summaries, and suggestions.

In addition, Auto Mode configuration spans `permissions.autoMode` (`classifier`, `hints`, `environment`, `classifyAllShell`, `mcp`), `fastModel`, the main session model, and `modelProviders`. Misconfigurations — such as blank or malformed model overrides, unregistered cross-provider selectors, timeouts below the 1000 ms runtime floor or set excessively high, Stage 1 resolving to the main session model (disabling timeout main-model fallback), or conflicting `classifyAllShell` / `hints` settings — currently fail silently or only surface as runtime warnings or repeated manual fallbacks. Operators also lack a structured summary showing which model, provider, `authType`, and `baseUrl` each Auto Mode stage will send projected tool calls to.

## Goals

- Allow optional per-stage model overrides under `permissions.autoMode.classifier`: `stage1Model` and `stage2Model`.
- Preserve 100% of existing behavior when neither field is configured (`fastModel ?? mainModel`, with `runSideQuery` receiving no explicit `model` override).
- Route Stage 1 with `stage1Model ?? fastModel ?? mainModel` and Stage 2 with `stage2Model ?? fastModel ?? mainModel`.
- Trigger Stage 1 timeout fallback to the main session model only when the resolved Stage 1 route differs from the main session model route.
- Ensure S1 `AutoApprovalSnapshot` (`stage.model`) and `ClassifierResult.model` reflect each stage's actual resolved model, while remaining automatically scope-isolated by S4 `Config.getClassifierHealth()`.
- Provide a pure core diagnostic function `diagnoseAutoModeConfig(config)` that reports effective per-stage models and their sources, a sanitized `provider`/`baseUrl`/`authType` data-flow summary, and actionable configuration findings.

## Scope boundaries

Included:

- `AutoModeSettings['classifier']` typing in `packages/core/src/config/approval-mode.ts`.
- Settings schema definitions in `packages/settings/src/config/settingsSchema.ts` and synchronized JSON schema artifact `packages/vscode-ide-companion/schemas/settings.schema.json` (plus baseline/schema test verification).
- Stage model resolution, per-stage `runSideQuery` model passing, per-stage `model` reporting in S1 snapshots and `ClassifierResult`, and timeout main-model fallback comparison in `packages/core/src/permissions/classifier.ts`.
- Pure core diagnostics module `packages/core/src/permissions/classifier-diagnostics.ts` and unit tests `packages/core/src/permissions/classifier-diagnostics.test.ts`.
- User documentation in `docs/users/features/auto-mode.md` and this bilingual design document.

Excluded:

- Any UI changes (CLI slash commands, Ink/OpenTUI cards, Web Shell views, or i18n strings).
- Any changes to classifier transcript construction (`classifier-transcript.ts`), system prompt wording, or permission fast-path/shell rules.
- Network probes, live health checks, or credential validation against remote endpoints inside `diagnoseAutoModeConfig`.
- Changes to S4 `Config.getClassifierHealth()` implementation (it already hashes `this.getAutoModeSettings().classifier` into its scope key).

## Proposed solution

### Configuration schema

Add two optional string settings under `permissions.autoMode.classifier`:

```json
{
  "permissions": {
    "autoMode": {
      "classifier": {
        "stage1Model": "qwen-turbo",
        "stage2Model": "openai:gpt-4o-mini",
        "timeouts": {
          "stage1Ms": 10000,
          "stage2Ms": 30000
        },
        "thinking": {
          "stage2Enabled": false
        }
      }
    }
  }
}
```

Both fields default to `undefined`, require restart (`requiresRestart: true`, matching sibling classifier settings), and accept either a bare model ID (e.g. `"qwen-flash"`), an `authType:modelId` selector (e.g. `"anthropic:claude-haiku-4-5"`), or the standard model keywords `"fast"` and `"inherit"`.

### Per-stage model resolution and fallback contract

The classifier and diagnostics share stage selection in `packages/core/src/permissions/classifier.ts`. The client reports the actual route once it has selected a generator.

| Configured stage setting                                                         | Runtime resolution                             | `options.model` passed to `runSideQuery`    |
| -------------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------- |
| Omitted (`undefined`)                                                            | `fastModel ?? mainModel`                       | `undefined` (existing `sideQuery` default)  |
| Blank / non-string                                                               | Warn and fall back to `fastModel ?? mainModel` | `undefined`                                 |
| Malformed selector (e.g. `"openai:"`, control chars, >256 chars, prototype keys) | Warn and fall back to `fastModel ?? mainModel` | `undefined`                                 |
| `"inherit"`                                                                      | Main session model                             | Main session model (bypasses `fastModel`)   |
| `"fast"`                                                                         | `fastModel ?? mainModel`                       | `fastModel` when set, otherwise `undefined` |
| Valid model ID / `authType:modelId` (with optional `\0baseUrl` pin)              | That selector                                  | Full trimmed selector                       |

Stage 1 timeout fallback to the main session model runs only when:

1. `stage1Deadline.aborted` is true (user cancellation and non-deadline errors still never fall back), and
2. `mainModel` is present, and
3. Stage 1 used a different route. If a foreign model or endpoint cannot be initialized and the client has already switched to the session model, the timeout leads directly to manual approval.

### S1 snapshot and S4 health alignment

- `AutoApprovalReview.begin` receives the resolved model for the stage being entered (`fast` → Stage 1 model, `thinking` → Stage 2 model, `main` → `mainModel`), with any internal `\0<baseUrl>` pin stripped for display safety.
- `BaseLlmClient.generateJson` reports the request model and whether it uses the session route before sending. Both `ClassifierResult.model` and `stage.model` retain the last reported model on timeout or failed response validation. Before resolution they use the selected model without its endpoint pin.
- `Config.getClassifierHealth()` already includes `this.getAutoModeSettings().classifier` in its JSON scope key; changing `stage1Model` or `stage2Model` automatically resets circuit-breaker state without modifying `config.ts`.

### Pure core configuration diagnostics (`diagnoseAutoModeConfig`)

`diagnoseAutoModeConfig(config: Config): AutoModeConfigDiagnostics` is synchronous, pure, and performs zero I/O or mutations. It returns:

1. **`stages`**:
   - `stage1` and `stage2`: `ClassifierModelRouteSummary` with `configuredModel`, `effectiveModel`, `modelId`, `source` (`'stage1Model' | 'stage2Model' | 'fastModel' | 'mainModel' | 'unknown'`), `authType`, `provider`, sanitized `baseUrl`, `usesMainRoute`, and `registered`.
   - `mainFallback`: `enabled`, optional `disabledReason` (`'same_as_stage1' | 'falls_back_to_main' | 'no_main_model'`), `route`, and effective `timeoutMs` (reusing Stage 2 timeout); it uses the same actual-route predicate as the Stage 1 timeout branch, so unregistered/foreign selectors that already fall back to the main model also disable a duplicate main review.
2. **`timeouts`**: effective `stage1Ms` / `stage2Ms` and whether each came from `'configured'` or `'default'`.
3. **`stage2ThinkingEnabled`**: effective boolean flag.
4. **`dataFlow`**:
   - `endpoints`: deduplicated by `(authType, baseUrl)` list of `{ stages, authType, provider, baseUrl, models }` destinations reachable by classifier stages (including `mainFallback` only when enabled); `provider` is a display label, not part of endpoint identity.
   - `usesDistinctClassifierEndpoint`: `true` when Stage 1 or Stage 2 resolves to a different `(authType, baseUrl)` than the main session.
   - `forwardsMcpArguments` and `classifyAllShell`: effective privacy/scope flags.
5. **`findings`**: actionable items (`code`, `severity`, `path`, `message`, `suggestion`) covering:
   - `blank_model_override` (`warning`): blank/whitespace or non-string `stage1Model`/`stage2Model`.
   - `invalid_model_override` (`error`): malformed selector (control characters, >256 chars, missing model ID after `authType:`, prototype keys).
   - `incompatible_model_override` (`error`): resolved model is `voiceOnly`, `imageOnly`, `videoOnly`, or `realtimeOnly` (mirroring the runtime content-generator blocklist; `visionOnly` chat-capable VL models remain allowed).
   - `unregistered_model_override` (`warning`): explicit override (distinct from `mainModel` or targeting another `authType`) not found in a non-empty configured model registry.
   - `timeout_below_floor` (`warning`): configured timeout `< 1000` ms or non-finite (falls back to default at runtime).
   - `timeout_too_high` (`warning`): `stage1Ms > 60000` ms or `stage2Ms > 120000` ms.
   - `stage2_timeout_shorter_than_stage1` (`warning`): effective `stage2Ms < stage1Ms`.
   - `stage2_thinking_enabled_tight_timeout` (`warning`): `thinking.stage2Enabled === true` with effective `stage2Ms < 15000` ms.
   - `stage1_same_as_main_no_fallback` (`warning`): Stage 1 resolves to the main session model route, leaving no distinct main-model timeout fallback.
   - `classify_all_shell_allow_conflict` (`warning` when shell `permissions.allow` rules are present, `info` for broad `hints.allow` phrasing alone): `classifyAllShell: true` combined with shell rules or broad read-only/all-shell `hints.allow` entries; broad-hint matches are advisory because free-text polarity is intentionally not inferred.
   - `conflicting_hints` (`warning`): normalized duplicate entries appearing in both `hints.allow` and `hints.hardDeny` / `hints.softDeny` / `hints.deny`.
   - `deprecated_deny_hints` (`info`): non-empty legacy `hints.deny`.
   - `hint_length_exceeded` (`warning`): hint or environment entries exceeding `MAX_USER_HINT_LENGTH` (200 chars).
   - `hint_count_exceeded` (`warning`): `hints.allow`, `hints.hardDeny`, merged `hints.softDeny + hints.deny`, or `environment` exceeding `MAX_USER_HINTS_PER_SECTION` (50 entries).
   - `mcp_arguments_not_forwarded` (`info`): `mcp.forwardArguments === false`.
   - `cross_provider_data_flow` (`info`): classifier routes to a different `(authType, baseUrl)` endpoint than the main session.

### Privacy and redaction constraints

- `baseUrl` redaction is fail-closed: parseable HTTP(S)/host URLs return `origin` plus an allowlisted version-like path (`/v1`, `/api/v1`, optional alpha/beta suffix), and drop any other path while preserving the origin (so first-party presets such as `/compatible-mode/v1` stay named as distinct origins); a pathname containing `@` fails closed to `undefined`. Parser-rejected URLs are omitted; opaque URLs keep only a numeric `host:port` plus an allowlisted safe path (dropping other path segments, so `localhost:8000/v1` and `localhost:9000/v1` stay distinct) and are omitted on query/hash or `@`. Model-half text is kept when it matches the strict selector character grammar, including dotted-prefix model IDs such as `qwen2.5-coder/32b`; host-shaped first segments (`localhost`, IPv4, alphabetic-TLD hostnames, all-numeric dotted hosts, or non-authType `host:port`) route through the baseUrl redactor, so endpoint-like `host/path` values fail closed while `provider/model-name` and `meta-llama/Llama-3` survive. URL-like model text also routes through the same redaction and otherwise fails closed to empty. Endpoint identity is tracked internally from a normalized unredacted URL (scheme/host/port/path, credentials/query/hash stripped) while the public `baseUrl` remains sanitized for display, so same-host endpoints with different paths stay distinct; `endpointMatchesMain` compares these identities and treats either undefined identity as unknown rather than equal. Transparency-notice labels identify each endpoint by every stage that uses it (`(stage1)`, `(stage2)`, or `(stage1, stage2)`) rather than by any path fingerprint, grouped by `(endpointIdentity, authType, provider)` while accumulating every stage sharing that triple, so labels never attribute one provider/authType to stages that use another and no offline path oracle is published; undefined identities group per stage in the summary rather than collapsing into one endpoint. Finding messages interpolate redacted model/timeout labels with a non-empty `unknown` fallback.
- Diagnostics never read or emit API keys, environment variable values, conversation transcripts, or raw user hint text (findings report paths, counts, and bounded rule categories only).

## Design decisions and rationale

- **Single shared resolver in `classifier.ts`**: Keeping stage model parsing/normalization in one place prevents drift between runtime classification and `diagnoseAutoModeConfig`. Main-route identity delegates to `BaseLlmClient`'s `isMainRouteSelector` after normalizing trailing slashes on an endpoint pin at the classifier seam, so the classifier, timeout fallback, and diagnostics agree on endpoint identity while `isMainRouteSelector` keeps its literal comparison. `classifierStageFallsBackToMainModel` additionally treats unregistered foreign-auth and off-main-pin selectors as the main-model fallback the runtime actually performs, and both the Stage 1 timeout branch and `mainFallback` diagnostics use that same predicate.
- **Omit `options.model` when no explicit override applies**: Preserves exact compatibility with `runSideQuery`'s existing default path and avoids breaking existing mocks or call-site expectations.
- **Warn-and-fallback for blank or syntactically invalid overrides**: Mirrors `resolveTimeoutMs`'s existing fail-safe pattern in `classifier.ts` so a typo in `settings.json` degrades cleanly instead of breaking every Auto Mode tool call, while `diagnoseAutoModeConfig` surfaces the problem clearly.
- **Do not reject unregistered bare model IDs at runtime**: Users on custom OpenAI-compatible endpoints without `modelProviders` entries rely on `BaseLlmClient`'s pass-through to the active generator. Diagnostics still warn when a non-empty registry lacks the configured ID.
- **Keep `diagnoseAutoModeConfig` pure and UI-free**: Allows future CLI/Web Shell/daemon surfaces to render diagnostics consistently without coupling core permission logic to presentation layers.

## Files affected

- `packages/core/src/config/approval-mode.ts` — add optional `stage1Model` and `stage2Model` to `AutoModeSettings['classifier']`.
- `packages/settings/src/config/settingsSchema.ts` — add schema definitions for `permissions.autoMode.classifier.stage1Model` and `stage2Model`.
- `packages/vscode-ide-companion/schemas/settings.schema.json` — regenerated via `npm run generate:settings-schema`.
- `packages/cli/src/config/settingsSchema.test.ts` — verify schema definitions for the new classifier model keys.
- `packages/core/src/permissions/classifier.ts` — per-stage model resolution, `runSideQuery` override forwarding, per-stage `model` tracking for S1 snapshots and results, and resolved-route main fallback check.
- `packages/core/src/permissions/classifier.test.ts` — focused unit tests for `stage1Model` / `stage2Model`, S1 snapshot `stage.model`, and main-model timeout fallback behavior.
- `packages/core/src/permissions/classifier-diagnostics.ts` — pure `diagnoseAutoModeConfig(config)` implementation and exported diagnostic types/thresholds.
- `packages/core/src/permissions/classifier-diagnostics.test.ts` — comprehensive unit tests covering route resolution, provider/baseUrl sanitization, all diagnostic findings, and S4 `Config.getClassifierHealth()` scope isolation.
- `docs/users/features/auto-mode.md` — document per-stage classifier model configuration, fallback semantics, and data-flow routing.
- `docs/design/auto-classifier-models.md` and `docs/design/auto-classifier-models.zh-CN.md` — bilingual design documentation.

## Constraints and risks

- **Unregistered foreign selectors**. Diagnostics retain `unregistered_model_override` for the requested selector, report the session model as the effective route, and disable redundant main-model review when this happens in Stage 1.
- **Registry ambiguity**. Resolve the protocol first, including for a bare model ID. An endpoint pin selects among entries for that protocol using the precedence of `ModelRegistry.getModel`. To use a different protocol for the same ID, qualify the selector as `authType:modelId`.
- **No live connectivity check**: Because `diagnoseAutoModeConfig` is pure and offline, it cannot detect remote API outages, expired keys, or server-side model deprecation.

## Validation plan

- Run `npm run generate:settings-schema` and verify `.github/scripts/check-settings-schema.sh` stays clean.
- Run `npm run build` and `npm run typecheck`.
- Run focused unit tests in `packages/core`, `packages/settings`, and `packages/cli` covering `settingsSchema.test.ts`, `settings-baseline.test.ts`, `classifier.test.ts`, `classifier-main-model-fallback.test.ts`, `classifier-health.test.ts`, `classifier-diagnostics.test.ts`, `autoMode.test.ts`, and `config.test.ts`.
- Run Prettier, Oxlint, and ESLint on all touched files.
- Complete two consecutive clean self-audit passes over the full diff.

## Acceptance criteria

- `permissions.autoMode.classifier.stage1Model` and `stage2Model` exist in `AutoModeSettings`, `settingsSchema.ts`, and `settings.schema.json`, defaulting to `undefined`.
- With neither key configured, `classifyAction` keeps 100% existing behavior (`options.model === undefined`, `fastModel ?? mainModel`).
- Stage 1 uses `stage1Model ?? fastModel ?? mainModel`; Stage 2 uses `stage2Model ?? fastModel ?? mainModel`.
- Stage 1 timeout triggers main-model review if and only if the resolved Stage 1 route differs from the main session model route.
- S1 `AutoApprovalSnapshot.stages[].model` and `ClassifierResult.model` match each stage's actual resolved model; changing `stage1Model` or `stage2Model` isolates `Config.getClassifierHealth()`.
- `diagnoseAutoModeConfig(config)` accurately reports per-stage models/sources, sanitized provider/baseUrl/authType data flow, and actionable findings for all covered misconfigurations without leaking secrets or mutating config.
- Build, typecheck, schema freshness check, lint/format, and all targeted test suites pass.

## Open questions

None for this slice. Exposing `diagnoseAutoModeConfig` in CLI commands, `/approval-mode`, or Web Shell settings panels belongs to a subsequent UI slice.

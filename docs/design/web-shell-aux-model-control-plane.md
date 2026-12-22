# Web Shell Auxiliary Model Settings Control-Plane Migration

[English](web-shell-aux-model-control-plane.md) | [简体中文](web-shell-aux-model-control-plane.zh-CN.md)

Status: Implementing (follow-up on #21321)
Date: 2026-12-20

## Problem Statement

Web Shell used to persist `fastModel` and `compactionModel` changes by sending `/model --fast ...` or `/model --compaction ...` as a chat turn through `sendPrompt` whenever a primary-workspace session was active. This coupled workspace and user configuration changes to conversation data-plane turns and caused five defects:

1. Changes were blocked whenever the active session was streaming, had an in-flight prompt, or was gated by an active Goal.
2. Selecting a model from Settings forced `closePanel()`, disrupted multi-field edits, and injected slash-command turns into the chat transcript (or spawned an empty throwaway session when no session existed yet).
3. `modelCommand.ts` updated only the single session's in-memory `Config` instance (`config.setFastModel` / `config.setCompactionModel`). Other live sessions in the same workspace, sibling workspaces under `--global` (`user`) scope, and other connected browser clients (via `settings_changed` SSE) stayed stale.
4. `fastModel` and `compactionModel` diverged from sibling auxiliary model settings (`imageModel`, `visionModel`, `voiceModel`, `advisorModel`), which already used REST control-plane endpoints.
5. Even on the REST path, two gaps existed:
   - `visionModel` declares `requiresRestart: false`, yet neither `workspace-settings.ts` nor `acpAgent.ts` / `Session.ts` synced `config.setVisionModel` on live reload.
   - `prepareSettingWrite` for `fastModel` and `compactionModel` did not persist companion `modelProviders['qwen-subscription']` snapshots or validate subscription scene eligibility / `fastOnly` constraints.

## Current State After #21321

PR #21321 (`feat(web-shell,serve,sdk): overhaul Model settings ...`) landed on `main` on 2026-12-20. It already covers:

- Settings-panel initiated `fastModel` / `compactionModel` selections persist through REST (`invokedFromSettings` branch in `handleAuxCommandModelSelect`).
- `workspace-settings.ts` has a generalized `syncAuxModel(scope, key, routeLabel)` helper and `LIVE_RELOAD_AUX_MODEL_KEYS` (currently `imageModel`, `fastModel`, `compactionModel` — excluding `visionModel`).
- `acpAgent.ts` (three reload sites) and `Session.reloadModelProvidersFromDisk()` call `config.setFastModel(...)` and `config.setCompactionModel(...)`.

This PR keeps all of #21321's behavior and adds the remaining gaps:

- `packages/web-shell/client/App.tsx`: `handleAuxCommandModelSelect` still falls back to `sendPrompt('/model --fast ...')` / `sendPrompt('/model --compaction ...')` for composer-launched selections and non-Settings paths (`invokedFromSettings` false), and parameterized composer commands `/model --fast <arg>` / `/model --compaction <arg>` still submit through `sendPrompt`.
- `LIVE_RELOAD_AUX_MODEL_KEYS` omits `visionModel`, `acpAgent.ts` / `Session.ts` never call `config.setVisionModel(...)`, and `POST /workspaces/:workspace/settings/vision-bridge` persists `visionModel` without triggering `reloadModelProviders`.
- `prepareSettingWrite` for `fastModel` / `compactionModel` still uses the legacy ACP-route-only resolver with no `fastOnly` allow for `fastModel`, no `fastOnly` rejection for `compactionModel`, no `qwen-subscription` scene validation, and no companion `modelProviders['qwen-subscription']` snapshot write.

## Goals

1. Persist all Web Shell `fastModel` and `compactionModel` changes—from both the Settings panel and composer `/model --fast` / `/model --compaction` commands—through daemon REST settings endpoints, with zero `sendPrompt` turns.
2. Live-sync all non-restart auxiliary models (`imageModel`, `fastModel`, `compactionModel`, `visionModel`) to running ACP runtimes and sessions after persistence, across primary, user-scope sibling, and workspace-qualified runtimes (including `POST /workspaces/:workspace/settings/vision-bridge`).
3. Preserve workspace isolation: workspace-scoped writes from a non-primary active session route fail-closed to `/workspaces/:workspace/settings` and never fall back to the primary runtime.
4. Align REST `fastModel` / `compactionModel` resolution with `modelCommand.ts`: support `fastOnly` models for `fastModel`, reject `fastOnly` and non-chat models for `fastModel` / `compactionModel`, enforce `qwen-subscription` scene eligibility when scene metadata is present, and atomically snapshot `modelProviders['qwen-subscription']` alongside the setting write when selecting a subscription model.

## Scope Boundaries

In scope:

- Daemon settings routes (`POST`/`DELETE /workspace/settings`, `POST`/`DELETE /workspaces/:workspace/settings`, `POST /workspaces/:workspace/settings/vision-bridge`) and the aux-model write preparation helper.
- ACP agent and session reload paths (`acpAgent.ts`, `Session.ts`).
- Web Shell settings and composer `/model --fast` / `/model --compaction` handling (`App.tsx`, `model-setting-target.ts`, `use-voice-model-setting-reset.ts`, `voice-workspace-target.ts`).

Out of scope (follow-up work):

- Migrating `general.outputLanguage` off `sendPrompt('/language output ...')`, which writes `output-language.md` and refreshes system instructions across runtimes.
- Hot-reloading `advisorModel` (which declares `requiresRestart: true` and alters tool registration).
- Adding `modelProviders` config editing beyond the existing REST routes.

## Design

### 1. Auxiliary Model Write Preparation (`packages/cli/src/serve/aux-model-setting-write.ts`)

New focused serve module exporting `LIVE_RELOAD_AUX_MODEL_KEYS` (`imageModel`, `videoModel`, `fastModel`, `compactionModel`, `visionModel`) and `resolveAuxModelSettingWrites`:

- Resolve ACP route/picker selectors (`qwen-route:v1:...` or `<id>(<authType>)`) against `ModelsConfig` (which hydrates cached subscription models and scenes on construction).
- Resolve plain selectors (bare `<id>` or colon `<authType>:<id>`, with an optional `\0<baseUrl>` pin) uniquely against configured models and validate capability/scene eligibility; reject unknown, ambiguous, or ineligible values instead of passing them through. Bare subscription ids canonicalize to `qwen-subscription:<id>\0<baseUrl>` with the companion factory, subscription selector values persist trimmed, and zero/multiple-candidate `qwen-subscription:<id>` selectors are rejected. Re-selecting a pinned model by bare or colon selector preserves the matching persisted `\0<baseUrl>` endpoint pin when it still names the matched endpoint (otherwise re-pins from the matched entry) and uses that endpoint to disambiguate same-id entries.
- For `fastModel`, accept `fastOnly` models while rejecting `isRuntimeModel`, `visionOnly`, `voiceOnly`, and `imageOnly` models. For `compactionModel`, also reject `fastOnly` while supporting compaction-only subscription scene models (`subscriptionChatModel: false`, `subscriptionScenes: ['compaction']`).
- For `qwen-subscription` models (whether passed as ACP picker IDs or `qwen-subscription:<id>` selectors), check scene eligibility (`fast` or `compaction`) when `subscriptionScenes` is populated, and prepare a companion write factory for `modelProviders['qwen-subscription']` via `buildSubscriptionModelProviders` (recomputed from the locked fresh settings at commit time) so restarts retain model metadata and concurrent provider updates are not clobbered.
- Return `{ persistedValue, companionWriteFactory? }`; callers keep using `publicAuxModelSelectorValue` for credential scrubbing before responding or broadcasting.

### 2. Daemon Settings Routes & Live Sync (`workspace-settings.ts`, `server.ts`)

- Use the shared `LIVE_RELOAD_AUX_MODEL_KEYS` (now including `visionModel` and `videoModel`) in both primary and workspace-qualified mutation handlers.
- Extend `WorkspaceSettingsRouteDeps` with `persistSettings` accepting `WorkspaceSettingsWrites` (array or `(fresh: LoadedSettings) => WorkspaceSettingsWrite[]`); primary route receives it from `server.ts` (`deps.persistSettings`), qualified route already receives it.
- Introduce `prepareSettingWrites` (returns `{ persistedValue, publicValue, companionWriteFactory? }`) while keeping `prepareSettingWrite` as a compatibility wrapper.
- Add `persistSettingWithCompanions`: when `companionWriteFactory` is present, pass a function-form write `(fresh) => [...companionWriteFactory(fresh), { scope, key, value }]` to `persistSettings` so the subscription provider array is recomputed under the settings lock from fresh settings and both keys commit atomically; when `persistSettings` is absent, reject companion writes with an explicit error instead of degrading to non-atomic sequential writes. Unwrap `WorkspaceSettingsPartialPersistError` for generation-closed detection.
- After persistence, trigger live reload for every key in `LIVE_RELOAD_AUX_MODEL_KEYS` on:
  - `POST` / `DELETE /workspace/settings` (fanning out `user`-scope writes across all workspace runtimes via `syncModelProvidersRuntime`; isolating `workspace`-scope writes to the primary runtime).
  - `POST` / `DELETE /workspaces/:workspace/settings` (isolated to the resolved workspace runtime).
  - `POST /workspaces/:workspace/settings/vision-bridge` (isolated to the resolved workspace runtime).
- Primary and workspace-qualified routes broadcast `settings_changed` before reload; the `vision-bridge` route runs reload and the post-sync generation check first and broadcasts only when that check passes, so a generation-closed sync returns HTTP 503 without broadcasting.
- If live reload fails or rejects (other than `WorkspaceGenerationClosedError`, which returns HTTP 503), keep the persisted write and set `requiresRestart: true` in the response.

### 3. ACP Runtime Sync (`acpAgent.ts`, `Session.ts`)

Keep #21321's `setFastModel` / `setCompactionModel` calls and add `setVisionModel` at every reload synchronization point (`reloadConfig`, `workspaceReload`, session bootstrap final reload, and `Session.reloadModelProvidersFromDisk`):

```ts
config.setFastModel?.(merged.fastModel);
config.setCompactionModel?.(merged.compactionModel);
config.setVisionModel?.(merged.visionModel);
await config.setImageModel(merged.imageModel);
```

### 4. Web Shell Control-Plane Unification

- Extend `RoutedModelWriteKey` in `use-voice-model-setting-reset.ts` and `unsetTargetedModelSetting` in `voice-workspace-target.ts` to include `'fastModel'` and `'compactionModel'`, preserving fail-closed routing for non-primary workspace sessions.
- Overlay `fastModel` and `compactionModel` from `qualifiedWorkspaceSettings` into `targetedWorkspaceSettings` when present so non-primary active sessions display and edit their own workspace overrides (and hide primary-scope entries while the overlay is resolving).
- Read `fastModel` / `compactionModel` in `readCurrentModelSettings` from `visionSource` so qualified overlays take effect.
- Upgrade `matchAuxSlashModelCommand` in `model-setting-target.ts` to parse `--fast` / `--compaction`, optional `--project` / `--global` flags in any order, conflicting scope flags, `clear` (unset), bare picker opens, and direct model selectors instead of returning `submit-prompt`.
- Remove the `sendPrompt`, `blockCommand()`, and `closePanel()` branch from `handleAuxCommandModelSelect` in `App.tsx`; add `runAuxModelSettingWrite` to share post-write handling (restart toast, reload, error reporting). Both picker selections and parameterized composer commands persist via REST, reload settings and (for `fastModel`) the model catalog, report `requiresRestart` if live sync degraded, and never create a session or inject a chat turn.
- Route composer picker writes in workspace-qualified sessions through `writeModelSetting` (which resolves the active target from `mainVoiceTarget`) and reload the targeted/qualified settings snapshot; Settings-panel secondary pickers keep routing through `modelSettingWorkspaceCwd`. Command-launched pickers reset any stale Settings workspace target and scope.
- Keep #21321's `reloadProviders` / `settingsCatalogProviders.reload` refresh for `fastModel` updates in all paths (Settings picker and composer `/model --fast`).
- Allow `/model --global --fast|--compaction` writes in standalone sessions even when project workspace features are unavailable, while workspace-scoped aux writes still fail closed with `session.workspaceActionUnavailable`.

## Design Decisions and Rationale

- **Build on #21321 instead of replacing it**: #21321 already introduced `syncAuxModel(scope, key, routeLabel)` and settings-panel REST writes. This change keeps that structure, extends `LIVE_RELOAD_AUX_MODEL_KEYS` with `visionModel`, adds `persistSettings` function-form companion writes (recomputed inside the settings lock) without breaking existing `persistSetting` callers, and removes the remaining composer `sendPrompt` branch.
- **Reuse `reloadModelProviders` for live sync**: `imageModel` already uses this RPC end-to-end across primary, sibling, and workspace-qualified runtimes. Extending the same four sync sites avoids introducing a new ACP control method and guarantees consistent lifecycle/generation-guard semantics.
- **Unify composer `/model --fast` / `/model --compaction`**: `/model --vision` and `/model --voice` in Web Shell already bypass `sendPrompt` and call REST directly. Unifying `--fast` and `--compaction` removes the split where Settings, picker "Use main model", and composer commands behaved differently.

## Constraints and Risks

- **File-size ratchets**: `App.tsx`, `acpAgent.ts`, `Session.ts`, and `server.ts` exceed 5,000 lines and have a `+30` net line cap; `workspace-settings.ts` must stay under 2,000 lines. Placing aux-model write logic in `aux-model-setting-write.ts` and slash parsing in `model-setting-target.ts` keeps all large files within budget.
- **Serve boundary**: `packages/cli/src/serve/aux-model-setting-write.ts` imports only from `@qwen-code/qwen-code-core`, `@qwen-code/settings`, `@qwen-code/serve/support`, and relative serve service types.
- **Untrusted workspaces**: Workspace-scoped writes continue to be rejected with HTTP 403 (`untrusted_workspace`) by the daemon routes; `--global` (`user`) writes remain allowed.
- **Subscription discovery**: The REST resolver validates against persisted/merged `modelProviders` (cached subscription entries) and cannot see runtime-discovered models not yet persisted; those still work through the `/model --fast` / `/model --compaction` slash command path.
- **i18n**: Reuse existing keys (`model.invalidOption`, `settings.requiresRestart`, `session.workspaceActionUnavailable`) and existing `Failed to switch <label>` error text, so no locale bundle or export-renderer budget increases.

## Validation Plan

1. Unit tests:
   - `packages/cli/src/serve/aux-model-setting-write.test.ts`: ACP route resolution, `fastOnly` allowed for `fastModel` and rejected for `compactionModel`, `visionOnly`/`voiceOnly`/`imageOnly`/`isRuntimeModel` rejection, bare and colon selector validation (eligibility, unknown, ambiguous, original colon form, endpoint-pin preservation, stale-pin refresh and pinned disambiguation), canonical subscription ids, trimmed subscription selector persistence, unmatched subscription selector rejection, scene-less subscription `subscriptionChatModel` fallback, `qwen-subscription` scene validation, and companion factory recomputation from fresh settings.
   - `packages/cli/src/serve/routes/workspace-settings.aux-model-validation.test.ts`: REST route rejection of ineligible/unknown bare ids and unmatched subscription selectors, and canonicalization plus companion snapshot commit for bare subscription ids.
   - `packages/cli/src/serve/server.aux-model-settings.test.ts`: `createServeApp` primary route wiring forwards function-form companion writes to `deps.persistSettings` for subscription `fastModel` selections.
   - `packages/cli/src/serve/routes/workspace-settings.test.ts` and `workspace-settings.unset.test.ts`: `fastModel`, `compactionModel`, `visionModel`, and `vision-bridge` live sync on set/unset across primary and qualified routes, degraded `requiresRestart: true` for failed or rejected sync, `vision-bridge` generation-closed and post-sync guard 503 responses without broadcasts, atomic subscription persistence, concurrent provider entries surviving function-form lock recomputation, refusal when `persistSettings` is unavailable, and `WorkspaceSettingsPartialPersistError` unwrapping to 503 without broadcasts.
   - `packages/cli/src/acp-integration/acp-agent-aux-model-reload.test.ts`, `acp-agent-approval-reload.test.ts`, `session-aux-model-reload.test.ts`, and `session-lifecycle.test.ts`: verify `setFastModel`, `setCompactionModel`, and `setVisionModel` are called on reload.
   - `packages/web-shell/client/settings/model-setting-target.test.ts`, `AppCompactionModel.test.tsx`, `AppVoiceAndSettings*.test.tsx`, `AppNavigationAndSkills.test.tsx`: verify zero `sendPrompt`, panel stays open, works during streaming/Goal gate, no throwaway session creation, secondary workspace isolation for composer pickers, stale Settings target clearing, qualified aux overlay/strip reads, standalone user-scope writes, invalid-option toasts, and parameterized `/model --fast` / `/model --compaction` REST execution.
2. Static & build gates: `npm run build`, `npm run typecheck`, `node scripts/check-serve-boundary.mjs`, `node scripts/ts-file-size-ratchet.mjs`, `eslint`, `oxlint --deny-warnings`, `prettier --check`.
3. Live packaged verification: start packaged `qwen serve` against isolated `HOME` and verify live settings writes (`fastModel`, `compactionModel`, `visionModel`) persist to disk, broadcast `settings_changed`, and hot-sync live ACP session config without sending a chat turn; verify composer `/model --fast` / `/model --compaction` in a real browser make zero prompt requests.

## Acceptance Criteria

- Changing `fastModel` or `compactionModel` from Settings or via `/model --fast` / `/model --compaction` in Web Shell never calls `sendPrompt`, never closes Settings, never spawns a throwaway session, and succeeds while streaming or under a Goal gate.
- Setting or unsetting `fastModel`, `compactionModel`, `visionModel`, `videoModel`, or `imageModel` via primary, workspace-qualified, or `vision-bridge` endpoints triggers live ACP reload and updates running sessions' in-memory config, returning `requiresRestart: true` if sync fails.
- Selecting a `qwen-subscription` model for `fastModel` or `compactionModel` via REST validates scene eligibility and persists its metadata snapshot into `modelProviders['qwen-subscription']`.
- All unit tests, typechecks, build checks, serve-boundary checks, file-size ratchets, lint/format checks, and live packaged daemon verification pass.

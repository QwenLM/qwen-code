# Web Shell Auxiliary Model Settings Control-Plane Migration

[English](web-shell-aux-model-control-plane.md) | [简体中文](web-shell-aux-model-control-plane.zh-CN.md)

Status: Proposed / Implementing
Date: 2026-12-20

## Problem Statement

Web Shell previously persisted `fastModel` and `compactionModel` changes by sending `/model --fast ...` or `/model --compaction ...` as a chat turn through `sendPrompt` whenever a primary-workspace session was active. This coupled workspace and user configuration changes to conversation data-plane turns and caused five defects:

1. Changes were blocked whenever the active session was streaming, had an in-flight prompt, or was gated by an active Goal.
2. Selecting a model from Settings forced `closePanel()`, disrupted multi-field edits, and injected slash-command turns into the chat transcript (or spawned an empty throwaway session when no session existed yet).
3. `modelCommand.ts` updated only the single session's in-memory `Config` instance (`config.setFastModel` / `config.setCompactionModel`). Other live sessions in the same workspace, sibling workspaces under `--global` (`user`) scope, and other connected browser clients (via `settings_changed` SSE) stayed stale.
4. `fastModel` and `compactionModel` diverged from sibling auxiliary model settings (`imageModel`, `visionModel`, `voiceModel`, `advisorModel`), which already used REST control-plane endpoints.
5. Even on the REST path, two gaps existed:
   - `visionModel` declares `requiresRestart: false`, yet neither `workspace-settings.ts` nor `acpAgent.ts` / `Session.ts` synced `config.setVisionModel` on live reload.
   - `prepareSettingWrite` for `fastModel` and `compactionModel` did not persist companion `modelProviders['qwen-subscription']` snapshots or validate subscription scene eligibility / `fastOnly` constraints.

## Current State

- `packages/web-shell/client/App.tsx`: `handleAuxCommandModelSelect` sends `/model --fast ...` / `/model --compaction ...` via `sendPrompt` when `workspaceContextActive` and not targeting a secondary workspace; parameterized composer commands `/model --fast <arg>` and `/model --compaction <arg>` also submit via `sendPrompt`.
- `packages/cli/src/serve/routes/workspace-settings.ts`: only `imageModel` triggers `syncImageModel` / `reloadModelProviders` after persistence; `POST /workspaces/:workspace/settings/vision-bridge` persists `visionModel` without triggering runtime reload.
- `packages/cli/src/acp-integration/acpAgent.ts` and `packages/cli/src/acp-integration/session/Session.ts`: live reload paths call `config.setImageModel(...)`, but do not call `config.setFastModel(...)`, `config.setCompactionModel(...)`, or `config.setVisionModel(...)`.

## Goals

1. Persist all Web Shell `fastModel` and `compactionModel` changes—from both the Settings panel and composer `/model --fast` / `/model --compaction` commands—through daemon REST settings endpoints, with zero `sendPrompt` turns.
2. Live-sync all non-restart auxiliary models (`imageModel`, `fastModel`, `compactionModel`, `visionModel`) to running ACP runtimes and sessions after persistence, across primary, user-scope sibling, and workspace-qualified runtimes (including `POST /workspaces/:workspace/settings/vision-bridge`).
3. Preserve workspace isolation: workspace-scoped writes from a non-primary active session route fail-closed to `/workspaces/:workspace/settings` and never fall back to the primary runtime.
4. Align REST `fastModel` / `compactionModel` resolution with `modelCommand.ts`: support `fastOnly` models for `fastModel`, reject `fastOnly` for `compactionModel`, enforce `qwen-subscription` scene eligibility when scene metadata is present, and atomically snapshot `modelProviders['qwen-subscription']` alongside the setting write when selecting a subscription model.

## Scope Boundaries

In scope:

- Daemon settings routes (`POST`/`DELETE /workspace/settings`, `POST`/`DELETE /workspaces/:workspace/settings`, `POST /workspaces/:workspace/settings/vision-bridge`) and aux-model write preparation helper.
- ACP agent and session reload paths (`acpAgent.ts`, `Session.ts`).
- Web Shell settings and composer `/model --fast` / `/model --compaction` handling (`App.tsx`, `model-setting-target.ts`, `use-voice-model-setting-reset.ts`, `voice-workspace-target.ts`).

Out of scope (follow-up work):

- Migrating `general.outputLanguage` off `sendPrompt('/language output ...')`, which writes `output-language.md` and refreshes system instructions across runtimes.
- Hot-reloading `advisorModel` (which declares `requiresRestart: true` and alters tool registration).
- Replacing `reloadModelProviders` with a narrower aux-only ACP RPC (reusing `reloadModelProviders` keeps the wire protocol minimal and already covers all live sessions and initializing configs).

## Proposed Solution

### 1. Auxiliary Model Write Preparation (`packages/cli/src/serve/aux-model-setting-write.ts`)

Extract auxiliary model write resolution and the `LIVE_RELOAD_AUX_MODEL_KEYS` set (`imageModel`, `fastModel`, `compactionModel`, `visionModel`) into a focused serve module:

- Resolve ACP route/picker selectors (`qwen-route:v1:...` or `<id>(<authType>)`) against `ModelsConfig` (which hydrates cached subscription models and scenes on construction).
- For `fastModel`, accept `fastOnly` models while rejecting `isRuntimeModel`, `visionOnly`, `voiceOnly`, and `imageOnly` models. For `compactionModel`, also reject `fastOnly` while supporting compaction-only subscription scene models (`subscriptionChatModel: false`, `subscriptionScenes: ['compaction']`).
- For `qwen-subscription` models (whether passed as ACP picker IDs or `qwen-subscription:<id>` selectors), check scene eligibility (`fast` or `compaction`) when `subscriptionScenes` is populated and prepare a companion write for `modelProviders['qwen-subscription']` via `buildSubscriptionModelProviders` so restarts retain model metadata.
- Return `{ persistedValue, publicValue, companionWrites }`; scrub credentials from `publicValue` before responding or broadcasting.

### 2. Daemon Settings Routes & Live Sync (`workspace-settings.ts`, `server.ts`)

- Generalize `syncImageModel` to `syncAuxModel(key, scope, mode)` (preserving `syncImageModel` as a legacy fallback for `imageModel` callers).
- When `companionWrites.length > 0` and `persistSettings` is available, persist the companion `modelProviders['qwen-subscription']` write and the target aux-model key atomically inside one `persistSettings` call; otherwise preserve the existing `persistSetting` call path.
- After persistence and `settings_changed` broadcast, trigger live reload for every key in `LIVE_RELOAD_AUX_MODEL_KEYS` on:
  - `POST` / `DELETE /workspace/settings` (fanning out `user`-scope writes across all workspace runtimes via `syncModelProvidersRuntime`; isolating `workspace`-scope writes to the primary runtime).
  - `POST` / `DELETE /workspaces/:workspace/settings` (isolated to the resolved workspace runtime).
  - `POST /workspaces/:workspace/settings/vision-bridge` (isolated to the resolved workspace runtime).
- If live reload fails or rejects (other than `WorkspaceGenerationClosedError`, which returns HTTP 503), keep the persisted write and set `requiresRestart: true` in the response.

### 3. ACP Runtime Sync (`acpAgent.ts`, `Session.ts`)

At all four reload synchronization points (`reloadModelProviders` `reloadConfig`, `workspaceReload`, session bootstrap final reload, and `Session.reloadModelProvidersFromDisk`), update:

```ts
config.setFastModel?.(merged.fastModel);
config.setCompactionModel?.(merged.compactionModel);
config.setVisionModel?.(merged.visionModel);
await config.setImageModel(merged.imageModel);
```

### 4. Web Shell Control-Plane Unification

- Extend `RoutedModelWriteKey` in `use-voice-model-setting-reset.ts` and `unsetTargetedModelSetting` in `voice-workspace-target.ts` to include `'fastModel'` and `'compactionModel'`, preserving fail-closed routing for non-primary workspace sessions.
- Overlay `fastModel` and `compactionModel` from `qualifiedWorkspaceSettings` into `targetedWorkspaceSettings` when present so non-primary active sessions display and edit their own workspace overrides.
- Upgrade `matchAuxSlashModelCommand` in `model-setting-target.ts` to parse `--fast` / `--compaction`, optional `--project` / `--global` flags in any order, conflicting scope flags, `clear` (unset), bare picker opens, and direct model selectors instead of returning `submit-prompt`.
- Remove the `sendPrompt`, `blockCommand()`, and `closePanel()` branch from `handleAuxCommandModelSelect` in `App.tsx`. Both picker selections and parameterized composer commands now persist via REST, reload settings, report `requiresRestart` if live sync degraded, and never create a session or inject a chat turn.

## Design Decisions and Rationale

- **Reuse `reloadModelProviders` for live sync**: `imageModel` already uses this RPC end-to-end across primary, sibling, and workspace-qualified runtimes. Extending the same four sync sites avoids introducing a new ACP control method and guarantees consistent lifecycle/generation-guard semantics.
- **Unify both Settings and composer `/model --fast` / `/model --compaction`**: `/model --vision` and `/model --voice` in Web Shell already bypass `sendPrompt` and call REST directly. Unifying `--fast` and `--compaction` removes the split where Settings, picker "Use main model", and composer commands behaved differently.
- **Keep `prepareSettingWrite` backward-compatible**: Existing callers and unit tests rely on `prepareSettingWrite` and `persistSetting` when no companion subscription write is needed. Only subscription writes require `persistSettings`, and legacy `syncImageModel` fallback stays intact.

## Constraints and Risks

- **File-size ratchets**: `App.tsx`, `acpAgent.ts`, `Session.ts`, and `server.ts` exceed 5,000 lines and have a `+30` net line cap; `workspace-settings.ts` must stay under 2,000 lines. Placing aux-model write logic in `aux-model-setting-write.ts` and slash parsing in `model-setting-target.ts` keeps `App.tsx` net-negative and all large files well within budget.
- **Serve boundary**: `packages/cli/src/serve/aux-model-setting-write.ts` imports only from `@qwen-code/qwen-code-core`, `@qwen-code/settings`, and `@qwen-code/serve/support`.
- **Untrusted workspaces**: Workspace-scoped writes continue to be rejected with HTTP 403 (`untrusted_workspace`) by the daemon routes; `--global` (`user`) writes remain allowed.
- **Export-renderer & i18n parity**: Reuse existing i18n keys (`model.setFast`, `model.setCompaction`, `model.invalidOption`, `settings.requiresRestart`, `session.workspaceActionUnavailable`) so no locale bundle or export-renderer budget increases.

## Validation Plan

1. Unit tests:
   - `packages/cli/src/serve/aux-model-setting-write.test.ts`: ACP route resolution, `fastOnly` allowed for `fastModel` and rejected for `compactionModel`, `qwen-subscription` scene validation and companion `modelProviders['qwen-subscription']` write, credential redaction.
   - `packages/cli/src/serve/routes/workspace-settings.test.ts` and `workspace-settings.unset.test.ts`: `fastModel`, `compactionModel`, `visionModel`, and `vision-bridge` live sync on set/unset across primary and qualified routes, degraded `requiresRestart: true`, and atomic subscription persistence.
   - `packages/cli/src/acp-integration/acp-agent-approval-reload.test.ts` (and session reload tests): verify `setFastModel`, `setCompactionModel`, and `setVisionModel` are called on reload.
   - `packages/web-shell/client/settings/model-setting-target.test.ts`, `AppCompactionModel.test.tsx`, `AppVoiceAndSettings*.test.tsx`, `AppNavigationAndSkills.test.tsx`: verify zero `sendPrompt`, panel stays open, works during streaming/Goal gate, no throwaway session creation, secondary workspace isolation, and parameterized `/model --fast` / `/model --compaction` REST execution.
2. Static & build gates: `npm run build`, `npm run typecheck`, `node scripts/check-serve-boundary.mjs`, `node scripts/ts-file-size-ratchet.mjs`.
3. Live packaged verification: start packaged `qwen serve` against isolated `HOME` and verify in-flight/live settings writes (`fastModel`, `compactionModel`, `visionModel`) persist to disk, broadcast `settings_changed`, and hot-sync live ACP session config without sending a chat turn.

## Acceptance Criteria

- Changing `fastModel` or `compactionModel` from Settings or via `/model --fast` / `/model --compaction` in Web Shell never calls `sendPrompt`, never closes Settings, never spawns a throwaway session, and succeeds while streaming or under a Goal gate.
- Setting or unsetting `fastModel`, `compactionModel`, `visionModel`, or `imageModel` via primary, workspace-qualified, or `vision-bridge` endpoints triggers live ACP reload and updates running sessions' in-memory config, returning `requiresRestart: true` if sync fails.
- Selecting a `qwen-subscription` model for `fastModel` or `compactionModel` via REST validates scene eligibility and persists its metadata snapshot into `modelProviders['qwen-subscription']`.
- All unit tests, typechecks, build checks, serve-boundary checks, file-size ratchets, and live packaged daemon verification pass.

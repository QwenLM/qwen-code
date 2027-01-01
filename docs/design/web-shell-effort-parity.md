# Reasoning effort in Web Shell conversations

[English](web-shell-effort-parity.md) | [简体中文](web-shell-effort-parity.zh-CN.md)

## Problem

Users frequently adjust reasoning effort when choosing between models. Previously, Web Shell chat controls and `/effort` only seeded a single global `model.reasoningEffort` once when unset and left later changes session-only, while switching models carried the previous model's live override onto the next model. Users had to re-select their preferred effort every time they switched models or started a new conversation.

## Behavior

The thinking picker, `/effort <tier>`, and Welcome-page first-prompt creation all remember the last selected reasoning preference per model route in `model.preferences[routeKey].reasoning`, aligned with the terminal CLI and Settings → Models:

- **Selecting an effort tier** (`low`, `medium`, `high`, `xhigh`, `max`): updates `model.preferences[routeKey].reasoning.effort` for the active model route, and clears any prior writable `enabled: false` (or sets `enabled: true` when the model or system defaults disable thinking by default) so the chosen tier takes effect immediately.
- **Turning thinking off (`none`)**: writes `model.preferences[routeKey].reasoning.enabled = false` while preserving any saved `effort`, so turning thinking back on restores the model's last tier.
- **Resetting or toggling on (`default`)**: for toggle-only models, clears `enabled: false` (or writes `enabled: true` when the baseline or fallback disables thinking); for tiered models, removes `model.preferences[routeKey].reasoning` while preserving sibling fields such as `contextWindow`.
- **Switching models**: both active workspace sessions and the Welcome screen drop the previous model's transient reasoning selection and load the target model's remembered `model.preferences[targetRouteKey].reasoning` (falling back to legacy `model.reasoningEffort` or the model's built-in default only when the target model has no saved preference).
- **Concurrent sessions and live sync**: updating a model's preference (including persisted `/effort` updates delivered via ACP `config_option_update` and legacy seed/fallback writes) broadcasts `settings_changed` with the written key (`model.preferences`, or `model.reasoningEffort` for legacy fallback/seed) and scope. The client that persisted the change updates the edited model's picker preview from its persistence confirmation, and other idle sessions in the workspace (including sessions on sibling ACP shards) reload their workspace model preferences without overwriting sessions that already chose their own explicit reasoning selection. Open clients with an active workspace event stream refresh their session configuration and model previews on that signal; clients without an active workspace event stream (for example a Welcome page with no session) keep their cached model previews until they start a session or reload.
- **CLI parity**: terminal `/effort <tier>` likewise clears a prior writable `reasoning.enabled: false` written by Web Shell so CLI and Web Shell share one consistent `model.preferences` store.

System-policy-locked effort fields, standalone conversations, managed execution-engine sessions, SSH workspaces, and untrusted workspaces remain isolated: live tier changes still apply in memory without mutating shared settings, except a policy that disables reasoning (`enabled: false`) keeps thinking off and rejects selections that would turn it on. Busy or read-only settings storage leaves the live choice usable.

## Compatibility

- Workspace chat clients pass `persistModelPreference: true` on `POST /session/:id/config-option` (mapped to ACP `_meta['qwenCode/persistModelReasoningPreference'] = true`) and `persistReasoningPreference: true` on workspace `POST /session` when committing Welcome-page effort alongside `startupConfig`.
- `persistModelPreference` is mutually exclusive with `persist` and `persistIfUnset`, and is rejected on `workflow_mode`.
- `SessionStartupConfig` itself stays creation-only and unchanged; standalone sessions, explicit non-persisting draft `startupConfig`, and callers that omit `persistReasoningPreference` keep non-persisting behavior.
- Explicit `persist: true` continues to enforce strict persistence (rolling back and throwing on failure) while writing to `model.preferences[routeKey].reasoning` when a model route key is available (falling back to legacy `model.reasoningEffort` otherwise). Legacy `persistIfUnset: true` remains supported for existing callers. All persistence flags (`persist`, `persistIfUnset`, `persistModelPreference`) are ignored on untrusted workspaces and SSH workspaces.

Workspace daemon sessions also record the session's explicit choice in the latest `session_model` record as `reasoningEffort`: a tier or `none` is stored, while resetting to `default` removes the field. Changing only the tier updates that record. Cold load and resume reconcile the recorded selection against the restored model before publishing controls, preserving disabled-thinking restrictions and restoring request-level model fields on `/clear`. Older recordings without the field follow existing defaults. As with model recording, unavailable transcript recording leaves changes live only.

## Validation

1. Start two workspace sessions on model A. Pick `high` via the picker or `/effort high` in session 1 and confirm `model.preferences[routeA].reasoning.effort` becomes `high`. Pick `low` in session 2 and confirm session 1 keeps `high`, session 2 uses `low`, and a newly created session on model A starts on `low`.
2. Configure model A to `high` and model B to `low` (or `none`). Switch A → B → A in the same session and verify each model restores its own remembered reasoning state without cross-model bleed.
3. Disable thinking (`none`) on model A, verify `enabled: false` is saved while `effort` is preserved, then re-enable via either Web Shell or CLI `/effort` and verify thinking turns back on at the chosen tier.
4. On Welcome, select model A, adjust effort, and send the first prompt; confirm a subsequent new session on model A starts with that remembered effort. Switch Welcome from model A (with an unsubmitted tweak) to model B and confirm model B displays its own remembered preview.
5. Verify standalone, managed, SSH, untrusted, and policy-locked sessions apply live choices in memory without writing shared settings; an effort-only policy lock still applies the live tier while an `enabled: false` policy keeps thinking off and rejects enabling selections.

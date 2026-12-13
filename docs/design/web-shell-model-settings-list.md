# One model list in Web Shell settings

[English](web-shell-model-settings-list.md) | [简体中文](web-shell-model-settings-list.zh-CN.md)

## Problem

Settings → Models showed the same models twice. A "Model defaults" table listed every model with thinking, effort and context-window controls, each followed by a source label, and a collapsed "Provider configuration" disclosure listed the models again with set-current, delete, add and provider-window controls. Common actions were hidden by default. The resting page repeated "Model default" three or four times per row, prefilled every context input with the full limit, and offered two context-window controls with different meanings side by side. The current model was not marked in the table. The two halves used different controls and different save models.

## Design

Settings → Models shows one list. Rows are grouped by the endpoint host of the model's base URL, falling back to the auth type when a model has no base URL. A collapsed row shows the display name, a "Current" badge, and a muted line with the model ID, a compact context size and the declared input capabilities. When a model has defaults set for the active scope or inherited from the user scope, the row shows a short summary of them. A "⋯" menu holds "Set current" and "Delete", each only when available. The header shows the model count, the current model and the add button. When the list has more than eight models, a filter field matches display name, model ID and endpoint host.

Opening a row shows that model's defaults: thinking, effort and context window, laid out like the other settings rows. A field shows its source and "Reset to inherited" only when its value is not the model's own default. An empty context window follows the inherited value, which the placeholder states. Each model has its own draft per scope and its own Save and Cancel, shown once the draft changes; saving sends only that model's change. Below the defaults, a muted note lists the endpoint, the credential variable, saved-configuration and service purpose details, and the provider window limit with its editor. Deleting asks for confirmation in a dialog.

When the workspace cannot edit defaults (no `workspace_model_preferences` capability, an untrusted or SSH workspace, or a host without the standalone shell), the list is the same and opening a row shows only the note. Host `allowAdd` and `allowDelete` settings hide the add button and the delete action as before.

## Joining the two catalogs

Defaults are keyed by the model route identity `authType/modelId#sha256(endpoint)`, and the provider status does not carry the endpoint the key was built from. The daemon therefore adds an optional `preferenceKey` to each provider-status model, computed by the same helper and the same endpoint resolution as the defaults catalog. The field is additive; older daemons omit it and the list then shows provider details without a defaults editor. A defaults row that has no provider row (for example a current model that is not in the registry) appears as its own row.

## Non-goals

The add-model dialog, the composer model picker, the defaults API and its inheritance and validation rules are unchanged.

## Validation

Unit tests cover grouping, the filter threshold, the current badge, menu actions and the delete dialog, host add and delete policy, per-model drafts per scope, saving one model, conflict reload, invalid context values, inherited placeholders and locked fields, and the `preferenceKey` match with the defaults catalog. A browser capture with the mock daemon checks light, dark, a 420 px viewport, and a list of thirty models.

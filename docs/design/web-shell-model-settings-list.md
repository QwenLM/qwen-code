# One model list in Web Shell settings

[English](web-shell-model-settings-list.md) | [简体中文](web-shell-model-settings-list.zh-CN.md)

## Problem

The unified model list hid defaults inside collapsed rows. Comparing two models required opening both, and each had a separate save action. The current model could only be changed from a row menu.

## Design

Settings → Models keeps one list, with columns for Model, Thinking, Context window and Default. The provider host or auth type sits below the name. The filter still appears above eight models and matches name, model ID and endpoint host. On narrow panels the name comes first, followed by Thinking and Default side by side, then the context window.

The Default radio shows the current selection and highlights its row. It immediately invokes the same model selection as the composer, including preselection on the welcome screen. Only selectable routes can be picked. The menu beside the name opens provider configuration or requests deletion with confirmation. The provider dialog keeps the model ID, capabilities, endpoint, credential variable, service purpose and separate provider window limit editor. Host add and delete policies still apply.

Thinking combines Off and supported effort levels in one menu. Toggle-only models offer On and Off. Mandatory thinking omits Off and shows Always on when there are no levels. A context input shows the inherited value as its placeholder. Hover, focus or tap the information icon for the limit. Invalid input shows an inline error. Both fields show their source and scoped overrides can be reset.

Save and Cancel apply to all edits in the active scope, including filtered rows. User and Workspace drafts stay separate. A failed request retains the drafts. Without a supported defaults catalog, including on older daemons, the list keeps model selection and provider actions and omits the preference controls.

## Joining the two catalogs

Defaults are keyed by the model route identity `authType/modelId#sha256(endpoint)`, and the provider status does not carry the endpoint the key was built from. The daemon therefore adds an optional `preferenceKey` to each provider-status model, computed by the same helper and the same endpoint resolution as the defaults catalog. The field is additive; older daemons omit it and the list then shows provider details without a defaults editor. A defaults row that has no provider row (for example a current model that is not in the registry) appears as its own row.

## Non-goals

The add-model dialog, the composer model picker, the defaults API and its inheritance and validation rules are unchanged.

## Validation

Verify the radio across endpoint variants, provider actions and host policy, capability-specific choices, keyboard and touch access to limits, invalid filtered drafts, batch saving, scope isolation, conflict recovery, locked fields and catalog matching. Check desktop and narrow layouts in a browser.

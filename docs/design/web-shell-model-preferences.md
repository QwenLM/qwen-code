# Model defaults in Web Shell settings

[English](web-shell-model-preferences.md) | [简体中文](web-shell-model-preferences.zh-CN.md)

## Behavior

In [Settings → Models](web-shell-model-settings-list.md), one Thinking menu controls both enablement and effort. Off preserves the effort. Choosing a level while off also enables thinking. Reset clears editable overrides for both together. The daemon supplies the supported choices and the maximum context window in tokens. An empty window inherits its value.

User and Workspace keep independent drafts. Workspace fields override User fields individually. A single save validates and writes the changed fields across models in that scope. Failed saves preserve edits for retry. Selecting the default model takes effect separately and immediately.

## Daemon and settings

The workspace-bound preferences API stores values in `model.preferences` and returns effective values, field sources, and model limits. It reuses the model route identity derived from auth type, model ID, and effective endpoint. Preferences use `contextWindow`, `reasoning.effort`, and an optional `reasoning.enabled`. The provider editor continues to own the provider's window limit.

The daemon resolves the defaults for the task's selected model when creating or restoring a task, switching models, and before the next turn after a save. Idle tasks read the new defaults when the save takes effect. An in-flight turn uses the settings it started with. A task with an explicit override already recognized by the daemon keeps that override. Restored tasks read current settings from disk. The defaults update leaves the current model selection in place.

## Delivery scope

This change ships the settings panel in native Web Shell. Once DataAgent initialization and reset preserve both settings scopes, the DataAgent host settings panel can connect to the same API. Changes to the conversation picker and the `/effort` command belong to an independent change. When a saved default and the legacy `/effort` value coexist for a model, the saved default takes precedence the next time the daemon rebuilds that model configuration.

## Verification

Start a task with a 200K window and low effort. While its request is in flight, save 128K and high effort, then verify both that task's next request and a new task's request. Verify that an idle task follows the new defaults, model selection survives a save, and reopening a recorded task after a daemon restart uses the saved values. Compare actual provider requests and the daemon context limit. Cover field inheritance and batch validation in separate workspaces, and verify numeric entry on desktop and a narrow browser viewport.

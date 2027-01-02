# Manage models from the Web Shell picker

[English](web-shell-manage-models.md) | [简体中文](web-shell-manage-models.zh-CN.md)

## Behavior

The composer lists models, but users must leave the picker to find model settings. Add a **Manage models** button below the scrollable results in both the desktop popover and the mobile sheet. Keep it reachable while filtering or scrolling. The approval mode menu stays unchanged.

## Integration

- In `ChatEditor.tsx`, close the picker and invoke the action without selecting a model. Use the shared button and a localized label.
- In the standalone app, `App.tsx` opens the Model category of Settings for the originating workspace when model settings are available. Reuse settings navigation and the existing model management controls.
- Embedded hosts opt in through `modelPicker.onManageModels` in `model-picker.ts`. Pass the picker context without the transient overlay container. The host owns the destination. Omitting the callback preserves the existing embedded UI.

This change leaves model provisioning, selection, and daemon APIs unchanged.

## Acceptance

Verify keyboard and touch activation, a long catalog and an empty search. Confirm the native action opens model settings, the host action runs once with the originating context, and neither changes the current model. Recheck normal selection and the empty catalog's connection action.

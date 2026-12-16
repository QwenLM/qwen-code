# Composer model and effort shortcuts

[English](composer-quick-effort.md) | [简体中文](composer-quick-effort.zh-CN.md)

## Problem and design

The desktop picker closes on model selection and both layouts hide effort behind a submenu. In ChatEditor, keep the model list scrollable above inline supported choices. Keep the mobile Done action for model-only changes. Split the desktop trigger so effort alone needs no catalog refresh. A successful effort selection dismisses the picker. Do not change global defaults or add settings.

## State and acceptance

Show up to three recent choices per daemon and workspace, identified by exact model ID and effort. Omit unavailable models and the active combination. In App and ChatPane, confirm the model and validate its capabilities before restoring effort. Stop on failure or owner change; a successful model change is not rolled back. Drafts use preview capabilities. Verify two clicks for recent choices or desktop effort, three for model then effort, including touch, disabled choices and failed requests.

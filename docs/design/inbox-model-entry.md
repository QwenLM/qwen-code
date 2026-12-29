# Event Inbox model settings

[English](inbox-model-entry.md) | [简体中文](inbox-model-entry.zh-CN.md)

## Problem and design

With automation off, the robot opens manual analysis, not persistent model settings. Add a labeled shortcut to the raw inbox header alongside the existing action. Open the existing settings editor without waiting for case or learning requests. Keep model choices at the top, save within reach, and event versions next to preview. Explain an empty decision list separately from a settings request failure. Saving from this shortcut keeps the editor open with confirmation; returning closes the overlay to the inbox.

## Constraints and verification

Use only authorized settings IDs. Keep HTTP-only routes out of new sessions and retain revision checks. With automation off, select different models, save and reopen on desktop and mobile. Verify no analysis or automatic activation, empty lists, and continued manual access.

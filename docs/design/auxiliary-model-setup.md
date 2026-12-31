# Add a model from Web Shell settings

[English](auxiliary-model-setup.md) | [简体中文](auxiliary-model-setup.zh-CN.md)

## Problem and scope

A picker with no matching models dead-ends. Adding a conversation model through normal setup can also change the active provider. Support fast, vision, compaction, advisor, voice, image and video settings. Keep the general provider wizard, subscriptions and CLI behavior unchanged. No presets, guessed purposes or live inference.

## Flow

- In Web Shell, App and ModelDialog offer an authorized shortcut from a settings picker to the existing AuthMessage custom form. Preserve the originating scope and workspace. Cancel returns to the picker.
- Show the chat formats for conversation roles, require image input for vision, and show only the video protocol selector for video. Voice and image reuse their existing validation and routing. Enter the endpoint, key and model IDs manually.
- The SDK and Serve carry an explicit auxiliary purpose for conversation roles. Core uses the existing custom provider merge and selection guard, with separate credentials. Older servers rejecting the purpose must fail before changing the main model.
- After persistence, refresh the catalog and apply the existing selection logic only for one eligible match by protocol, model ID and endpoint. Multiple IDs, ambiguous matches or refresh failures leave selection to the user. A setting write failure preserves the installed model.

## Acceptance

Verify switching protocols, cancellation, denied access, existing settings, failed saves, ambiguous IDs and scoped binding with isolated data. Confirm that the current conversation model and credentials remain unchanged. No open product questions.

## Editing and submission diagnostics

From the settings picker, edit an unambiguous writable configuration using the existing provider dialog. Preserve the workspace and return to the picker. When the endpoint changes, move exact same-role route bindings in the same settings write, without changing user defaults for a workspace edit. Display the video protocol and keep chat settings under Advanced. Use a scrollable form with visible actions at narrow widths.

Keep existing credential references intact. Bound new generated names to 128 characters including the route hash and role. Distinguish DNS and explicit rejection from uncertain submission. Report safe diagnostics without provider text, keys or prompts. Verify long references, scope isolation, keyboard access and network failures with isolated fixtures.

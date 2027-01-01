# Desktop composer model placement

[English](composer-model-placement.md) | [简体中文](composer-model-placement.zh-CN.md)

## Problem and scope

The Web Shell groups the model picker with permissions, Plan and Workflow. Toggling those chips moves the model away from the place users check before sending. Move the existing combined model and reasoning trigger in the full desktop composer only. Keep the touch composer, simple mode, host visibility settings, model selection and backend unchanged.

## Design

- In `ChatEditor`, render one trigger after the secondary toolbar actions (including context usage) and before voice and submit. Keep the DOM and visual order identical. Search the current toolbar, or the dedicated mobile row, when handing off focus from a disappearing control.
- In `toolbarDropdown`, account for expanded labels across both groups. Subtracting all expansion from the leading group alone double-counts a wide model on the right. Keep the existing resize hysteresis and mobile Live Voice budget.
- In the desktop toolbar, prefer the combined label, then the model name with ellipsis, then the icon as a last resort. Keep the full accessible name and title.
- Reserve space for Send while it is hidden unless an inactive inline Live Voice button takes its place. During a call, Live Voice stays visible alongside Send, so each needs its own space.
- Open a hover preview only after the pointer moves and settles over the trigger. After Escape, wait for the pointer to leave and return before previewing again. Clicking and keyboard activation remain available immediately.

## Acceptance

Check light and dark sessions, a new draft, a narrow desktop pane and a touch viewport. The picker must stay reachable and clear of Send/Stop, retain keyboard and pointer selection, and recover the full label on widening. Check the toolbar budget and focus handoff in unit tests and verify positions and truncation in Chromium.

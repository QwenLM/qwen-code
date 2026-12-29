# Web Shell sub-session attention

[English](sub-session-attention.md) | [简体中文](sub-session-attention.zh-CN.md)

## Problem and scope

A past failure keeps the composer chip visible indefinitely. Interruption is counted as failure. Acknowledgement should silence a reminder, not change the daemon record. No retries, inferred recovery or cross-device sync.

## Design

- `sub-session-fleet-model.ts` separates execution labels from attention. Distinguish failed, interrupted, lost contact and cancelled. Waiting for input takes priority; cancellation never needs acknowledgement.
- `ComposerTaskChips.tsx` offers individual and batch acknowledgement of current issues. Keep active work visible, and keep narrow rows wrapping actions below the task label and status. Store only scoped task identities and attempt versions locally, never prompts. Reading or opening is not acknowledgement.
- `SubSessionFleetPanel.tsx` keeps acknowledged issues under collapsed history. The original rows remain navigable. Use `monitor-messages.ts` for localized controls.
- Status suggestions are derived from the full current task snapshot; acknowledgement only hides pending failure entries and retry targets, without changing batch reliability or draft availability.

## Acceptance

Verify remount, parent isolation, a later failure, mixed waiting and running tasks, narrow-row layout, history navigation, and that acknowledgement does not change batch draft suggestions. Unavailable storage may lose acknowledgement on reload, but must not hide new issues. No open protocol questions.

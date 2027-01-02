# D2 (P4b): Managed workspace completion

[English](managed-send-picker.md) | [简体中文](managed-send-picker.zh-CN.md)

## Problem and scope

[D1](managed-send-binding.md) accepts a typed selector but Local users must know its ID. Extend Web Shell `/send --workspace` only for a local parent creating one child on the same daemon. No continuation, batch, A4, Java or API changes.

## Design

- In `App.tsx` and `completions`, gate discovery with `managedSendBinding()` and the unlocked caller. Fetch `workspaceBinding.list` only on demand, including defaults and cursor pages. Deduplicate by workspace ID. Abort obsolete requests and isolate results by caller and provider identity, not display name or storage key.
- Require active state, explicit create permission and no block. Match personal workspaces to the current Worker catalog; require online, non-draining nodes, hide revoked and exclude unknown nodes. Ordinary workspaces need no Worker. Search by name, ID or node; show source and unique ID in the existing localized keyboard/touch menu. Escape dismisses; selection only inserts `managed:<id>`.
- Recheck picker targets before the existing manual POST. Keep D1 refusal, draft ownership, single-flight and no automatic retry on ambiguous failures. Never resolve a Managed selector as local, linked or model input. Stay on the parent, refresh tasks without local catalog writes and route Managed task clicks by workspace and child ID. Limit presentation to parent tasks, not the global overview.

## Risks and acceptance

Permission can change after discovery; the server remains authoritative. Test duplicate names through selection, one POST, task refresh and opening; verify denied, stale, switched and old-daemon cases with bounded observation, narrow touch and desktop keyboard. Separate mocked browser results from live integration. No unresolved protocol changes.

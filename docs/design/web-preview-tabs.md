# Web Shell live preview tabs (S4)

[English](web-preview-tabs.md) | [简体中文](web-preview-tabs.zh-CN.md)

## Problem and scope

The panel creates a blank tab on every open. Published live pages use turn and artifact IDs, duplicating frames across turns and resetting the viewport on repeat opens. Change only tab lifecycle and persistence in `App.tsx`, `ArtifactPanel.tsx` and `web-preview-tabs.ts`. Leave `WebPreviewPanel.tsx`, viewport types, discovery, host delegation, URL validation and snapshot routing unchanged.

## Decisions

- Prefer the active blank, then another blank; keep its draft address. Offer explicit creation in the add menu when reuse would otherwise apply. Never consume a manual tab for an artifact.
- Within the current panel, match live tabs by source workspace, session and validated `URL.href` including query and fragment. Ignore turn and artifact IDs. Update the title without replacing the mounted tab or viewport. A committed address change detaches the tab; viewport changes do not.
- Persist optional provenance alongside existing settings, not page content. Treat legacy unmarked tabs and unknown sources as independent rather than guessing from IDs. Use the existing per-session restore and close paths, without a separate cache. A reload restores settings, not frame memory.

## Acceptance and risks

Unit and browser tests cover source and URL isolation, manual navigation, restore, snapshots and session switching. Chromium checks blank reuse, explicit creation, frame input and viewport across turns, and close/reopen. Conservative matching may leave duplicates when workspace metadata differs; never collapse existing tabs on migration. No open decisions.

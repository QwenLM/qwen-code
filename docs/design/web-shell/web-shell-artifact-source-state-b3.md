# Web Shell Artifacts B3: saved preview and workspace source state

[简体中文](web-shell-artifact-source-state-b3.zh-CN.md)

## Status

Implemented locally on 2026-12-27. This design is limited to the Web Shell presentation layer; no server route, artifact scan, workspace library, or HTML security policy changes are included.

## Problem

A linked HTML artifact has two different byte sources: the saved preview snapshot and the workspace file that produced it. The existing transcript card could distinguish `current`, `changed`, and `missing`, while `unavailable` was only inferred during download. The opened artifact panel did not carry the verified `linkedSource` projection, so it could not explain which content was being shown or offer safe actions for the current file.

## Goals

- Show an explicit `current`, `changed`, `missing`, or `unavailable` source state on the existing artifact card and saved-preview panel.
- Keep saved preview rendering and saved-preview download on the snapshot path.
- When the source is safely readable, offer view and download actions for the current workspace file.
- Reuse `linkedSource`, `sourceRevision`, `sourceSha256`, workspace ownership, and the existing byte/hash download verification.

## Scope and boundaries

In scope:

- `TurnOutputs`, `ArtifactPanel`, `SavedWebPreview`, selectors/contracts, related CSS, i18n, and collocated tests.
- Passing the already verified `linkedSource` projection through the in-memory artifact tab.
- Runtime downgrade to `unavailable` after a source read or download receives an unavailable response (403/404); transient failures keep source actions available and show an inline error for retry.

Out of scope:

- No new server or daemon endpoint.
- No workspace-wide file scan or source-link guessing.
- No changes to the workspace library.
- No changes to `sandbox`, iframe, or HTML preview security policy.
- Linked source state is not persisted in localStorage; restored tabs keep the snapshot identity and rehydrate the source link from the live turn output.

## Design

`TurnOutputs` continues to consume the selector's trusted source link. It renders a visible status label, with `current` coming from the selector and `unavailable` taking precedence when content access is blocked or an unavailable response is received. The existing download hook still verifies the bytes about to be saved against `sourceSha256` before allowing a `current` download; a mismatch changes the displayed state to `changed` and requires a second explicit click.

When opening a linked snapshot, the tab keeps the card's data-only `linkedSource` projection. The main session uses its live `artifactsByTurn` projection. Split and nested panes report their own projection with the session's artifact list. Matching tabs retain the latest link when the pane closes and clear it when a live snapshot loses its link.

The card, preview and edit action share observations in memory within one Web Shell. Each observation belongs to a session, snapshot and source version. A new revision, hash, source state, update time or read capability invalidates the previous observation. A 403/404 takes precedence over a concurrent hash mismatch.

`SavedWebPreview` always reads and renders the saved snapshot through `readSessionArtifactContent`. Its source strip is separate: it starts in the linked state, reads the workspace path only after the user asks to view or download it, verifies a `current` read against `sourceSha256`, and changes to `changed` or `unavailable` when the observation requires it. The same iframe switches between the saved snapshot and the latest source; `missing` never presents current-file actions. A transient source error shows an inline message without removing the actions, while an explicit retry in source mode continues to retry the saved snapshot read when the snapshot itself failed.

## Safety and failure semantics

- The snapshot is never replaced by workspace bytes; a missing, changed, or unavailable source still leaves the saved preview available.
- A `current` source is not called current after a hash mismatch. The UI changes to `changed` before offering the current-file download again.
- Refreshing a source rereads the workspace file. If a download detects a mismatch while the source is visible, the preview uses the newly read bytes with the same size confirmation. Refreshing a loaded snapshot still uses its cached HTML.
- The source path is the server-verified relative path carried by `linkedSource`; the client does not scan or infer paths.
- Workspace reads and downloads are scoped through the existing workspace owner resolver. If that owner or read capability is absent, the source state is `unavailable` and actions are disabled.
- Only an unavailable response (403/404) downgrades an observed source to `unavailable`; transient read failures leave the source state and actions intact for retry.
- HTML source viewing uses the existing asynchronous `loadArtifactPreviewDocument` path and `sandbox="allow-scripts"` iframe wrapper; sources larger than 1 MiB require an explicit `Render full preview` confirmation before the document is parsed.

## Validation plan

- Selector tests continue to cover trusted link state and revision/hash transitions.
- `TurnOutputs.linked-source.dom.test.tsx` covers all four visible states and confirms preview remains the saved snapshot path.
- `SavedWebPreview.test.tsx` covers source status, safe read/hash behavior, download, unavailable fallback, transient-error retry, large-source confirmation, single-frame switching, and request isolation.
- `web-shell.linked-source.spec.ts` checks a split-pane deletion and consistency across source refresh, download, card and edit actions.
- Run focused Web Shell tests, package build, package typecheck, repository bundle, lint, formatting, and `git diff --check`.
- If a browser is available, perform a minimal Chromium check at desktop and narrow widths. If the runtime or dependencies are unavailable, report that fact rather than substituting a mock browser result.

## Acceptance criteria

1. A linked card and opened saved preview clearly distinguish `current`, `changed`, `missing`, and `unavailable`.
2. The saved preview iframe and saved-preview download use `readSessionArtifactContent`; source actions use the owner-scoped workspace actions.
3. `current` source download is blocked until the actual bytes match `sourceSha256`; a mismatch is shown as `changed`.
4. `missing` and `unavailable` never expose view or download actions for the source, but do not remove the saved preview.
5. Readable source exposes view and download actions without adding an endpoint or scan.
6. Transient source failures keep source actions available for retry; large source previews require explicit confirmation before rendering.
7. Existing HTML sandbox/security behavior and workspace library behavior are unchanged.
8. An open panel follows its own pane's source changes. A runtime downgrade updates the card and panel together, and refreshing a source displays the latest bytes.

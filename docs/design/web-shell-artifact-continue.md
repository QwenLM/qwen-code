# Continue editing a session artifact

[English](web-shell-artifact-continue.md) | [简体中文](web-shell-artifact-continue.zh-CN.md)

## Problem and scope

Copying a path from a turn card still requires manually composing a file reference. Offer an explicit action on native cards and artifact previews only. Do not change the artifact list, library, backend, or send flow; only extend the existing card action customization info with the new built-in nodes.

## Design

`App` and each `ChatPane` gate the action on a ready workspace chat, matching file scope, current owner and hydrated session data, bound to their own composer. `TurnOutputs` and `ArtifactPanel` share source eligibility. Use the current turn projection for linked snapshots: reference the registered current file, never snapshot bytes, URLs or path hints. Label this distinction even when revisions match. Reject ambiguous paths, blocked content, foreign owners and stale panel extras. Use existing availability metadata, not background file reads; files can change before send.

Reuse the composer file tag and deduplicate by tag ID. Each click adds one removable reference without replacing text or sending. Keep docked previews open; dismiss an overlay to reveal the composer while retaining its tab. No separate selection state.

## Acceptance and open questions

Check desktop and touch layouts, keyboard access, draft retention, duplicate selection, individual removal, saved previews and unavailable sources with unit and browser tests. No open decisions.

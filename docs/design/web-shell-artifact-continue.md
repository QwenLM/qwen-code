# Continue editing a session artifact

[English](web-shell-artifact-continue.md) | [简体中文](web-shell-artifact-continue.zh-CN.md)

## Problem and scope

Copying a path from a turn card still requires manually composing a file reference. Offer an explicit action on native cards and artifact previews only. Do not change the artifact list, library, backend, or send flow; only extend the existing card action customization info with the new built-in nodes.

## Design

`App` and each `ChatPane` gate the action on a ready workspace chat, matching file scope, current owner and hydrated session data, bound to their own composer. `TurnOutputs` and `ArtifactPanel` share source eligibility. Use the current turn projection for linked snapshots: reference the registered current file, never snapshot bytes, URLs or path hints. Label this distinction even when revisions match. Reject ambiguous paths, blocked content, foreign owners and stale panel extras. Use existing availability metadata, not background file reads; files can change before send.

Card renderers can compose the native edit action or return `undefined` to keep it. A host that supplies the data, filters artifacts, or handles clicks or previews retains control. Copy and edit both reject paths changed by the composer's sanitizer.

When a native source download returns 403 or 404, mark that source unreadable in the current session snapshot. Both entry points then stop offering it while the saved preview stays available. A fresh list supersedes the observation, and late failures cannot invalidate a replacement record with the same ID. Transient failures remain retryable.

Reuse the composer file tag and deduplicate by tag ID. Each click adds one removable reference without replacing text or sending. Keep docked previews open; dismiss an overlay to reveal the composer while retaining its tab. No separate selection state.

## Acceptance and open questions

Check desktop and touch layouts, keyboard access, draft retention, duplicate selection, individual removal, saved previews and unavailable sources with unit and browser tests. No open decisions.

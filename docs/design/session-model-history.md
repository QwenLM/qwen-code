# Session model history

[English](session-model-history.md) | [简体中文](session-model-history.zh-CN.md)

## Problem and scope

The main Web Shell composer shows the selected model but not the previous binding. Reopening the picker can select a namesake or change defaults. Show a quiet timeline at the transcript tail with a session-only return action. Leave picker grouping, general scope policy, split panes and automatic retries alone.

## Design

- Core: retain up to 20 distinct consecutive bindings during recording and both native and TypeScript restore projections. Reuse `session_model` order and timestamps without scanning again. Empty sessions need no write: preserve the previous binding on a successful switch. Rewind drops bindings on abandoned transcript branches and re-anchors the current binding. Do not infer bindings from assistant output.
- CLI: project history in session context metadata. Match model, authentication, runtime status and registry endpoint to exactly one offered selector. Never copy addresses into history or render persisted free-text names. Derive each display name fail-closed from the uniquely matched selector's authoritative catalog label, pass it through the shared address-like display-name guard, and omit it when the match is missing or ambiguous. Missing or ambiguous rows must not fall through to a different route.
- Web Shell: show the latest transition and expandable timestamps, not actor attribution or turn boundaries. Resolve display names fail-closed from uniquely matched catalog labels with the shared guard rather than trusting persisted history names, and show an unknown placeholder otherwise. Only allow the immediate previous available model when the tail matches the session. Use the existing selection action with `persistDefault: false` through the SDK. Do not change ordinary selections. Model-state reads are ordered so a stale context cannot overwrite newer history.
- Managed: use `session.model.changed` revisions and confirmed selection, subject to host capabilities and existing write guards. Live events may fill intervals while attached; do not bridge gaps or reconstruct an unseen revision. The transcript does not replay session-level model-change events or the initial binding, so reload may omit history. This is not an audit log.

## Acceptance and open questions

Exercise desktop and mobile, repeated bindings, restore, missing routes, equal labels, failed writes, session changes and default preservation. Check the bundled daemon in isolation and Managed projections with fixtures. No new endpoint, browser persistence or unresolved protocol decision.

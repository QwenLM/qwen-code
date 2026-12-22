# Session model history

[English](session-model-history.md) | [简体中文](session-model-history.zh-CN.md)

## Problem and scope

The main Web Shell composer shows the selected model but not the previous binding. Reopening the picker can select a namesake or change defaults. Keep the main chat screen free of permanent footprint and surface a compact session-history footer inside the model picker (desktop popover and mobile bottom sheet) with a session-only return action and expandable timestamps. Leave picker grouping, general scope policy, split panes and automatic retries alone.

## Design

- Core: retain up to 20 distinct consecutive bindings during recording and both native and TypeScript restore projections. Reuse `session_model` order and timestamps without scanning again. Empty sessions need no write: preserve the previous binding on a successful switch. Rewind drops bindings on abandoned transcript branches and re-anchors the current binding. Do not infer bindings from assistant output.
- CLI: project history in session context metadata. Match model, authentication, runtime status and registry endpoint to exactly one offered selector. Never copy addresses into history or render persisted free-text names. Derive each display name fail-closed from the uniquely matched selector's authoritative catalog label, pass it through the shared address-like display-name guard, and omit it when the match is missing or ambiguous. Missing or ambiguous rows must not fall through to a different route.
- Web Shell: the whole entry is opt-in behind `ui.showModelHistory` (boolean, default `false`, visible in the settings dialog), matching the existing `ui.showModelHealth` / `ui.showModelChannels` picker toggles. While off, neither the Daemon nor the Managed picker renders a history node, and transitions are still recorded so enabling it later reveals this session's earlier switches. When on, render the latest transition, session-only return button and expandable timestamps inside the model picker footer only (zero permanent height above the composer, zero extra DOM when no history exists). Resolve display names fail-closed from uniquely matched catalog labels with the shared guard rather than trusting persisted history names, and show an unknown placeholder otherwise. Only allow the immediate previous available model when the tail matches the session. Use the existing selection action with `persistDefault: false` through the SDK; dismiss the desktop popover after a triggered switch-back while keeping the mobile sheet open like ordinary model picks. Do not change ordinary selections. Model-state reads are ordered so a stale context cannot overwrite newer history.
- Managed: use `session.model.changed` revisions and confirmed selection, subject to host capabilities and existing write guards. Hoist observed selections to the session page so closing and reopening the model picker retains live revisions without leaking across sessions. Live events may fill intervals while attached; do not bridge gaps or reconstruct an unseen revision. The transcript does not replay session-level model-change events or the initial binding, so reload may omit history. This is not an audit log.

## Acceptance and open questions

Exercise desktop and mobile, the default-off setting and enabling it mid-session, repeated bindings, restore, missing routes, equal labels, failed writes, session changes and default preservation. Check the bundled daemon in isolation and Managed projections with fixtures. No new endpoint, browser persistence or unresolved protocol decision.

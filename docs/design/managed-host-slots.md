# Managed host navigation and empty sessions

[English](managed-host-slots.md) | [简体中文](managed-host-slots.zh-CN.md)

## Scope

External navigation inherits a snapshot of shell tokens. A stylesheet edit can leave that snapshot stale. A missing provider also fails before the translation provider mounts, so production hosts see a generic error.

## Decisions

Hosts change `tokenSyncKey` after updating external styles. The existing layout effect refreshes both slots and removes withdrawn tokens without an observer. The root fallback names the two configuration options while keeping the throwing guard and retry behavior. A provider change invalidates cached archive status before replay.

## Acceptance

Verify host wrappers and direct portals, selection across a missing provider, archive callbacks, pending ownership and focus with component tests. In Chromium, check empty content alignment, scroll range and header reachability. Keep host output separate from the app build and Docker context.

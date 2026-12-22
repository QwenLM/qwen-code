# Restoring ranked follow-ups

[English](followup-restore.md) | [简体中文](followup-restore.zh-CN.md)

## Problem and scope

The suggestion list requires a live terminal event lost on navigation. History may stamp only the user chunk. Restore a previously displayed list in the same tab without fetching, waking a session or generating suggestions. Leave ghost interactions, editor, generator and ACP unchanged.

## Decision

DaemonSessionProvider scopes both sidechannel paths by a digest of endpoint, credential and product workspace context. followupSidechannel separates transient frames from verified groups. useDaemonFollowupSuggestion admits only a live completed end_turn with matching daemon prompt and settled foreground assistant. Replay alone cannot admit a group. On return, wait for catch-up and check the latest foreground answer digest and prompt ID (nearest foreground user ID only if assistant ID absent). Skip background and child output. Missing proof hides the list.

Keep one verified group per scoped session, up to 64 groups for 30 minutes, in memory and temporary sessionStorage only. This is not protection from same-origin scripts. Ignore malformed or unavailable storage; never store credentials or answer text. Clear consumes the group, not just its display. A rejected submission preserves it.

## Acceptance

Switch A/B/A and reload without a new suggestion; only A recovers. Check separate windows, replay, failures, delayed events, new prompts, background tails and clear in browser and hook tests. No open protocol changes.

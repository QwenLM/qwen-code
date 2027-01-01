# Web Shell first-prompt titles

[English](web-shell-first-prompt-title.md) | [简体中文](web-shell-first-prompt-title.zh-CN.md)

## Problem

Submitting the first prompt creates the daemon session. Web Shell used to
await a metadata PATCH for short, prompt-derived titles before attaching
the session and sending the prompt. A slow title write extended the
composer's preparing state.

## Design

On allocation, the workspace catalog can display the draft's provisional
title. Web Shell starts persistence in the background through the newly
allocated session client. The existing [first-prompt navigation flow](web-shell-first-prompt-navigation.md)
uses that session even when creation finishes after the user switches away.
The host's `onSessionCreated` callback is still awaited before attach and
prompt dispatch. On a legacy daemon or a standalone session, the fallback
rename for a `/clear`-carried manual title starts after that callback without
being awaited, and the catalog `renamed`/`sessionCreated` notifications flush
after the first prompt is dispatched.

The owner-scoped metadata PATCH sends a distinct `initialDisplayName` field.
An older daemon or ACP worker receives no `displayName` to treat as an
unconditional rename. The handler starts the ACP write and releases the
session lease while persistence runs. The recorder checks pending writes
and existing titles before queuing the automatic title. Explicit renames
received later can append their titles through the same recording queue.

After persistence succeeds, the bridge refreshes the catalog revision and
publishes the title event only if the same session owner is still active
and the live session has no newer title. The browser reconciles names from
daemon events and catalog reads, so a delayed PATCH response cannot restore
an older title in the UI.

The first prompt now folds the initial title into workspace session
creation. `POST /session` accepts optional `displayName` and `titleSource`
(`manual` or `auto`) fields, validated with the same rules as the metadata
PATCH (truncated to 200 UTF-16 code units) before the session is spawned,
applied best-effort before the `200` response, and echoed in the created
session only when applied. A legacy daemon that omits `displayName` from its
response falls back to an unawaited metadata rename so the fallback never
blocks session attachment. Folded automatic titles persist through the
initial-title path rather than a second custom-title metadata event.

The browser no longer waits for title persistence or the post-create
catalog notification before attaching the session and dispatching the
first prompt. Those post-create effects are deferred and flushed once
after dispatch, and flushed on every early return and error path so a
failed or superseded submission cannot strand the catalog entry.

## Acceptance

- With the title PATCH held open, Chromium observes the first prompt reach
  the daemon and receive HTTP 202 before the title response.
- Switching sessions during creation leaves the selected session visible.
  The first prompt reaches the allocated session exactly once.
- With the automatic PATCH held before application, perform a manual
  rename, release the PATCH, and check that the catalog and stored title
  show the manual name.
- With the title folded into session creation, creating a session and
  submitting the first prompt issues no metadata PATCH and no catalog
  refresh before the prompt request is dispatched.
- An older daemon that does not echo `displayName` still receives the
  rename in the background without delaying the first prompt.

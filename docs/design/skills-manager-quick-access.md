# Skills manager quick access

[English](skills-manager-quick-access.md) | [简体中文](skills-manager-quick-access.zh-CN.md)

## Problem and scope

The detail action replaces the draft and clears quotes. There is no shortcut for returning to a skill. Change the standalone and embedded Web Shell manager and its chat handoff only, not cards, context accounting, managed catalogs or Core execution.

## Decisions

- `SkillsManagerPage` adds a detail star and filtered favorite and recent buttons above the grid. Require an enabled, user-invocable skill in the Composer workspace and respect the session catalog when supplied. Manual-only is not model-only. While Composer writes are temporarily blocked, keep in-scope favorites and recent shortcuts visible and allow starring, but disable referencing until insertion can proceed.
- `App` and `PluginManagerPage` pass current transcript activity. Show up to four distinct completed, non-cancelled top-level Skill calls, newest in transcript order first. Ignore clicks, text, unavailable names and other sessions. Unloaded history and invocations without tool evidence are intentionally absent. Never persist arguments or recents.
- Reuse the model shortcut storage pattern with an independent daemon/workspace namespace and hashed skill identities. Blocked storage must not prevent insertion.
- Return to chat, check the original Composer scope and prepend once via the editor's start insertion API. Never submit, replace the document or clear attachments or quotes.

## Acceptance and open questions

Test gates, recent ordering, isolation and persistence in Vitest. In desktop and touch Chromium verify draft preservation, repeat insertion, favorite reload and no send. No open protocol decisions.

# Daemon channel health cards (S1)

[English](ws-channel-health.md) | [简体中文](ws-channel-health.zh-CN.md)

## Problem and scope

Operators scan every configured card to find failures and open logs to check activity. Startup preferences take a full row. Change only the Daemon settings view, not pairing, logs, sessions, Managed or the protocol.

## Design

- In `ChannelsManagerPage.tsx`, count supported instances by runtime snapshot, not events. Offer All and separate connected, starting, partial, error and stopped filters. Reset on workspace change and provide a way back if the last match changes state.
- Share one `useChannelEvents` query (limit 200) across a trusted workspace with cards. The hook pauses when hidden and masks other workspaces; the hub unmounts inactive tabs. Show localized timestamps for observed activity by instance and platform. The bounded journal may miss records; absence and read errors never imply failure or feed rates.
- Keep start, stop and retry visible. Use the existing More menu for a revision-checked startup checkbox. Wrap controls in `ChannelsManagerPage.module.css` and localize new copy under `channels.health.*`.

## Acceptance and open questions

Exercise filters, scope changes, missing events and menu actions in component and hook tests. Check keyboard access, contrast and wrapping in desktop and mobile Chromium. No open questions.

# Passive channel check after saving (S4)

[English](ws-channel-save-check.md) | [简体中文](ws-channel-save-check.zh-CN.md)

## Problem and scope

Closing the editor confirms neither runtime readiness nor traffic. Give Daemon operators a dismissible next step without sending, starting, adding polling or changing the protocol, card layout, pairing or platform picker.

## Design

- `ChannelsManagerPage.tsx` records the latest successful save for the still-current editor after mutation and reload, selects its workspace and mounts `ChannelSaveCheck.tsx` above the cards. Discard on disconnect, scope or instance loss, or when filtering out the card. Keep identity, capability, time and the return trigger, never credentials. Focus the check on success unless focus has moved elsewhere. Dismissal returns to the trigger or configured heading; cancellation retains the picker’s focus behavior.
- Leaving Configuration invalidates the editor immediately. A late save cannot change the workspace selected in Activity logs.
- Show the runtime snapshot separately from independent accepted inbound and posted outbound observations. Respect send-only adapters. Never infer a reply, delivery to a reader or failure from silence. Keep six-language guidance in `channel-save-check-messages.ts` so exported transcripts do not ship interactive copy.
- If the journal rewrites a configured name, hide activity on cards for both the original and rewritten names. Include channels hidden from the card list when detecting conflicts. Affected save checks withhold activity until the next save because removing a conflicting channel can leave its events in the journal.
- Reuse S1’s workspace-scoped 200-event window. Exclude the read already in flight. Use the first successful fresh window as a baseline, so even old events from a fast daemon cannot become new as local time catches up. Only newly observed records strictly after save completion count. Exclude future timestamps while they remain in the window without blocking valid records. This can miss early activity; wait for the prompt before testing. Retain observations across window eviction but hide evidence on read errors. Client and daemon clocks must agree; bounded history and the save/reload interval can miss traffic.

## Acceptance and open questions

Test repeated saves, stale responses, same names across workspaces, capabilities, runtime changes, missing events and dismissal. Check real saves, keyboard access and wrapping on desktop and mobile Chromium. No open questions.

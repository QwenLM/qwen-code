# Finding a channel platform

[English](channel-platform-picker.md) | [简体中文](channel-platform-picker.zh-CN.md)

## Problem and scope

The flat list repeats an add action. Users must open editors to discover what credentials to prepare. Improve only the available platforms section and existing connection dialog in `ChannelsManagerPage.tsx`. Leave instance actions, forms, QR login, saving, services and protocols unchanged; editor dismissal focus restoration is included here.

## Design and constraints

- `ChannelPlatformPicker.tsx` receives the already grouped, manageable, host-filtered catalog. Use the shipped headings **Messaging and email**, **Code repositories** and **Webhooks** instead of another navigation step: `isRepositoryOnlyChannelType(type)` selects Code repositories, `generic-webhook` selects Webhooks, and all remaining supported types go to Messaging and email. Hide empty groups. The shared taxonomy is in [channel-setup-types.md](web-shell/channel-setup-types.md). Match trimmed, case-insensitive platform names, method names and identifiers. Filter only committed input so IME composition keeps the current list stable until composition ends. A match preserves the whole allowed platform so search cannot silently choose a method.
- Keep the query local to the workspace across temporary catalog unloads, resetting it when the management workspace changes. Clear returns focus to search. Keep disabled tiles and guard choices if authority or the snapshot disappears. If the whole platform section disappears while focus is inside it, move focus to the configured channels heading; if the focused tile is removed or disabled while the section remains, move focus to the platform heading. Leave focus elsewhere unchanged. Pass the original descriptor to the existing editor directly for one method; otherwise reuse the dialog. When an editor opened from the picker or a configured row is dismissed through its dialog, return focus to the originating platform card or row Edit button when it is still available; otherwise use the heading for the originating section (platform for picker, configured for row Edit), falling back to the other when absent. If the host removes the editor's workspace, close the editor. For a picker-sourced editor, wait for the replacement workspace catalog to settle before focusing the platform heading or configured fallback, unless focus has moved elsewhere meanwhile, channel management is no longer supported, or the daemon is unavailable, in which case use the configured fallback directly; configured-row editors focus the configured heading directly. Keep WeCom Callback separate.
- Pair existing direction and purpose labels with localized prerequisites in `channel-platform-picker-messages.ts`. For mapped connection methods, use the outbound flag, not a substring match on webhook; for older catalogs without the flag, fall back to the known DingTalk, Feishu and WeCom webhook type IDs. Unmapped platforms keep their display name. This is guidance, not credential validation; check copy against channel documentation when adapters change.

## Acceptance and verification

Component and manager tests cover filtering, empty results, clearing, workspace reset, restrictions, dismissal and snapshot-loss focus, message parity and editor routing. In a disposable daemon, check desktop and mobile layouts, keyboard selection, cancellation and focus, bot versus send-only guidance and direct editor entry. No real credentials or sends.

## Open questions

None.

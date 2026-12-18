# Browser notification diagnostics for hosts

[English](web-shell-notification-diagnostics.md) | [简体中文](web-shell-notification-diagnostics.zh-CN.md)

## Scope

An embedded host can enable browser notifications but cannot tell why a task did not produce a banner. Add an optional `browserNotifications.onDiagnostic` to the existing [notification integration](web-shell-browser-notification-branding.md). Web Shell makes no network requests for diagnostics. The daemon, notification policy, message content and navigation stay unchanged.

## Event boundaries

- `browser-turn-notifications.tsx` reports one setting result per user change or automatic authorization attempt. Mounting and storage synchronization are silent.
- The session observer passes the prompt ID with an accepted terminal event. Only a target on the owning daemon supplies session and prompt IDs. IDs are limited to 1–160 ASCII letters, digits, underscores, colons or hyphens. The callback excludes raw scopes, URLs, directories, request IDs, message content, notification objects and exceptions.
- Keep the callback stable while observing a notification. Removing or replacing it drops late events from that notification. Unmounting or disabling the integration stops reporting.
- Evaluate delivery at the existing checks, including after asynchronous work. Report a single skip or failure, or creation followed by a browser event and an optional click. Include the first 16 hex characters of the existing tag digest when available. Never generate an extra digest for a skipped turn.
- A browser show event cannot confirm a system banner. A click records user interaction and does not establish navigation success. The optional callback is isolated from delivery, including synchronous throws and rejected promises.

## Verification

Exercise the public options, permission and storage failures, focused and disabled pages, delayed focus changes, cross-tab claims, creation, browser callbacks and target isolation. Confirm that repeated history, unrelated sessions and settings refreshes do not generate extra events. No open decisions remain.

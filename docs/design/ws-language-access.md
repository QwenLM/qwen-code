# Web Shell language access

[English](ws-language-access.md) | [简体中文](ws-language-access.zh-CN.md)

## Problem

Settings is hard to find in an unfamiliar language. The connection screen precedes Settings and the first browser locale may not be supported.

## Design

- S1: Pair a native language selector with the sidebar theme control, including phone navigation and a rail More menu available even with minimal footer items. Use native names and the existing user UI language handler in App. Respect hidden settings, write restrictions and a disabled or empty footer.
- S2: In i18n, main, App and the public transcript, try browser preferences in order before falling back to English. Detection is not a saved choice. Preserve URL, host, stored and daemon preferences.
- S3: Offer one command palette action per language using the same handler, settings visibility and write restrictions. Keep keyboard access when the sidebar footer is disabled or empty.
- S4: Let StandaloneAuth change language before connection. Save an explicit browser preference without contacting the daemon or restarting authentication. If storage fails, carry the manual choice through OAuth in a one-time `language` query parameter and remove it when the app mounts.

## Acceptance

Verify desktop and phone selection, keyboard search, refresh, RTL, unsupported first locale, explicit overrides and retained form input. Check that the chosen language survives an OAuth redirect when storage is unavailable. Never change assistant output language or send a chat message. No protocol changes or open questions.

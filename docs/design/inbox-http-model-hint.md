# Event Inbox model connection hint (#22553)

[English](inbox-http-model-hint.md) | [简体中文](inbox-http-model-hint.zh-CN.md)

## Problem and scope

The scheduler lists available decision and new session models, not the reasons other models are absent. An empty or partial list cannot diagnose a connection problem.

## Design

Place one collapsed native disclosure below both selectors in `InboxSchedulerSettings`, even for an empty list. Use static text from `inbox-settings-messages.ts` in all six languages. Prefer HTTPS by default; only `127.0.0.1` and `[::1]` are exempt, and any other HTTP base URL, including `localhost`, requires an exact match in the user-level `serve.inboxHttpModelBaseUrls` list. HTTP exposes credentials and event content in plaintext.

The backend owns enforcement. Keep `inbox-http:` routes available for decisions but exclude them from new session choices and reject stale session selections. The hint never interpolates endpoints or secrets, changes settings, enables HTTP or extends the SDK.

The decision selector uses the IDs from scheduler settings. For HTTP routes, it looks up the Inbox discovery label by exact ID so users can distinguish channels. It saves the original ID even when the discovery order changes.

## Acceptance

With synthetic empty and populated lists, verify keyboard toggling, wrapping on narrow screens and no edit, preview or save callbacks. Check all six translations and ensure no URL or model-specific diagnosis appears.

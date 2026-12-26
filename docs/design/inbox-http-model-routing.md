# Event Inbox HTTP model routing (#22553)

[English](inbox-http-model-routing.md) | [简体中文](inbox-http-model-routing.zh-CN.md)

## Boundary

Inbox and Supervisor share model discovery, which accepts HTTPS and numeric loopback HTTP. Only Inbox questions and decisions may additionally use an explicitly selected configured HTTP channel. Plaintext exposes prompts and keys to network observers; prefer HTTPS.

## Design

Set `{"serve":{"inboxHttpModelBaseUrls":["http://models.example:8080/team/v1beta"]}}` in user settings only. Settings strips repository grants. Serve reads the env-expanded user list at boot and live, never the merged list. Match the entire configured base literally, including port and path. No wildcards, userinfo, queries, fragments or redirects.

Inbox discovery binds an opaque `inbox-http:` ID to the protocol, model, channel and endpoint, and its label names the host and granted path. Use the returned ID as `modelServiceId`; never infer it from a bare name, fast model or list order. Reject duplicate declarations and stale writes; reads clear stale model IDs so the settings editor remains usable after a grant is revoked. HTTP routes are excluded before resolving defaults. HTTP IDs are not session execution models. Supervisor and restricted execution retain their existing policies. No new wire fields.

## Acceptance

With synthetic same-name Gemini channels and mocked fetch, verify only the selected endpoint receives its own key, revoked or ambiguous selections send nothing and errors never retry another channel. Check trusted repository isolation, defaults, Supervisor, HTTPS and loopback. No live daemon or credentials.

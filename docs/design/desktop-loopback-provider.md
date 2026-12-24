# Local OpenAI-compatible models in Desktop

[English](desktop-loopback-provider.md) | [简体中文](desktop-loopback-provider.zh-CN.md)

## Problem and scope

[Issue #18717](https://github.com/QwenLM/qwen-code/issues/18717) reports that Desktop offers local servers under Custom Provider but rejects their addresses when saving. The daemon validates the URL before installing the provider. Enabling `--allow-private-auth-base-url` for every Desktop launch would also allow private network destinations on other listeners.

## Decision

Keep `POST /workspace/auth/provider` on the existing strict, primary-workspace mutation path. Use the launch environment captured at startup, never a client claim or a workspace setting. The exception requires `QWEN_CODE_DESKTOP=1`, a loopback bind, required bearer authentication, a non-hosted profile and a request on the primary listener. Local Control and Remote Access use separate listeners even when they share the same app.

For the OpenAI protocol of `custom-openai-compatible` (including its default), allow the parsed HTTP(S) host to be `localhost`, `127.0.0.1` or `[::1]`. Keep rejecting credentials in the URL. This lets the operator direct model traffic to a local service, so the operator must trust that service. The exception excludes voice, image, auxiliary and video purposes, provider presets and other protocols. Keep the existing private URL flag independent. Provider persistence and runtime synchronization stay unchanged.

## Verification

Use Desktop's launch arguments and an isolated home. Save a local model with each allowed host and check the persisted URL. Expect missing credentials to fail authentication and URLs with credentials to fail validation. Check that other private addresses, ordinary daemons and secondary listeners retain their restrictions. Confirm the explicit private URL option still works.

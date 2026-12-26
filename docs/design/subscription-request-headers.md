# Qwen Subscription inference headers

[English](subscription-request-headers.md) | [简体中文](subscription-request-headers.zh-CN.md)

## Goal and scope

The gateway cannot group normal subscription requests by session, prompt and submitting client. A shared daemon may serve different clients in consecutive turns. Its launch channel and the session creator can both be stale.

Cover ordinary prompts on the Core chat completions path. Keep RUM, session persistence, the prompt body sent to the model and other providers unchanged. Separate continuation and mid-turn routes, subagent root attribution and the independent Harness pipeline are out of scope. Internal calls retain their existing prompt IDs, so distinct IDs alone cannot count user turns.

## Design

- Web Shell sets the host when it creates the workspace client. Each SDK instance keeps its own default client type for its lifetime. The browser uses `web`, Tauri uses `desktop`, VS Code uses `vscode` even on resume. CLI attach uses `cli`. The TypeScript daemon SDK defaults to `sdk` for both prompt methods. Explicit prompt metadata overrides the client instance setting, which overrides the SDK default. The Java daemon SDK sends `sdk` in ordinary prompt metadata. Web Shell shares the configured client across ordinary prompts, PR batches and detached Autofix tasks. A standalone provider without a known host sets `unknown`. External adapters that bypass the SDK must forward the client type supplied to `createClient` themselves. Qwen Live and messaging channel workers use `unknown`.
- Ordinary prompts carry `_meta['qwen.clientType']` through the existing daemon and bridge. ACP Session validates the value for daemon turns and stores it alongside the invocation in local async storage. Missing or unrecognized senders become `unknown`. Never use this self-reported field for authorization. Direct calls use the CLI entry or explicit channel. No shared configuration is mutated.
- When usage statistics are enabled, the OpenAI pipeline supplies `x-qwen-sub-session-id` from the current session, `x-qwen-sub-turn-id` from the model call's `userPromptId` and `x-qwen-sub-client-type` from the resolved client. Use per-request options so SDK retries and the subscription provider's 401 replay retain the values. The subscription provider restricts inference to the official endpoint. Omit unsafe IDs to avoid breaking inference.

## Acceptance

Inspect outgoing fetch headers for streaming and non-streaming calls, a 401 replay, parallel clients, missing metadata, and opt-out. Check that other providers receive no added headers. Check the Java SDK HTTP request body for `_meta['qwen.clientType'] = sdk` alongside the original prompt and deadline. Verify host metadata survives SDK submission and that restoring the same session from another client changes attribution. No open decisions for this scope.
